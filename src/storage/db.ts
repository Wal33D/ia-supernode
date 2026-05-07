/**
 * SQLite-backed local index for ia-supernode.
 *
 * Single .sqlite file in the configured data dir, accessed via better-sqlite3
 * (synchronous API, no callback chains). Schema migrations applied at boot
 * via `applyMigrations()`; safe to call repeatedly.
 *
 * Tables:
 *   items          - cached IA item metadata (one row per identifier you've
 *                    interacted with: searched, viewed, played, downloaded)
 *   files          - per-item file list, one row per file
 *   downloads      - active + historical downloads with sha1/md5 + status
 *   watch_history  - playback progress + watch counts per (identifier, filename)
 *   collections    - saved searches / pinned IA collections / "feeds"
 *
 * Why SQLite over JSON-on-disk (which both source repos use):
 *   - cross-cutting queries are cheap (e.g. "all watched movies in last week")
 *   - WAL mode = safe concurrent reads while a writer holds the lock
 *   - one file, no infrastructure to deploy
 *
 * Why SQLite over MongoDB (which deals-* services use):
 *   - this is a single-user side project; mongo is overkill
 *   - we can graduate later if the use case demands it
 */

import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export interface DbOptions {
  /** File path for the sqlite database. Default: ./data/ia-supernode.sqlite */
  path?: string;
  /** When true, log every prepared statement (debugging only). */
  verbose?: boolean;
}

let db: Database.Database | null = null;

export function getDb(): Database.Database {
  if (!db) throw new Error('db not initialized; call openDb() first');
  return db;
}

export function openDb(opts: DbOptions = {}): Database.Database {
  const path = opts.path ?? './data/ia-supernode.sqlite';
  mkdirSync(dirname(path), { recursive: true });
  db = new Database(path, opts.verbose ? { verbose: console.log } : {});
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('synchronous = NORMAL');
  applyMigrations(db);
  return db;
}

export function closeDb(): void {
  db?.close();
  db = null;
}

// ----------------------------------------------------------------- migrations

const MIGRATIONS: Array<{ version: number; up: string }> = [
  {
    version: 1,
    up: `
      CREATE TABLE IF NOT EXISTS schema_version (
        version INTEGER PRIMARY KEY
      );

      CREATE TABLE IF NOT EXISTS items (
        identifier   TEXT PRIMARY KEY,
        title        TEXT,
        description  TEXT,
        creator      TEXT,
        date         TEXT,
        mediatype    TEXT,
        item_size    INTEGER,
        downloads    INTEGER,
        avg_rating   REAL,
        publicdate   TEXT,
        metadata_json TEXT NOT NULL,        -- full IA metadata blob
        first_seen_at INTEGER NOT NULL,
        last_seen_at  INTEGER NOT NULL,
        last_played_at INTEGER,
        is_pinned    INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_items_mediatype ON items(mediatype);
      CREATE INDEX IF NOT EXISTS idx_items_last_played ON items(last_played_at);
      CREATE INDEX IF NOT EXISTS idx_items_pinned ON items(is_pinned);

      CREATE TABLE IF NOT EXISTS files (
        identifier   TEXT NOT NULL,
        name         TEXT NOT NULL,
        format       TEXT,
        size         INTEGER,
        md5          TEXT,
        sha1         TEXT,
        crc32        TEXT,
        bitrate      TEXT,
        length_sec   REAL,
        height       INTEGER,
        width        INTEGER,
        original     TEXT,
        source       TEXT,
        PRIMARY KEY (identifier, name),
        FOREIGN KEY (identifier) REFERENCES items(identifier) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_files_format ON files(format);

      CREATE TABLE IF NOT EXISTS downloads (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        identifier   TEXT NOT NULL,
        filename     TEXT NOT NULL,
        local_path   TEXT NOT NULL,
        status       TEXT NOT NULL,         -- queued|active|paused|done|error
        bytes_total  INTEGER,
        bytes_done   INTEGER NOT NULL DEFAULT 0,
        attempts     INTEGER NOT NULL DEFAULT 0,
        last_error   TEXT,
        sha1_expected TEXT,
        md5_expected TEXT,
        sha1_verified TEXT,
        md5_verified TEXT,
        queued_at    INTEGER NOT NULL,
        started_at   INTEGER,
        completed_at INTEGER,
        FOREIGN KEY (identifier) REFERENCES items(identifier) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_downloads_status ON downloads(status);
      CREATE INDEX IF NOT EXISTS idx_downloads_identifier ON downloads(identifier);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_downloads_dedup
        ON downloads(identifier, filename) WHERE status != 'error';

      CREATE TABLE IF NOT EXISTS watch_history (
        identifier   TEXT NOT NULL,
        filename     TEXT NOT NULL,
        position_sec REAL NOT NULL DEFAULT 0,
        duration_sec REAL,
        watch_count  INTEGER NOT NULL DEFAULT 1,
        last_played_at INTEGER NOT NULL,
        device_name  TEXT,
        completed    INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (identifier, filename),
        FOREIGN KEY (identifier) REFERENCES items(identifier) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_watch_last_played ON watch_history(last_played_at);

      CREATE TABLE IF NOT EXISTS collections (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        name         TEXT NOT NULL UNIQUE,
        kind         TEXT NOT NULL,         -- ia_collection|saved_search|manual
        query        TEXT,                  -- IA query string (for saved_search)
        ia_collection_id TEXT,              -- IA collection identifier (for ia_collection)
        last_synced_at INTEGER,
        item_count   INTEGER NOT NULL DEFAULT 0,
        created_at   INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS collection_items (
        collection_id INTEGER NOT NULL,
        identifier    TEXT NOT NULL,
        added_at      INTEGER NOT NULL,
        PRIMARY KEY (collection_id, identifier),
        FOREIGN KEY (collection_id) REFERENCES collections(id) ON DELETE CASCADE,
        FOREIGN KEY (identifier) REFERENCES items(identifier) ON DELETE CASCADE
      );
    `,
  },
];

