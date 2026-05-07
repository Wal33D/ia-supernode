/**
 * Single-password gate.
 *
 * Set IA_PASSWORD in env. Clients authenticate via:
 *   1. POST /api/login { password }          -> Set-Cookie: ia_session=<HMAC token>
 *   2. Authorization: Bearer <token>         (same token works as a header)
 *
 * Token is just `expiry|hmac(expiry|secret)`. No user model, no roles, no
 * refresh logic — this is gated for one person and we don't need more.
 *
 * The HMAC secret is IA_SESSION_SECRET. If unset, defaults to a stable value
 * derived from IA_PASSWORD itself (so tokens stay valid across restarts as
 * long as the password doesn't change).
 */

import { createHmac, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

const PASSWORD = process.env.IA_PASSWORD ?? '';
const SECRET = process.env.IA_SESSION_SECRET ?? `default-${PASSWORD}-secret`;
const COOKIE_NAME = 'ia_session';
const SESSION_DAYS = parseInt(process.env.IA_SESSION_DAYS ?? '30', 10);

const PUBLIC_PATHS = new Set(['/api/health', '/api/login']);

export function isAuthEnabled(): boolean {
  return PASSWORD.length > 0;
}

export function makeToken(expiresAt: number = defaultExpiry()): string {
  const expStr = String(expiresAt);
  const sig = createHmac('sha256', SECRET).update(expStr).digest('hex');
  return `${expStr}.${sig}`;
}

export function verifyToken(token: string): boolean {
  if (!token) return false;
  const [expStr, sig] = token.split('.');
  if (!expStr || !sig) return false;
  const exp = parseInt(expStr, 10);
  if (!Number.isFinite(exp) || Date.now() > exp) return false;
  const expected = createHmac('sha256', SECRET).update(expStr).digest('hex');
  if (sig.length !== expected.length) return false;
  try {
    return timingSafeEqual(Buffer.from(sig, 'hex'), Buffer.from(expected, 'hex'));
  } catch {
    return false;
  }
}

export function authMiddleware(req: Request, res: Response, next: NextFunction): void {
  if (!isAuthEnabled()) return next();
  if (!req.path.startsWith('/api/')) return next();
  if (PUBLIC_PATHS.has(req.path)) return next();

  const bearer = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const cookieToken = parseSessionCookie(req.headers.cookie);
  const token = bearer || cookieToken;
  if (token && verifyToken(token)) return next();

  res.status(401).json({ error: 'unauthorized' });
}

export function login(req: Request, res: Response): void {
  if (!isAuthEnabled()) {
    res.status(503).json({ error: 'login disabled (IA_PASSWORD not set on server)' });
    return;
  }
  const supplied = String((req.body && req.body.password) || '');
  if (supplied.length === 0) {
    res.status(400).json({ error: 'password required' });
    return;
  }

  const expected = Buffer.from(PASSWORD);
  const got = Buffer.from(supplied);
  if (got.length !== expected.length || !timingSafeEqual(got, expected)) {
    res.status(401).json({ error: 'wrong password' });
    return;
  }

  const expiry = defaultExpiry();
  const token = makeToken(expiry);
  const ageSec = Math.floor((expiry - Date.now()) / 1000);
  const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
  res.setHeader('Set-Cookie', [
    `${COOKIE_NAME}=${token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${ageSec}`,
    ...(isHttps ? ['Secure'] : []),
  ].join('; '));
  res.json({ ok: true, token });
}

export function logout(_req: Request, res: Response): void {
  res.setHeader(
    'Set-Cookie',
    `${COOKIE_NAME}=deleted; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`,
  );
  res.json({ ok: true });
}

function parseSessionCookie(cookieHeader: string | undefined): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const [k, ...rest] = part.trim().split('=');
    if (k === COOKIE_NAME && rest.length) return rest.join('=');
  }
  return null;
}

function defaultExpiry(): number {
  return Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000;
}
