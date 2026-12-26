import { env } from '../env.js';
import { b64urlEncode, b64urlDecode, utf8encode } from '../lib/base64.js';
import { hmacSha256 } from '../lib/hmac.js';

/**
 * Minimal JWT-ish session token (JWS): header.payload.signature with HMAC
 * SHA-256 over the SESSION_SECRET. We implement it directly to avoid a
 * dependency and to keep signing symmetric.
 */

interface SessionPayload {
  sub: string;
  iat: number;
  exp: number;
  iss: string;
}

export async function signSession(payload: SessionPayload): Promise<string> {
  const header = b64urlEncode(utf8encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
  const body = b64urlEncode(utf8encode(JSON.stringify(payload)));
  const sig = await hmacSha256(env.SESSION_SECRET, `${header}.${body}`);
  return `${header}.${body}.${sig}`;
}

export async function verifySession(token: string): Promise<SessionPayload | null> {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, body, sig] = parts;
  const expected = await hmacSha256(env.SESSION_SECRET, `${header}.${body}`);
  if (expected !== sig) return null;
  try {
    const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(body))) as SessionPayload;
    if (typeof payload.exp !== 'number' || Date.now() >= payload.exp * 1000) return null;
    return payload;
  } catch {
    return null;
  }
}

export async function createSession(ownerId: string, ttlSeconds = 7 * 24 * 3600): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return signSession({ sub: ownerId, iat: now, exp: now + ttlSeconds, iss: 'aegis' });
}

export const SESSION_COOKIE = 'aegis_session';

export function cookieOptions() {
  return {
    httpOnly: true,
    secure: env.NODE_ENV === 'production',
    sameSite: 'strict' as const,
    path: '/',
    maxAge: 7 * 24 * 3600,
  };
}
