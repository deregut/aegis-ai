import { env } from '../env.js';
import { b64urlEncode, b64urlDecode, utf8encode } from '../lib/base64.js';
import { hmacSha256 } from '../lib/hmac.js';
import { safeEqual } from '../lib/crypto.js';

/**
 * Minimal JWT (JWS, HS256) session token signed with SESSION_SECRET.
 * `ver` is the owner's session_version: bumping it in the DB (password change,
 * "log out everywhere") invalidates every outstanding token.
 */

export interface SessionPayload {
  sub: string;
  iat: number;
  exp: number;
  iss: string;
  ver: number;
}

const HEADER = b64urlEncode(utf8encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
export const SESSION_TTL_SECONDS = 7 * 24 * 3600;

export async function signSession(payload: SessionPayload): Promise<string> {
  const body = b64urlEncode(utf8encode(JSON.stringify(payload)));
  const sig = await hmacSha256(env.SESSION_SECRET, `${HEADER}.${body}`);
  return `${HEADER}.${body}.${sig}`;
}

export async function verifySession(token: string): Promise<SessionPayload | null> {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, body, sig] = parts;
  if (header !== HEADER) return null; // pin alg/typ
  const expected = await hmacSha256(env.SESSION_SECRET, `${header}.${body}`);
  if (!safeEqual(expected, sig)) return null;
  try {
    const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(body))) as SessionPayload;
    if (payload.iss !== 'aegis' || typeof payload.sub !== 'string') return null;
    if (typeof payload.exp !== 'number' || Date.now() >= payload.exp * 1000) return null;
    if (typeof payload.ver !== 'number') payload.ver = 1;
    return payload;
  } catch {
    return null;
  }
}

export async function createSession(ownerId: string, ttlSeconds = SESSION_TTL_SECONDS, version = 1): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return signSession({ sub: ownerId, iat: now, exp: now + ttlSeconds, iss: 'aegis', ver: version });
}

export const SESSION_COOKIE = 'aegis_session';

/** Whether the browser reached us over HTTPS (directly or through a TLS-terminating proxy). */
export function requestIsHttps(url: string, forwardedProto?: string | null): boolean {
  const fp = forwardedProto?.split(',')[0]?.trim().toLowerCase();
  if (fp) return fp === 'https';
  return url.startsWith('https:');
}

export function cookieOptions(req?: { url: string; header: (name: string) => string | undefined }) {
  return {
    httpOnly: true,
    // Secure whenever the page is served over HTTPS. A plain-HTTP deployment
    // (e.g. http://ip:port) would otherwise never keep the login cookie.
    // COOKIE_CROSS_SITE: the web app is hosted on a different site than the API
    // (static-only hosting). Browsers then require SameSite=None + Secure.
    secure: env.COOKIE_CROSS_SITE || (req ? requestIsHttps(req.url, req.header('x-forwarded-proto')) : env.NODE_ENV === 'production'),
    sameSite: (env.COOKIE_CROSS_SITE ? 'None' : 'Strict') as 'None' | 'Strict',
    path: '/',
    maxAge: SESSION_TTL_SECONDS,
  };
}
