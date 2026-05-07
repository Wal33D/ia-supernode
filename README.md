# ia-supernode

Self-hosted Internet Archive browser, indexer, downloader, and Chromecast caster. Plex-style local node sitting on top of [archive.org](https://archive.org).

## What it does

- Search any IA collection (movies, audio, software, books, games, video) via IA's advanced search
- Cache item metadata + file lists locally in SQLite so the UI works offline
- Pin items to a personal "library"; track watch history with resume positions
- Resumable, checksum-verifying downloads of any IA file (sha1 / md5)
- Discover Chromecasts on the LAN via mDNS and stream IA files directly to them
- Episode-aware: parses series naming conventions (`S01E01`, `1x01`, `Season 1/101 - Pilot.mkv`) and dedupes quality variants (MP4 > MKV, larger > smaller)

## Architecture

```
src/
├── ia-core/       # IA HTTP client, episode parser, download manager
├── caster/        # Chromecast discovery + control (castv2 + bonjour)
├── storage/       # SQLite layer (better-sqlite3, single .sqlite file)
└── server/        # Express + WebSocket public surface
```

### `ia-core`

- `client.ts` – wraps `/metadata/{id}`, `/advancedsearch.php?output=json`, and `/download/{id}/{file}`. In-memory 5-min cache for read-heavy UI; async generator + cursorMark pagination for deep crawls.
- `episode-parser.ts` – pattern-matches filenames into `(season, episode, title, format)` and dedupes variants. Add new patterns to the `PATTERNS` array.
- `download.ts` – streaming downloader with HTTP `Range`/206 resume, sha1/md5 verification, p-limit concurrency (default 5), exponential backoff retries, and an optional bytes/sec throttle per task.

Adapted from [Wal33D/manic-miners-level-indexer](https://github.com/Wal33D/manic-miners-level-indexer) (download manager, search pagination) and [Wal33D/chromecast-video-player](https://github.com/Wal33D/chromecast-video-player) (IA client patterns, episode parser, dedup heuristics).

### `caster`

`chromecast.ts` is built from scratch (the upstream `chromecast-video-player` repo never actually shipped Chromecast support despite the name).

- `bonjour-service` for `_googlecast._tcp.local.` mDNS discovery
- `castv2-client` `Client` + `DefaultMediaReceiver` for playback
- Polls media status every 2s and emits `status` events on change
- One active connection at a time; `disconnect()` before switching devices

The Chromecast loads media by URL. If you cast a public IA file, the cast device fetches directly from `archive.org/download/...` — no transcoding, no proxy, no bandwidth through your machine. For local files served by this server, set `SERVER_PUBLIC_URL` to the LAN-reachable URL.

### `storage`

SQLite via `better-sqlite3`. Schema migrations applied at boot. Tables:

- `items` – cached IA metadata (one row per identifier you've touched)
- `files` – per-item file list with checksums + technical metadata
- `downloads` – queue + history with status, retry count, verified hashes
- `watch_history` – resume positions, watch counts, completion flags
- `collections` + `collection_items` – saved searches & pinned IA collections

WAL mode + `synchronous = NORMAL` for safe concurrent reads.

### `server`

Express + native `ws`. See `src/server/index.ts` for the route table — search, items, library, watch history, downloads, cast control. WebSocket pushes `cast:status`, `cast:device`, and `download:progress` events.

## Setup

```bash
npm install
npm run dev          # tsx watch on src/server/index.ts, port 4848
```

```bash
npm run build && npm start    # production
```

Environment:

- `PORT` (default 4848)
- `BIND` (default 0.0.0.0)
- `IA_DB_PATH` (default `./data/ia-supernode.sqlite`)
- `SERVER_PUBLIC_URL` – needed only for casting locally-served files

### Chromecast prerequisites

- Same LAN as the Chromecast (mDNS doesn't cross subnets)
- Multicast traffic allowed (some VPNs / virtual interfaces break this)
- Chromecast firmware understands the media type. `DefaultMediaReceiver` reliably plays MP4 (H.264 + AAC). MKV/HEVC may fail without a transcoder layer (out of scope for v1)

## Why SQLite, not Mongo

This is a single-user side project. SQLite gives us cross-cutting queries ("all watched movies in last week") for free, runs anywhere with zero infra, and the file is trivially portable. If multi-user / network-sharing emerges as a need later, the data layer is small enough to graduate to Postgres or Mongo cleanly.

## License

MIT
