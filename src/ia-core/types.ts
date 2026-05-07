/**
 * Shared types for the Internet Archive client + indexer + downloader.
 *
 * Patterned after the IA REST shapes:
 *   - https://archive.org/metadata/{id}     -> IAMetadataResponse
 *   - https://archive.org/advancedsearch.php?output=json  -> IASearchResponse
 *   - https://archive.org/download/{id}/{file}             -> raw file bytes
 *
 * Field set is intentionally lossy: only the fields ia-supernode actually uses
 * downstream are typed. Unknown extra fields fall through as `unknown`.
 */

export type MediaType =
  | 'movies'
  | 'audio'
  | 'texts'
  | 'image'
  | 'software'
  | 'web'
  | 'data'
  | 'collection'
  | 'account'
  | 'tv';

export interface IAItemSummary {
  identifier: string;
  title?: string;
  description?: string;
  creator?: string | string[];
  date?: string;
  year?: number;
  mediatype?: MediaType;
  collection?: string[];
  subject?: string[];
  item_size?: number;
  downloads?: number;
  avg_rating?: number;
  publicdate?: string;
}

export interface IAItemMetadata extends IAItemSummary {
  /** All other fields IA returns we don't bother typing. */
  [k: string]: unknown;
}

export interface IAFile {
  name: string;
  source?: 'original' | 'derivative' | 'metadata';
  format?: string;
  size?: string;
  md5?: string;
  sha1?: string;
  crc32?: string;
  mtime?: string;
  length?: string;
  height?: string;
  width?: string;
  bitrate?: string;
  original?: string;
  [k: string]: unknown;
}

export interface IAMetadataResponse {
  metadata: IAItemMetadata;
  files: IAFile[];
  files_count?: number;
  server?: string;
  dir?: string;
  d1?: string;
  d2?: string;
  uniq?: number;
  workable_servers?: string[];
}

export interface IASearchResponse {
  response: {
    numFound: number;
    start: number;
    docs: IAItemSummary[];
  };
  responseHeader?: {
    status: number;
    QTime: number;
  };
}

export interface IASearchOptions {
  /** Lucene-style query, e.g. `creator:"NASA" AND mediatype:movies`. */
  q: string;
  /** Whitelist of fields to fetch. Defaults sensible for browser-style display. */
  fl?: string[];
  /** Sort orderings (IA supports up to 3). e.g. `["downloads desc", "date desc"]`. */
  sort?: string[];
  /** Page size, max 999 per IA's docs. */
  rows?: number;
  /** Cursor mark for deep pagination; preferred over page= for >10k results. */
  cursorMark?: string;
  /** 1-indexed page; ignored if cursorMark is set. */
  page?: number;
}

export interface EpisodeInfo {
  identifier: string;
  filename: string;
  season: number;
  episode: number;
  title: string;
  format: string;
  size: number;
}

export interface SeriesMetadata {
  identifier: string;
  title: string;
  description?: string;
  totalEpisodes: number;
  seasons: Map<number, EpisodeInfo[]>;
  formats: Set<string>;
}
