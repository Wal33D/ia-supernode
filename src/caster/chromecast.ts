/**
 * Chromecast service for ia-supernode.
 *
 * The two source repos didn't actually implement casting (despite the name
 * `chromecast-video-player`), so this is built fresh on:
 *
 *   - bonjour-service           : mDNS discovery for `_googlecast._tcp.local`
 *   - castv2-client (Client)    : opens an authenticated cast v2 connection
 *   - DefaultMediaReceiver      : built-in receiver app for HTTP-streamed media
 *
 * Public API:
 *   const caster = new ChromecastService();
 *   await caster.startDiscovery();         // begins listening for devices
 *   caster.on('device', (d) => ...);       // emits as devices appear
 *
 *   await caster.connect(deviceId);
 *   await caster.play({
 *     contentUrl: "https://archive.org/download/.../movie.mp4",
 *     contentType: "video/mp4",
 *     metadata: { title: "Cool Movie" },
 *   });
 *   caster.pause(), caster.resume(), caster.seek(sec), caster.stop();
 *   caster.setVolume(0.5);
 *   caster.on('status', (s) => ...);       // currentTime, playerState, volume
 *
 * Caveats:
 *   - We assume the media URL is reachable from the Chromecast's network. IA
 *     URLs are public, so that works for non-DRM IA content. For local files
 *     served from this server, configure the SERVER_PUBLIC_URL env so we hand
 *     the cast device an LAN-reachable URL.
 *   - The cast protocol is a long-lived TCP socket; we keep one Client per
 *     device but only one device is "active" at a time.
 *   - DefaultMediaReceiver supports MP4/H264/AAC. For MKV/HEVC you'd need a
 *     transcoder (out of scope for v1).
 */

import { EventEmitter } from 'node:events';
import { Bonjour, type Service } from 'bonjour-service';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore  -- castv2-client types are partial; runtime is a CommonJS module
import { Client, DefaultMediaReceiver } from 'castv2-client';

const CAST_SERVICE_TYPE = 'googlecast';

export interface ChromecastDevice {
  id: string;
  name: string;
  host: string;
  port: number;
  modelName?: string;
}

export interface PlayMediaOptions {
  contentUrl: string;
  contentType?: string;
  streamType?: 'BUFFERED' | 'LIVE';
  metadata?: {
    title?: string;
    subtitle?: string;
    image?: string;
  };
  /** Seconds to start playback at; useful for resume from watch_history. */
  startTime?: number;
}

export interface PlaybackStatus {
  currentTime: number;
  duration?: number;
  playerState: 'PLAYING' | 'PAUSED' | 'BUFFERING' | 'IDLE';
  volume: number;
  muted: boolean;
}

interface ConnectedSession {
  device: ChromecastDevice;
  client: any;
  receiver: any;
}

export class ChromecastService extends EventEmitter {
  private bonjour: Bonjour | null = null;
  private browser: ReturnType<Bonjour['find']> | null = null;
  private devices = new Map<string, ChromecastDevice>();
  private active: ConnectedSession | null = null;
  private statusPoller: NodeJS.Timeout | null = null;

  startDiscovery(): void {
    if (this.bonjour) return;
    this.bonjour = new Bonjour();
    this.browser = this.bonjour.find({ type: CAST_SERVICE_TYPE }, (svc: Service) => {
      const dev = serviceToDevice(svc);
      if (!dev) return;
      this.devices.set(dev.id, dev);
      this.emit('device', dev);
    });
    this.browser.on('down', (svc: Service) => {
      const dev = serviceToDevice(svc);
      if (!dev) return;
      this.devices.delete(dev.id);
      this.emit('device-lost', dev);
    });
  }

  stopDiscovery(): void {
    this.browser?.stop();
    this.browser = null;
    this.bonjour?.destroy();
    this.bonjour = null;
  }

  listDevices(): ChromecastDevice[] {
    return Array.from(this.devices.values());
  }

  async connect(deviceId: string): Promise<void> {
    const device = this.devices.get(deviceId);
    if (!device) throw new Error(`unknown chromecast device: ${deviceId}`);
    if (this.active?.device.id === deviceId) return;

    if (this.active) await this.disconnect();

    const client = new Client();
    await new Promise<void>((resolve, reject) => {
      client.connect(device.host, () => resolve());
      client.on('error', reject);
    });

    const receiver = await new Promise<any>((resolve, reject) => {
      client.launch(DefaultMediaReceiver, (err: Error | null, player: unknown) => {
        if (err) reject(err);
        else resolve(player);
      });
    });

    this.active = { device, client, receiver };

    receiver.on('status', (status: any) => this.emit('status', this.normalizeStatus(status)));
    receiver.on('close', () => this.emit('disconnected', device));

    this.startPolling();
    this.emit('connected', device);
  }

