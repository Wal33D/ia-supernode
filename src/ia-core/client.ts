/**
 * Internet Archive HTTP client.
 *
 * Wraps three endpoints:
 *   1. /metadata/{id}                        - per-item metadata + file list
 *   2. /advancedsearch.php?output=json       - Lucene-style search
 *   3. /download/{id}/{file}                 - raw bytes (used by downloader)
 *
 * Adds:
 *   - in-memory cache (TTL 5 min) for read-heavy UI workflows
 *   - async generator for paged search (memory-friendly for large queries)
 *   - cursorMark support for deep pagination (IA recommends it past page 10k)
 *   - getDownloadUrl() with proper segment-by-segment encoding
 *
 * Patterned after chromecast-video-player/src/services/internetArchiveService.ts
 * and manic-miners-level-indexer/src/indexers/archive/MetadataFetcher.ts.
 */

import axios, { AxiosError } from 'axios';
import type {
  IAMetadataResponse,
  IASearchOptions,
  IASearchResponse,
  IAItemSummary,
} from './types.js';

const DEFAULT_BASE = 'https://archive.org';
const DEFAULT_USER_AGENT = 'ia-supernode/0.1 (+https://github.com/Wal33D/ia-supernode)';
const DEFAULT_FL = [
  'identifier',
  'title',
  'description',
  'creator',
  'date',
  'year',
  'mediatype',
  'collection',
  'subject',
  'item_size',
  'downloads',
  'avg_rating',
  'publicdate',
];

interface CacheEntry<T> {
  data: T;
  expires: number;
}

export interface IAClientOptions {
  baseUrl?: string;
  userAgent?: string;
  cacheTtlMs?: number;
  timeoutMs?: number;
}

export class IAClient {
  private readonly baseUrl: string;
  private readonly userAgent: string;
  private readonly cacheTtlMs: number;
  private readonly timeoutMs: number;
  private readonly cache = new Map<string, CacheEntry<unknown>>();

  constructor(opts: IAClientOptions = {}) {
    this.baseUrl = opts.baseUrl ?? DEFAULT_BASE;
    this.userAgent = opts.userAgent ?? DEFAULT_USER_AGENT;
    this.cacheTtlMs = opts.cacheTtlMs ?? 5 * 60 * 1000;
    this.timeoutMs = opts.timeoutMs ?? 15_000;
  }

  // ------------------------------------------------------------------ metadata

  async getMetadata(identifier: string): Promise<IAMetadataResponse> {
    const key = `meta:${identifier}`;
    const cached = this.readCache<IAMetadataResponse>(key);
    if (cached) return cached;

    const url = `${this.baseUrl}/metadata/${encodeURIComponent(identifier)}`;
    const res = await axios.get<IAMetadataResponse>(url, {
      timeout: this.timeoutMs,
      headers: { 'User-Agent': this.userAgent },
    });
    if (!res.data?.metadata) {
      throw new Error(`IA metadata empty for ${identifier}`);
    }
    const result: IAMetadataResponse = {
      metadata: res.data.metadata,
      files: res.data.files ?? [],
      files_count: res.data.files_count,
      server: res.data.server,
      dir: res.data.dir,
      d1: res.data.d1,
      d2: res.data.d2,
      workable_servers: res.data.workable_servers,
    };
    this.writeCache(key, result);
    return result;
  }

  // -------------------------------------------------------------------- search

  async search(opts: IASearchOptions): Promise<IASearchResponse> {
    const params = this.buildSearchParams(opts);
    const cacheKey = `search:${params.toString()}`;
    const cached = this.readCache<IASearchResponse>(cacheKey);
    if (cached) return cached;

    const url = `${this.baseUrl}/advancedsearch.php?${params.toString()}`;
    const res = await axios.get<IASearchResponse>(url, {
      timeout: this.timeoutMs,
      headers: { 'User-Agent': this.userAgent },
    });
    if (!res.data?.response) throw new Error(`IA search returned no response: ${res.status}`);
    this.writeCache(cacheKey, res.data);
    return res.data;
  }

  /**
   * Async generator that streams ALL results for a query in batches.
   * Use cursorMark internally for queries that may exceed 10k matches.
   *
   *   for await (const batch of ia.searchAll({ q: "collection:nasa" })) {
   *     for (const doc of batch) ...
   *   }
   */
  async *searchAll(opts: IASearchOptions): AsyncGenerator<IAItemSummary[], void, void> {
    const rows = Math.min(opts.rows ?? 500, 999);
    let cursorMark = '*';
    let totalSeen = 0;
    let totalAvail = Infinity;

    while (totalSeen < totalAvail) {
      const params = this.buildSearchParams({ ...opts, rows, cursorMark });
      const url = `${this.baseUrl}/advancedsearch.php?${params.toString()}`;
      const res = await axios.get<IASearchResponse & { nextCursorMark?: string }>(url, {
        timeout: this.timeoutMs,
        headers: { 'User-Agent': this.userAgent },
      });
      const docs = res.data.response?.docs ?? [];
      totalAvail = res.data.response?.numFound ?? totalSeen + docs.length;
      if (!docs.length) return;

      yield docs;
      totalSeen += docs.length;

      const nextCursor = res.data.nextCursorMark;
      if (!nextCursor || nextCursor === cursorMark) return;
      cursorMark = nextCursor;
    }
  }

  // ------------------------------------------------------------------ download

  /**
   * Build a downloadable URL for a specific file inside an IA item.
   * Each path segment is encoded individually so '/' inside a multi-segment
   * filename ("Season 1/episode 1.mkv") survives.
   */
  getDownloadUrl(identifier: string, filename: string): string {
    const encId = encodeURIComponent(identifier);
    const encFile = filename
      .split('/')
      .map((seg) => encodeURIComponent(seg))
      .join('/');
    return `${this.baseUrl}/download/${encId}/${encFile}`;
  }

  // ----------------------------------------------------------------- internals

  private buildSearchParams(opts: IASearchOptions): URLSearchParams {
    const fl = opts.fl ?? DEFAULT_FL;
    const params = new URLSearchParams();
    params.set('q', opts.q);
    fl.forEach((f) => params.append('fl[]', f));
    (opts.sort ?? []).forEach((s) => params.append('sort[]', s));
    params.set('rows', String(Math.min(opts.rows ?? 50, 999)));
    if (opts.cursorMark) {
      params.set('cursorMark', opts.cursorMark);
    } else if (opts.page) {
      params.set('page', String(opts.page));
    }
    params.set('output', 'json');
    return params;
  }

  private readCache<T>(key: string): T | null {
    const e = this.cache.get(key);
    if (!e) return null;
    if (Date.now() > e.expires) {
      this.cache.delete(key);
      return null;
    }
    return e.data as T;
  }

  private writeCache<T>(key: string, data: T): void {
    this.cache.set(key, { data, expires: Date.now() + this.cacheTtlMs });
  }

  /** Mostly for tests; clears the in-memory cache entirely. */
  clearCache(): void {
    this.cache.clear();
  }
}

export function isAxiosNotFound(e: unknown): boolean {
  return axios.isAxiosError(e) && (e as AxiosError).response?.status === 404;
}