function applyMigrations(db: Database.Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY)`);
  const row = db.prepare('SELECT MAX(version) AS v FROM schema_version').get() as
    | { v: number | null }
    | undefined;
  const current = row?.v ?? 0;

  for (const m of MIGRATIONS) {
    if (m.version <= current) continue;
    const tx = db.transaction(() => {
      db.exec(m.up);
      db.prepare('INSERT INTO schema_version(version) VALUES (?)').run(m.version);
    });
    tx();
  }
}

// ------------------------------------------------------------------ data ops

import type { IAFile, IAItemMetadata } from '../ia-core/types.js';

export interface ItemRow {
  identifier: string;
  title: string | null;
  description: string | null;
  creator: string | null;
  date: string | null;
  mediatype: string | null;
  item_size: number | null;
  downloads: number | null;
  avg_rating: number | null;
  publicdate: string | null;
  metadata_json: string;
  first_seen_at: number;
  last_seen_at: number;
  last_played_at: number | null;
  is_pinned: 0 | 1;
}

export function upsertItem(metadata: IAItemMetadata, files: IAFile[]): void {
  const d = getDb();
  const now = Date.now();
  const creatorStr = Array.isArray(metadata.creator)
    ? metadata.creator.join(', ')
    : (metadata.creator ?? null);

  const stmt = d.prepare(`
    INSERT INTO items (
      identifier, title, description, creator, date, mediatype,
      item_size, downloads, avg_rating, publicdate,
      metadata_json, first_seen_at, last_seen_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(identifier) DO UPDATE SET
      title         = excluded.title,
      description   = excluded.description,
      creator       = excluded.creator,
      date          = excluded.date,
      mediatype     = excluded.mediatype,
      item_size     = excluded.item_size,
      downloads     = excluded.downloads,
      avg_rating    = excluded.avg_rating,
      publicdate    = excluded.publicdate,
      metadata_json = excluded.metadata_json,
      last_seen_at  = excluded.last_seen_at
  `);

  const fileStmt = d.prepare(`
    INSERT INTO files (
      identifier, name, format, size, md5, sha1, crc32, bitrate,
      length_sec, height, width, original, source
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(identifier, name) DO UPDATE SET
      format = excluded.format,
      size = excluded.size,
      md5 = excluded.md5,
      sha1 = excluded.sha1,
      crc32 = excluded.crc32,
      bitrate = excluded.bitrate,
      length_sec = excluded.length_sec,
      height = excluded.height,
      width = excluded.width,
      original = excluded.original,
      source = excluded.source
  `);

  const tx = d.transaction(() => {
    stmt.run(
      metadata.identifier,
      metadata.title ?? null,
      typeof metadata.description === 'string' ? metadata.description : null,
      creatorStr,
      metadata.date ?? null,
      metadata.mediatype ?? null,
      typeof metadata.item_size === 'number' ? metadata.item_size : null,
      typeof metadata.downloads === 'number' ? metadata.downloads : null,
      typeof metadata.avg_rating === 'number' ? metadata.avg_rating : null,
      metadata.publicdate ?? null,
      JSON.stringify(metadata),
      now,
      now,
    );
    for (const f of files) {
      fileStmt.run(
        metadata.identifier,
        f.name,
        f.format ?? null,
        f.size ? parseInt(f.size, 10) : null,
        f.md5 ?? null,
        f.sha1 ?? null,
        f.crc32 ?? null,
        f.bitrate ?? null,
        f.length ? parseFloat(f.length) : null,
        f.height ? parseInt(f.height, 10) : null,
        f.width ? parseInt(f.width, 10) : null,
        f.original ?? null,
        f.source ?? null,
      );
    }
  });
  tx();
}

export function getItem(identifier: string): ItemRow | null {
  return (
    (getDb()
      .prepare('SELECT * FROM items WHERE identifier = ?')
      .get(identifier) as ItemRow | undefined) ?? null
  );
}

export function recordPlayback(
  identifier: string,
  filename: string,
  positionSec: number,
  durationSec: number | null,
  deviceName: string | null,
): void {
  const d = getDb();
  const now = Date.now();
  const completed = durationSec && durationSec > 0 && positionSec >= durationSec * 0.95 ? 1 : 0;

  d.prepare(
    `
    INSERT INTO watch_history (
      identifier, filename, position_sec, duration_sec, watch_count,
      last_played_at, device_name, completed
    ) VALUES (?, ?, ?, ?, 1, ?, ?, ?)
    ON CONFLICT(identifier, filename) DO UPDATE SET
      position_sec = excluded.position_sec,
      duration_sec = COALESCE(excluded.duration_sec, watch_history.duration_sec),
      watch_count = watch_history.watch_count + (CASE WHEN ? = 1 THEN 1 ELSE 0 END),
      last_played_at = excluded.last_played_at,
      device_name = excluded.device_name,
      completed = excluded.completed
  `,
  ).run(identifier, filename, positionSec, durationSec, now, deviceName, completed, completed);

  d.prepare('UPDATE items SET last_played_at = ? WHERE identifier = ?').run(now, identifier);
}