  async disconnect(): Promise<void> {
    if (!this.active) return;
    this.stopPolling();
    try {
      this.active.client.close();
    } catch {
      /* ignore */
    }
    this.active = null;
  }

  async play(opts: PlayMediaOptions): Promise<void> {
    const session = this.requireActive();
    const media = {
      contentId: opts.contentUrl,
      contentType: opts.contentType ?? guessContentType(opts.contentUrl),
      streamType: opts.streamType ?? 'BUFFERED',
      metadata: opts.metadata
        ? {
            type: 0,
            metadataType: 0,
            title: opts.metadata.title,
            subtitle: opts.metadata.subtitle,
            images: opts.metadata.image ? [{ url: opts.metadata.image }] : undefined,
          }
        : undefined,
    };

    await new Promise<void>((resolve, reject) => {
      session.receiver.load(
        media,
        { autoplay: true, currentTime: opts.startTime ?? 0 },
        (err: Error | null) => {
          if (err) reject(err);
          else resolve();
        },
      );
    });
  }

  async pause(): Promise<void> {
    const s = this.requireActive();
    await new Promise<void>((resolve, reject) =>
      s.receiver.pause((err: Error | null) => (err ? reject(err) : resolve())),
    );
  }
  async resume(): Promise<void> {
    const s = this.requireActive();
    await new Promise<void>((resolve, reject) =>
      s.receiver.play((err: Error | null) => (err ? reject(err) : resolve())),
    );
  }
  async seek(seconds: number): Promise<void> {
    const s = this.requireActive();
    await new Promise<void>((resolve, reject) =>
      s.receiver.seek(seconds, (err: Error | null) => (err ? reject(err) : resolve())),
    );
  }
  async stop(): Promise<void> {
    const s = this.requireActive();
    await new Promise<void>((resolve, reject) =>
      s.receiver.stop((err: Error | null) => (err ? reject(err) : resolve())),
    );
  }
  async setVolume(level: number): Promise<void> {
    const s = this.requireActive();
    await new Promise<void>((resolve, reject) =>
      s.client.setVolume({ level }, (err: Error | null) => (err ? reject(err) : resolve())),
    );
  }

  async getStatus(): Promise<PlaybackStatus | null> {
    if (!this.active) return null;
    return new Promise((resolve) => {
      this.active!.receiver.getStatus((err: Error | null, status: any) => {
        if (err || !status) return resolve(null);
        resolve(this.normalizeStatus(status));
      });
    });
  }

  // ---------------------------------------------------------------- internals

  private requireActive(): ConnectedSession {
    if (!this.active) throw new Error('no active chromecast connection');
    return this.active;
  }

  private startPolling(): void {
    this.stopPolling();
    this.statusPoller = setInterval(() => {
      this.getStatus()
        .then((s) => {
          if (s) this.emit('status', s);
        })
        .catch(() => {});
    }, 2000);
  }

  private stopPolling(): void {
    if (this.statusPoller) clearInterval(this.statusPoller);
    this.statusPoller = null;
  }

  private normalizeStatus(s: any): PlaybackStatus {
    return {
      currentTime: typeof s.currentTime === 'number' ? s.currentTime : 0,
      duration: s.media?.duration,
      playerState: (s.playerState ?? 'IDLE') as PlaybackStatus['playerState'],
      volume: s.volume?.level ?? 1,
      muted: s.volume?.muted ?? false,
    };
  }
}

// -------------------------------------------------------------------- helpers

function serviceToDevice(svc: Service): ChromecastDevice | null {
  if (!svc.addresses || svc.addresses.length === 0) return null;
  const ip = svc.addresses.find((a) => /^\d+\.\d+\.\d+\.\d+$/.test(a)) ?? svc.addresses[0];
  if (!ip) return null;
  const txt = (svc.txt as Record<string, string> | undefined) ?? {};
  const id = txt.id ?? svc.fqdn ?? svc.name;
  return {
    id,
    name: txt.fn ?? svc.name,
    host: ip,
    port: svc.port,
    modelName: txt.md,
  };
}

function guessContentType(url: string): string {
  const lower = url.toLowerCase();
  if (lower.endsWith('.mp4') || lower.endsWith('.m4v')) return 'video/mp4';
  if (lower.endsWith('.webm')) return 'video/webm';
  if (lower.endsWith('.mp3')) return 'audio/mpeg';
  if (lower.endsWith('.flac')) return 'audio/flac';
  if (lower.endsWith('.aac') || lower.endsWith('.m4a')) return 'audio/mp4';
  if (lower.endsWith('.mkv')) return 'video/x-matroska';
  return 'video/mp4';
}
