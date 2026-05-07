/**
 * Tiny API client. All calls go through fetch with credentials so the
 * HMAC-signed session cookie travels along.
 *
 * Returns null on 401 so the caller can redirect to login.
 */

export interface BookSummary {
  identifier: string;
  title: string;
  author?: string;
  year?: number;
  description?: string;
  cover: string;
  formats: string[];
}

export interface BookDownload {
  format: string;
  label: string;
  url: string;
  size?: number;
}

export interface BookDetail extends BookSummary {
  downloads: BookDownload[];
}

async function jsonRequest<T>(
  path: string,
  init: RequestInit = {},
): Promise<T | { unauthorized: true }> {
  const res = await fetch(path, {
    ...init,
    credentials: 'same-origin',
    headers: {
      'Content-Type': 'application/json',
      ...(init.headers ?? {}),
    },
  });
  if (res.status === 401) return { unauthorized: true };
  if (!res.ok) {
    let detail = '';
    try {
      detail = JSON.stringify(await res.json());
    } catch {
      detail = await res.text();
    }
    throw new Error(`HTTP ${res.status}: ${detail}`);
  }
  return (await res.json()) as T;
}

export async function login(password: string): Promise<{ ok: true } | { error: string }> {
  const res = await fetch('/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify({ password }),
  });
  if (res.ok) return { ok: true };
  try {
    const j = (await res.json()) as { error?: string };
    return { error: j.error ?? `HTTP ${res.status}` };
  } catch {
    return { error: `HTTP ${res.status}` };
  }
}

export async function logout(): Promise<void> {
  await fetch('/api/logout', { method: 'POST', credentials: 'same-origin' });
}

export async function getHealth(): Promise<{ ok: boolean; authRequired: boolean }> {
  const res = await fetch('/api/health');
  return res.json();
}

export async function searchBooks(
  q: string,
  formats: string[] = ['epub', 'pdf'],
  rows = 40,
  page = 1,
): Promise<{ books: BookSummary[]; total: number; page: number } | { unauthorized: true }> {
  const params = new URLSearchParams({
    q,
    format: formats.join(','),
    rows: String(rows),
    page: String(page),
  });
  return jsonRequest(`/api/books?${params.toString()}`);
}

export async function getBook(
  identifier: string,
): Promise<{ book: BookDetail } | { unauthorized: true }> {
  return jsonRequest(`/api/books/${encodeURIComponent(identifier)}`);
}

export async function listWishlist(): Promise<
  { books: BookSummary[] } | { unauthorized: true }
> {
  return jsonRequest('/api/wishlist');
}

export async function addToWishlist(
  identifier: string,
): Promise<{ ok: true } | { unauthorized: true }> {
  return jsonRequest('/api/wishlist', {
    method: 'POST',
    body: JSON.stringify({ identifier }),
  });
}

export async function removeFromWishlist(
  identifier: string,
): Promise<{ ok: true } | { unauthorized: true }> {
  return jsonRequest(`/api/wishlist/${encodeURIComponent(identifier)}`, {
    method: 'DELETE',
  });
}

export function isUnauthorized<T>(r: T | { unauthorized: true }): r is { unauthorized: true } {
  return typeof r === 'object' && r !== null && 'unauthorized' in r;
}
