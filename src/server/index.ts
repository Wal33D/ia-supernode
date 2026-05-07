/**
 * ia-supernode HTTP + WebSocket server.
 *
 * REST endpoints (all return JSON):
 *
 *   GET  /api/health                            liveness
 *
 *   Search & metadata
 *   GET  /api/search?q=...&mediatype=&page=&rows=  Lucene search via IA
 *   GET  /api/items/:id                          item metadata + files
 *   GET  /api/items/:id/series                   parsed series structure
 *   GET  /api/items/:id/files                    files only (just `files` array)
 *   GET  /api/items/:id/play-url?file=...        direct playable URL on IA CDN
 *
 *   Local index
 *   POST /api/items/:id/pin                      pin to local "library"
 *   DELETE /api/items/:id/pin                    unpin
 *   GET  /api/library?status=pinned|recent|...   browse local index
 *
 *   Watch history
 *   GET  /api/watch                              all rows, sorted last_played desc
 *   POST /api/watch                              { identifier, filename, position, duration, device }
 *
 *   Downloads
 *   POST /api/downloads                          enqueue { identifier, filename }
 *   GET  /api/downloads                          list all
 *   DELETE /api/downloads/:id                    cancel/remove
 *
 *   Cast
 *   GET  /api/cast/devices                       list discovered chromecasts
 *   POST /api/cast/connect                       { deviceId }
 *   POST /api/cast/play                          { contentUrl, contentType?, metadata?, startTime? }
 *   POST /api/cast/pause | resume | stop
 *   POST /api/cast/seek                          { seconds }
 *   POST /api/cast/volume                        { level }   // 0..1
 *
 *   WebSocket /ws  -> server-pushed events:
 *     { type: "download:progress", data: { id, percent, bytesPerSec } }
 *     { type: "cast:status", data: PlaybackStatus }
 *     { type: "cast:device", data: ChromecastDevice }
 */

import express, { type Request, type Response } from 'express';
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import { IAClient } from '../ia-core/client.js';
import { buildSeriesMetadata } from '../ia-core/episode-parser.js';
import { ChromecastService } from '../caster/chromecast.js';
import { openDb, getDb, upsertItem, recordPlayback, getItem } from '../storage/db.js';
import { authMiddleware, isAuthEnabled, login, logout } from './auth.js';
import {
  searchBooks,
  getBook,
  downloadBook,
  listWishlist,
  addToWishlist,
  removeFromWishlist,
} from './books.js';

const PORT = parseInt(process.env.PORT ?? '4848', 10);
const BIND = process.env.BIND ?? '0.0.0.0';

const ia = new IAClient();
const cast = new ChromecastService();

openDb({ path: process.env.IA_DB_PATH ?? './data/ia-supernode.sqlite' });
cast.startDiscovery();

const app = express();
app.use(express.json({ limit: '1mb' }));

// Password gate (no-op if IA_PASSWORD not set in env).
app.use(authMiddleware);

// ----------------------------------------------------------------- middleware

function asyncHandler<T extends Request>(
  fn: (req: T, res: Response) => Promise<unknown>,
): (req: T, res: Response) => void {
  return (req, res) => {
    fn(req, res).catch((err) => {
      console.error('handler error', { url: req.url, err: String(err) });
      if (!res.headersSent) {
        res.status(500).json({ error: 'internal', detail: String(err) });
      }
    });
  };
}

// --------------------------------------------------------------------- routes

app.get('/api/health', (_req, res) =>
  res.json({ ok: true, ts: Date.now(), authRequired: isAuthEnabled() }),
);

app.post('/api/login', login);
app.post('/api/logout', logout);

// ----- books (the real product surface for the EPUB use case) -----
app.get('/api/books', asyncHandler(searchBooks));
app.get('/api/books/:id', asyncHandler(getBook));
app.get('/api/books/:id/download/:format', asyncHandler(downloadBook));
app.get('/api/wishlist', listWishlist);
app.post('/api/wishlist', asyncHandler(addToWishlist));
app.delete('/api/wishlist/:id', removeFromWishlist);

