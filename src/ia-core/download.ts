/**
 * Resumable, checksum-verifying file downloader for Internet Archive items.
 *
 * Behavior:
 *   - Streams via fetch + Range header so partial downloads resume cleanly.
 *   - Verifies sha1 (preferred) or md5 against the IA-provided checksum after
 *     the body finishes writing. Mismatches delete the partial file and throw.
 *   - p-limit caps concurrent transfers across the whole process.
 *   - Exponential backoff on transient errors (5xx, network, timeout).
 *   - Optional bytes/sec throttle (rough; sliding-window not strict).
 *
 * Adapted from manic-miners-level-indexer/src/indexers/archive/DownloadManager.ts.
 *
 * Not adapted (yet):
 *   - Bandwidth quota across all tasks (we only throttle per-task)
 *   - Disk-space pre-check
 *   - Mirror failover (IA returns workable_servers; we ignore for now)
 */

import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, statSync } from 'node:fs';
import { mkdir, rm, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import pLimit from 'p-limit';
import type { IAFile } from './types.js';

export interface DownloadTask {
  identifier: string;
  file: IAFile;
  url: string;
  localPath: string;
  /** Higher = downloaded first. Defaults to 0. */
  priority?: number;
}

export interface DownloadProgress {
  task: DownloadTask;
  bytesReceived: number;
  bytesTotal: number;
  bytesPerSec: number;
  percent: number;
}

export interface DownloadResult {
  task: DownloadTask;
  bytes: number;
  durationMs: number;
  resumed: boolean;
  checksumVerified: 'sha1' | 'md5' | 'none';
}

export interface DownloadManagerOptions {
  /** Max concurrent active downloads (default 5). */
  concurrency?: number;
  /** Max retries on transient failures (default 3, exponential backoff). */
  maxRetries?: number;
  /** Per-task throttle in bytes/sec (default unlimited). */
  bytesPerSecPerTask?: number;
  /** Optional progress callback fired roughly every 250ms. */
  onProgress?: (p: DownloadProgress) => void;
  /** User-Agent for outbound HTTP. */
  userAgent?: string;
  /** Network/idle timeout per chunk read (default 30s). */
  idleTimeoutMs?: number;
}

const DEFAULT_USER_AGENT = 'ia-supernode/0.1';
const PROGRESS_INTERVAL_MS = 250;

export class DownloadManager {
  private readonly limit: ReturnType<typeof pLimit>;
  private readonly opts: Required<Omit<DownloadManagerOptions, 'onProgress'>> & {
    onProgress?: DownloadManagerOptions['onProgress'];
  };

  constructor(opts: DownloadManagerOptions = {}) {
    this.opts = {
      concurrency: opts.concurrency ?? 5,
      maxRetries: opts.maxRetries ?? 3,
      bytesPerSecPerTask: opts.bytesPerSecPerTask ?? 0,
      userAgent: opts.userAgent ?? DEFAULT_USER_AGENT,
      idleTimeoutMs: opts.idleTimeoutMs ?? 30_000,
      onProgress: opts.onProgress,
    };
    this.limit = pLimit(this.opts.concurrency);
  }

  download(task: DownloadTask): Promise<DownloadResult> {
    return this.limit(() => this.runWithRetry(task));
  }

  // ---------------------------------------------------------------- internals

  private async runWithRetry(task: DownloadTask): Promise<DownloadResult> {
    let attempt = 0;
    let lastErr: unknown;
    while (attempt <= this.opts.maxRetries) {
      try {
        return await this.runOnce(task);
      } catch (e) {
        lastErr = e;
        if (!isRetryable(e) || attempt === this.opts.maxRetries) break;
        const delay = Math.min(30_000, 500 * 2 ** attempt) + Math.random() * 250;
        await sleep(delay);
        attempt++;
      }
    }
    throw lastErr instanceof Error
      ? lastErr
      : new Error(`download failed for ${task.url}: ${String(lastErr)}`);
  }

  private async runOnce(task: DownloadTask): Promise<DownloadResult> {
    await mkdir(dirname(task.localPath), { recursive: true });

    // If the file already exists with the right size + checksum, skip.
    const skipResult = await this.maybeSkipIfAlreadyComplete(task);
    if (skipResult) return skipResult;

    const start = Date.now();
    const existingBytes = existsSync(task.localPath) ? statSync(task.localPath).size : 0;

    const headers: Record<string, string> = { 'User-Agent': this.opts.userAgent };
    if (existingBytes > 0) headers['Range'] = `bytes=${existingBytes}-`;

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), this.opts.idleTimeoutMs * 4);
    const res = await fetch(task.url, { headers, signal: ac.signal });
    clearTimeout(timer);

    if (!res.ok && res.status !== 206) {
      throw new HttpError(`HTTP ${res.status} on ${task.url}`, res.status);
    }
    if (!res.body) throw new Error(`no body in response for ${task.url}`);

    const resumed = res.status === 206 && existingBytes > 0;
    const totalRemaining = parseInt(res.headers.get('content-length') ?? '0', 10);
    const totalBytes = resumed ? existingBytes + totalRemaining : totalRemaining;

    const out = createWriteStream(task.localPath, { flags: resumed ? 'a' : 'w' });
    const reader = Readable.fromWeb(res.body as never);

    let received = existingBytes;
    let lastEmit = Date.now();
    let lastBytes = received;
    const throttle = this.opts.bytesPerSecPerTask;

    reader.on('data', (chunk: Buffer) => {
      received += chunk.length;
      const now = Date.now();
      if (this.opts.onProgress && now - lastEmit >= PROGRESS_INTERVAL_MS) {
        const elapsed = (now - lastEmit) / 1000;
        const bps = elapsed > 0 ? (received - lastBytes) / elapsed : 0;
        this.opts.onProgress({
          task,
          bytesReceived: received,
          bytesTotal: totalBytes || received,
          bytesPerSec: bps,
          percent: totalBytes ? Math.min(100, (received / totalBytes) * 100) : 0,
        });
        lastEmit = now;
        lastBytes = received;
      }
    });

    if (throttle > 0) {
      // Naive throttle: pause the stream proportional to elapsed transfer time.
      const startBytes = received;
      const startTime = Date.now();
      reader.on('data', () => {
        const elapsedSec = (Date.now() - startTime) / 1000;
        const expectedBytes = throttle * elapsedSec;
        if (received - startBytes > expectedBytes) {
          reader.pause();
          const overshoot = received - startBytes - expectedBytes;
          const pauseMs = Math.max(0, (overshoot / throttle) * 1000);
          setTimeout(() => reader.resume(), pauseMs);
        }
      });
    }

    await pipeline(reader, out);

    // Checksum verify
    let verified: DownloadResult['checksumVerified'] = 'none';
    if (task.file.sha1) {
      const got = await fileHash(task.localPath, 'sha1');
      if (got !== task.file.sha1.toLowerCase()) {
        await rm(task.localPath, { force: true });
        throw new ChecksumError(
          `sha1 mismatch on ${task.file.name}: expected ${task.file.sha1}, got ${got}`,
        );
      }
      verified = 'sha1';
    } else if (task.file.md5) {
      const got = await fileHash(task.localPath, 'md5');
      if (got !== task.file.md5.toLowerCase()) {
        await rm(task.localPath, { force: true });
        throw new ChecksumError(
          `md5 mismatch on ${task.file.name}: expected ${task.file.md5}, got ${got}`,
        );
      }
      verified = 'md5';
    }

    return {
      task,
      bytes: received,
      durationMs: Date.now() - start,
      resumed,
      checksumVerified: verified,
    };
  }

  private async maybeSkipIfAlreadyComplete(task: DownloadTask): Promise<DownloadResult | null> {
    if (!existsSync(task.localPath)) return null;
    const st = await stat(task.localPath);
    const expectedSize = parseInt(task.file.size ?? '0', 10);

    if (expectedSize > 0 && st.size !== expectedSize) return null;

    if (task.file.sha1) {
      const got = await fileHash(task.localPath, 'sha1');
      if (got === task.file.sha1.toLowerCase())
        return done(task, st.size, false, 'sha1');
      return null;
    }
    if (task.file.md5) {
      const got = await fileHash(task.localPath, 'md5');
      if (got === task.file.md5.toLowerCase()) return done(task, st.size, false, 'md5');
      return null;
    }
    if (expectedSize > 0 && st.size === expectedSize) {
      return done(task, st.size, false, 'none');
    }
    return null;
  }
}

// --------------------------------------------------------------------- helpers

function done(
  task: DownloadTask,
  bytes: number,
  resumed: boolean,
  checksumVerified: DownloadResult['checksumVerified'],
): DownloadResult {
  return { task, bytes, durationMs: 0, resumed, checksumVerified };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function isRetryable(e: unknown): boolean {
  if (e instanceof ChecksumError) return false;
  if (e instanceof HttpError) {
    return e.status >= 500 || e.status === 408 || e.status === 429;
  }
  // Network errors are retryable by default.
  return true;
}

class HttpError extends Error {
  constructor(
    msg: string,
    public status: number,
  ) {
    super(msg);
  }
}

class ChecksumError extends Error {}

function fileHash(path: string, algo: 'sha1' | 'md5'): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash(algo);
    const stream = createReadStream(path);
    stream.on('data', (c) => hash.update(c));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}
