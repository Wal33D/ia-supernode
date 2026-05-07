/**
 * Episode parsing + dedup.
 *
 * Given an IA item's file list, identifies video files that look like
 * episodes of a series, extracts (season, episode, title), and dedupes
 * multiple quality variants of the same episode.
 *
 * Adapted from chromecast-video-player/src/services/internetArchiveService.ts.
 * Filename patterns currently recognized:
 *   - "Season 01/101 - Pilot.mkv"     (King of the Hill / 100s-numbered seasons)
 *   - "Show.S03E07.Title.mp4"         (Plex / scene standard)
 *   - "Show 3x07 - Title.mp4"         (older fan rip naming)
 *   - "Season 3/Episode 07 - Title"   (folder-based)
 *
 * Add new patterns by appending to PATTERNS; the first match wins.
 */

import type { EpisodeInfo, IAFile, SeriesMetadata } from './types.js';

const VIDEO_EXTS = new Set([
  '.mp4',
  '.mkv',
  '.avi',
  '.m4v',
  '.mpg',
  '.mpeg',
  '.webm',
  '.mov',
  '.flv',
  '.wmv',
]);

interface ParsedEpisodeFields {
  season: number;
  episode: number;
  title: string;
  format: string;
}

type Pattern = {
  name: string;
  test: RegExp;
  /** Some patterns need post-processing (e.g. 100s-numbered season folders). */
  build: (m: RegExpMatchArray) => ParsedEpisodeFields | null;
};

const PATTERNS: Pattern[] = [
  // King of the Hill: "Season 01/101 - Pilot.mkv"
  {
    name: 'season-folder-3digit',
    test: /Season\s*(\d+)[\/\\](\d{3})\s*[-–]\s*(.+?)\.(\w+)$/i,
    build: (m) => ({
      season: parseInt(m[1] ?? '0', 10),
      episode: parseInt(m[2] ?? '0', 10) % 100,
      title: (m[3] ?? '').trim(),
      format: (m[4] ?? '').toLowerCase(),
    }),
  },
  // Standard Plex: "Show.S01E01.Title.ext" or "S01E01 - Title.ext"
  {
    name: 's-e-standard',
    test: /[Ss](\d+)[Ee](\d+)\s*[-–_.]?\s*(.+?)\.(\w+)$/,
    build: (m) => ({
      season: parseInt(m[1] ?? '0', 10),
      episode: parseInt(m[2] ?? '0', 10),
      title: (m[3] ?? '').trim(),
      format: (m[4] ?? '').toLowerCase(),
    }),
  },
  // Older format: "Show 1x01 - Title.ext"
  {
    name: 'season-x-episode',
    test: /(\d+)x(\d+)\s*[-–_.]?\s*(.+?)\.(\w+)$/,
    build: (m) => ({
      season: parseInt(m[1] ?? '0', 10),
      episode: parseInt(m[2] ?? '0', 10),
      title: (m[3] ?? '').trim(),
      format: (m[4] ?? '').toLowerCase(),
    }),
  },
  // Folder-based: "Season 3/Episode 07 - Title.ext"
  {
    name: 'season-folder-episode-word',
    test: /Season\s*(\d+)[\/\\]Episode\s*(\d+)\s*[-–_.]?\s*(.+?)\.(\w+)$/i,
    build: (m) => ({
      season: parseInt(m[1] ?? '0', 10),
      episode: parseInt(m[2] ?? '0', 10),
      title: (m[3] ?? '').trim(),
      format: (m[4] ?? '').toLowerCase(),
    }),
  },
];

export function isVideoFile(filename: string): boolean {
  const lower = filename.toLowerCase();
  for (const ext of VIDEO_EXTS) if (lower.endsWith(ext)) return true;
  return false;
}

export function parseEpisodeInfo(file: IAFile, identifier: string): EpisodeInfo | null {
  if (!isVideoFile(file.name)) return null;
  for (const p of PATTERNS) {
    const m = file.name.match(p.test);
    if (!m) continue;
    const fields = p.build(m);
    if (!fields) continue;
    return {
      identifier,
      filename: file.name,
      season: fields.season,
      episode: fields.episode,
      title: fields.title,
      format: fields.format,
      size: parseInt(file.size ?? '0', 10),
    };
  }
  return null;
}

/**
 * Given multiple variants of the same episode (mp4 + mkv, 480p + 1080p, etc.),
 * pick the best one according to:
 *   1. Format preference: mp4 > mkv > others (mp4 is the most cast-friendly)
 *   2. Size: larger usually means higher quality
 */
export function deduplicateEpisodes(episodes: EpisodeInfo[]): EpisodeInfo[] {
  const byEpNum = new Map<number, EpisodeInfo[]>();
  for (const ep of episodes) {
    const arr = byEpNum.get(ep.episode);
    if (arr) arr.push(ep);
    else byEpNum.set(ep.episode, [ep]);
  }

  const out: EpisodeInfo[] = [];
  for (const variants of byEpNum.values()) {
    variants.sort((a, b) => {
      if (a.format === 'mp4' && b.format !== 'mp4') return -1;
      if (b.format === 'mp4' && a.format !== 'mp4') return 1;
      if (a.format === 'mkv' && b.format !== 'mkv') return -1;
      if (b.format === 'mkv' && a.format !== 'mkv') return 1;
      return b.size - a.size;
    });
    if (variants[0]) out.push(variants[0]);
  }
  out.sort((a, b) => a.episode - b.episode);
  return out;
}

/**
 * Pull a SeriesMetadata structure out of an IA item. Returns null if the item
 * has no recognizable episodes (in which case the caller probably wants to
 * treat it as a single-file item, not a series).
 */
export function buildSeriesMetadata(
  identifier: string,
  metadata: { title?: string; description?: string },
  files: IAFile[],
): SeriesMetadata | null {
  const seasons = new Map<number, EpisodeInfo[]>();
  const formats = new Set<string>();
  let total = 0;

  for (const f of files) {
    const ep = parseEpisodeInfo(f, identifier);
    if (!ep) continue;
    formats.add(ep.format);
    const arr = seasons.get(ep.season);
    if (arr) arr.push(ep);
    else seasons.set(ep.season, [ep]);
  }

  if (seasons.size === 0) return null;

  for (const [season, eps] of seasons) {
    const dedup = deduplicateEpisodes(eps);
    seasons.set(season, dedup);
    total += dedup.length;
  }

  return {
    identifier,
    title: metadata.title ?? identifier,
    description: metadata.description,
    totalEpisodes: total,
    seasons,
    formats,
  };
}

export function findNextEpisode(
  series: SeriesMetadata,
  currentSeason: number,
  currentEpisode: number,
): EpisodeInfo | null {
  const cur = series.seasons.get(currentSeason);
  if (cur) {
    const next = cur.find((e) => e.episode === currentEpisode + 1);
    if (next) return next;
  }
  const nextSeason = series.seasons.get(currentSeason + 1);
  if (nextSeason && nextSeason[0]) return nextSeason[0];
  return null;
}