// Search & metadata
app.get(
  '/api/search',
  asyncHandler(async (req, res) => {
    const q = String(req.query.q ?? '').trim();
    if (!q) return res.status(400).json({ error: 'q required' });
    const mediatype = req.query.mediatype ? `mediatype:${String(req.query.mediatype)}` : '';
    const fullQ = mediatype ? `${q} AND ${mediatype}` : q;
    const rows = Math.min(parseInt(String(req.query.rows ?? '50'), 10), 200);
    const page = parseInt(String(req.query.page ?? '1'), 10);
    const results = await ia.search({ q: fullQ, rows, page });
    res.json({
      total: results.response.numFound,
      page,
      items: results.response.docs,
    });
  }),
);

app.get(
  '/api/items/:id',
  asyncHandler(async (req, res) => {
    const id = String(req.params.id);
    const data = await ia.getMetadata(id);
    upsertItem({ ...data.metadata, identifier: id }, data.files);
    res.json(data);
  }),
);

app.get(
  '/api/items/:id/series',
  asyncHandler(async (req, res) => {
    const id = String(req.params.id);
    const data = await ia.getMetadata(id);
    const series = buildSeriesMetadata(id, data.metadata, data.files);
    if (!series) return res.json({ isSeries: false });
    res.json({
      isSeries: true,
      identifier: series.identifier,
      title: series.title,
      description: series.description,
      totalEpisodes: series.totalEpisodes,
      formats: Array.from(series.formats),
      seasons: Array.from(series.seasons.entries()).map(([season, episodes]) => ({
        season,
        episodes,
      })),
    });
  }),
);

app.get(
  '/api/items/:id/files',
  asyncHandler(async (req, res) => {
    const id = String(req.params.id);
    const data = await ia.getMetadata(id);
    res.json({ files: data.files });
  }),
);

app.get(
  '/api/items/:id/play-url',
  asyncHandler(async (req, res) => {
    const id = String(req.params.id);
    const file = String(req.query.file ?? '').trim();
    if (!file) return res.status(400).json({ error: 'file required' });
    res.json({ url: ia.getDownloadUrl(id, file) });
  }),
);

// Local library
app.post(
  '/api/items/:id/pin',
  asyncHandler(async (req, res) => {
    const id = String(req.params.id);
    let item = getItem(id);
    if (!item) {
      const data = await ia.getMetadata(id);
      upsertItem({ ...data.metadata, identifier: id }, data.files);
      item = getItem(id);
    }
    getDb().prepare('UPDATE items SET is_pinned = 1 WHERE identifier = ?').run(id);
    res.json({ ok: true });
  }),
);

app.delete('/api/items/:id/pin', (req, res) => {
  getDb().prepare('UPDATE items SET is_pinned = 0 WHERE identifier = ?').run(String(req.params.id));
  res.json({ ok: true });
});

app.get('/api/library', (req, res) => {
  const status = String(req.query.status ?? 'pinned');
  const limit = Math.min(parseInt(String(req.query.limit ?? '100'), 10), 500);
  let where = '';
  if (status === 'pinned') where = 'WHERE is_pinned = 1';
  else if (status === 'recent') where = 'WHERE last_played_at IS NOT NULL';
  const orderBy = status === 'recent' ? 'last_played_at DESC' : 'last_seen_at DESC';
  const rows = getDb()
    .prepare(`SELECT * FROM items ${where} ORDER BY ${orderBy} LIMIT ?`)
    .all(limit);
  res.json({ items: rows });
});

// Watch history
app.get('/api/watch', (_req, res) => {
  const rows = getDb()
    .prepare('SELECT * FROM watch_history ORDER BY last_played_at DESC LIMIT 200')
    .all();
  res.json({ items: rows });
});

app.post(
  '/api/watch',
  asyncHandler(async (req, res) => {
    const { identifier, filename, position, duration, device } = req.body ?? {};
    if (!identifier || !filename) {
      return res.status(400).json({ error: 'identifier and filename required' });
    }
    if (!getItem(identifier)) {
      const data = await ia.getMetadata(identifier);
      upsertItem({ ...data.metadata, identifier }, data.files);
    }
    recordPlayback(
      identifier,
      filename,
      typeof position === 'number' ? position : 0,
      typeof duration === 'number' ? duration : null,
      typeof device === 'string' ? device : null,
    );
    res.json({ ok: true });
  }),
);

