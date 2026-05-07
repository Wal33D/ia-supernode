/**
 * Book-focused API surface. Layers a friendlier shape on top of the generic
 * IA client and DB rows.
 *
 *   GET /api/books?q=...&format=epub,pdf,mobi&page=&rows=
 *     -> { total, page, books: BookSummary[] }
 *
 *   GET /api/books/:id
 *     -> BookDetail (title, author, year, description, formats[], cover, downloads[])
 *
 *   GET /api/books/:id/download/:format
 *     -> 302 to archive.org/download/{id}/{file}.ext
 *
 *   POST /api/wishlist           { identifier }     -> pin
 *   DELETE /api/wishlist/:id                        -> unpin
 *   GET  /api/wishlist                              -> books she pinned
 */

import type { Request, Response } from 'express';
import { IAClient } from '../ia-core/client.js';
import { getDb, getItem, upsertItem } from '../storage/db.js';
import type { IAFile, IAItemMetadata, IAItemSummary } from '../ia-core/types.js';

const ia = new IAClient();

const SUPPORTED_FORMATS = {
  epub: { ia: ['EPUB'], ext: 'epub', label: 'EPUB' },
  pdf: { ia: ['Text PDF', 'Image Container PDF', 'PDF'], ext: 'pdf', label: 'PDF' },
  mobi: { ia: ['MOBI', 'KF8'], ext: 'mobi', label: 'MOBI' },
  azw3: { ia: ['AZW3'], ext: 'azw3', label: 'AZW3' },
  txt: { ia: ['Plain Text', 'DjVuTXT'], ext: 'txt', label: 'TXT' },
} as const;

type FormatKey = keyof typeof SUPPORTED_FORMATS;

function isFormatKey(s: string): s is FormatKey {
  return s in SUPPORTED_FORMATS;
}

interface BookSummary {
  identifier: string;
  title: string;
  author?: string;
  year?: number;
  description?: string;
  cover: string;
  formats: FormatKey[];
}

interface BookDetail extends BookSummary {
  downloads: Array<{
    format: FormatKey;
    label: string;
    url: string;
    size?: number;
  }>;
  related?: { identifier: string; title: string; cover: string }[];
}

function coverUrl(identifier: string): string {
  return `https://archive.org/services/img/${encodeURIComponent(identifier)}`;
}

function authorString(creator: unknown): string | undefined {
  if (Array.isArray(creator)) return creator.join(', ');
  if (typeof creator === 'string') return creator;
  return undefined;
}

function descSnippet(desc: unknown): string | undefined {
  if (typeof desc !== 'string') return undefined;
  const stripped = desc.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  return stripped.length ? stripped : undefined;
}

function yearOf(item: { year?: number; date?: string; publicdate?: string }): number | undefined {
  if (typeof item.year === 'number') return item.year;
  const m = (item.date || item.publicdate || '').match(/(\d{4})/);
  return m && m[1] ? parseInt(m[1], 10) : undefined;
}

/**
 * From an IA item's file list, compute which book formats are available and
 * which file represents each. Prefers the largest file in each format
 * (usually highest fidelity).
 */
function summarizeBookFormats(files: IAFile[]): Map<FormatKey, IAFile> {
  const out = new Map<FormatKey, IAFile>();
  for (const f of files) {
    const fmt = (f.format || '').trim();
    if (!fmt) continue;
    for (const key of Object.keys(SUPPORTED_FORMATS) as FormatKey[]) {
      const accepted = SUPPORTED_FORMATS[key].ia as readonly string[];
      if (!accepted.includes(fmt)) continue;
      const cur = out.get(key);
      if (!cur || sizeOf(f) > sizeOf(cur)) out.set(key, f);
    }
  }
  return out;
}

function sizeOf(f: IAFile): number {
  return parseInt(f.size ?? '0', 10);
}

function buildBookSummary(
  meta: IAItemMetadata | IAItemSummary,
  files: IAFile[] | null,
): BookSummary {
  const author = authorString(meta.creator);
  const year = yearOf(meta as { year?: number; date?: string; publicdate?: string });
  const formats: FormatKey[] = files ? Array.from(summarizeBookFormats(files).keys()) : [];
  return {
    identifier: meta.identifier,
    title: typeof meta.title === 'string' ? meta.title : meta.identifier,
    author,
    year,
    description: descSnippet((meta as IAItemMetadata).description),
    cover: coverUrl(meta.identifier),
    formats,
  };
}

// --------------------------------------------------------------------- routes

