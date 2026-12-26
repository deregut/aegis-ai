import { b64urlEncode, utf8encode } from './base64.js';

const c = globalThis.crypto;

/** HMAC-SHA-256 over `message` with `secret`, returned as base64url (no padding). */
export async function hmacSha256(secret: string, message: string): Promise<string> {
  const key = await c.subtle.importKey(
    'raw',
    utf8encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await c.subtle.sign('HMAC', key, utf8encode(message));
  return b64urlEncode(new Uint8Array(sig));
}