// Cast
app.get('/api/cast/devices', (_req, res) => {
  res.json({ devices: cast.listDevices() });
});

app.post(
  '/api/cast/connect',
  asyncHandler(async (req, res) => {
    const { deviceId } = req.body ?? {};
    if (!deviceId) return res.status(400).json({ error: 'deviceId required' });
    await cast.connect(String(deviceId));
    res.json({ ok: true });
  }),
);

app.post(
  '/api/cast/play',
  asyncHandler(async (req, res) => {
    const { contentUrl, contentType, metadata, startTime } = req.body ?? {};
    if (!contentUrl) return res.status(400).json({ error: 'contentUrl required' });
    await cast.play({ contentUrl, contentType, metadata, startTime });
    res.json({ ok: true });
  }),
);

app.post(
  '/api/cast/pause',
  asyncHandler(async (_req, res) => {
    await cast.pause();
    res.json({ ok: true });
  }),
);
app.post(
  '/api/cast/resume',
  asyncHandler(async (_req, res) => {
    await cast.resume();
    res.json({ ok: true });
  }),
);
app.post(
  '/api/cast/stop',
  asyncHandler(async (_req, res) => {
    await cast.stop();
    res.json({ ok: true });
  }),
);
app.post(
  '/api/cast/seek',
  asyncHandler(async (req, res) => {
    const seconds = Number(req.body?.seconds);
    if (!Number.isFinite(seconds)) return res.status(400).json({ error: 'seconds required' });
    await cast.seek(seconds);
    res.json({ ok: true });
  }),
);
app.post(
  '/api/cast/volume',
  asyncHandler(async (req, res) => {
    const level = Number(req.body?.level);
    if (!Number.isFinite(level) || level < 0 || level > 1) {
      return res.status(400).json({ error: 'level required (0..1)' });
    }
    await cast.setVolume(level);
    res.json({ ok: true });
  }),
);

// ---------------------------- static frontend -----------------------------
// Serves src/web/dist/ if present, falling back to a tiny built-in landing
// page so the server is useful even before `npm run build` in src/web.
const WEB_DIST = join(process.cwd(), 'src', 'web', 'dist');
if (existsSync(WEB_DIST)) {
  app.use(express.static(WEB_DIST, { index: 'index.html' }));
  app.get('/', (_req, res) => res.sendFile(join(WEB_DIST, 'index.html')));
} else {
  app.get('/', (_req, res) => {
    res.type('html').send(`<!doctype html>
<meta charset="utf-8">
<title>ia-supernode</title>
<style>body{font:14px system-ui;background:#0b0d12;color:#dbe1ea;padding:48px;max-width:540px;margin:auto}h1{font-size:18px;margin:0 0 12px}code{background:#1a1f2b;padding:2px 6px;border-radius:4px}</style>
<h1>ia-supernode</h1>
<p>Backend is up. Frontend hasn't been built yet.</p>
<p>From the repo root: <code>cd src/web &amp;&amp; npm install &amp;&amp; npm run build</code></p>
<p>Or hit the API directly. Try <code>GET /api/books?q=tolkien</code>.</p>`);
  });
}

// 404 (API only — non-API routes fall through to the static handler above)
app.use((req, res) => res.status(404).json({ error: 'not found', path: req.path }));

// ------------------------------------------------------------------- ws & boot

const httpServer = createServer(app);
const wss = new WebSocketServer({ server: httpServer, path: '/ws' });
const wsClients = new Set<WebSocket>();
wss.on('connection', (ws) => {
  wsClients.add(ws);
  ws.on('close', () => wsClients.delete(ws));
});

function broadcast(type: string, data: unknown): void {
  const payload = JSON.stringify({ type, data });
  for (const ws of wsClients) {
    if (ws.readyState === ws.OPEN) ws.send(payload);
  }
}

cast.on('device', (d) => broadcast('cast:device', d));
cast.on('status', (s) => broadcast('cast:status', s));

httpServer.listen(PORT, BIND, () => {
  console.log(`ia-supernode listening on http://${BIND}:${PORT}`);
});