export async function searchBooks(req: Request, res: Response): Promise<void> {
  const q = String(req.query.q ?? '').trim();
  if (!q) {
    res.status(400).json({ error: 'q required' });
    return;
  }
  const requested = String(req.query.format ?? 'epub,pdf')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(isFormatKey);
  const formatList = requested.length ? requested : (['epub', 'pdf'] as FormatKey[]);

  // Build a Lucene query that limits to text mediatype AND any of the
  // requested formats present in the item's file list.
  const formatClauses = formatList
    .flatMap((k) => SUPPORTED_FORMATS[k].ia)
    .map((iaFmt) => `format:"${iaFmt}"`)
    .join(' OR ');
  const fullQ = `(${q}) AND mediatype:texts AND (${formatClauses})`;

  const rows = Math.min(parseInt(String(req.query.rows ?? '40'), 10), 100);
  const page = parseInt(String(req.query.page ?? '1'), 10);

  const result = await ia.search({
    q: fullQ,
    rows,
    page,
    sort: ['downloads desc'],
  });

  const books: BookSummary[] = result.response.docs.map((doc) =>
    buildBookSummary(doc, null),
  );

  res.json({
    total: result.response.numFound,
    page,
    rows,
    books,
  });
}

export async function getBook(req: Request, res: Response): Promise<void> {
  const id = String(req.params.id);
  const data = await ia.getMetadata(id);
  upsertItem({ ...data.metadata, identifier: id }, data.files);

  const formats = summarizeBookFormats(data.files);
  const summary = buildBookSummary({ ...data.metadata, identifier: id }, data.files);

  const detail: BookDetail = {
    ...summary,
    downloads: Array.from(formats.entries()).map(([key, f]) => ({
      format: key,
      label: SUPPORTED_FORMATS[key].label,
      url: `/api/books/${encodeURIComponent(id)}/download/${key}`,
      size: sizeOf(f) || undefined,
    })),
  };

  res.json({ book: detail });
}

export async function downloadBook(req: Request, res: Response): Promise<void> {
  const id = String(req.params.id);
  const format = String(req.params.format).toLowerCase();
  if (!isFormatKey(format)) {
    res.status(400).json({ error: 'unsupported format' });
    return;
  }
  const data = await ia.getMetadata(id);
  const formats = summarizeBookFormats(data.files);
  const file = formats.get(format);
  if (!file) {
    res.status(404).json({ error: `no ${format.toUpperCase()} for ${id}` });
    return;
  }
  const url = ia.getDownloadUrl(id, file.name);
  // Suggest a friendlier filename to the browser via Content-Disposition.
  // Note: 302 means the browser uses IA's filename. To override we'd need to
  // proxy the bytes; for now we keep the redirect (simpler + zero bandwidth).
  res.redirect(302, url);
}

// ------------------------------------------------------------------- wishlist

export function listWishlist(_req: Request, res: Response): void {
  const rows = getDb()
    .prepare(
      `SELECT identifier, title, creator, date, mediatype, metadata_json
       FROM items
       WHERE is_pinned = 1 AND (mediatype = 'texts' OR mediatype IS NULL)
       ORDER BY last_seen_at DESC
       LIMIT 200`,
    )
    .all() as Array<{
    identifier: string;
    title: string | null;
    creator: string | null;
    date: string | null;
    metadata_json: string;
  }>;

  const books = rows.map((r) => {
    const meta = safeJsonParse<IAItemMetadata>(r.metadata_json) ?? {
      identifier: r.identifier,
      title: r.title ?? undefined,
      creator: r.creator ?? undefined,
      date: r.date ?? undefined,
    };
    return buildBookSummary({ ...meta, identifier: r.identifier }, null);
  });
  res.json({ books });
}

export async function addToWishlist(req: Request, res: Response): Promise<void> {
  const identifier = String((req.body && req.body.identifier) || '').trim();
  if (!identifier) {
    res.status(400).json({ error: 'identifier required' });
    return;
  }
  if (!getItem(identifier)) {
    const data = await ia.getMetadata(identifier);
    upsertItem({ ...data.metadata, identifier }, data.files);
  }
  getDb().prepare('UPDATE items SET is_pinned = 1 WHERE identifier = ?').run(identifier);
  res.json({ ok: true });
}

export function removeFromWishlist(req: Request, res: Response): void {
  const id = String(req.params.id);
  getDb().prepare('UPDATE items SET is_pinned = 0 WHERE identifier = ?').run(id);
  res.json({ ok: true });
}

function safeJsonParse<T>(s: string): T | null {
  try {
    return JSON.parse(s) as T;
  } catch {
    return null;
  }
}
