import { env } from '../env.js';
import { b64decode, b64encode, utf8encode, utf8decode } from './base64.js';

const c = globalThis.crypto;

type CryptoKeyHandle = CryptoKey;

/**
 * Vault cryptography: AES-256-GCM via WebCrypto under the master encryption
 * key. Returns a bound key handle; helpers below operate on it.
 */
export async function deriveAesKey(masterB64: string): Promise<CryptoKeyHandle> {
  const raw = b64decode(masterB64);
  if (raw.length !== 32) {
    throw new Error('ENCRYPTION_KEY must be 32 bytes (base64)');
  }
  return c.subtle.importKey(
    'raw',
    raw,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

let masterKeyPromise: Promise<CryptoKeyHandle> | null = null;

export function getMasterKey(): Promise<CryptoKeyHandle> {
  if (!masterKeyPromise) {
    masterKeyPromise = deriveAesKey(env.ENCRYPTION_KEY).catch((err) => {
      masterKeyPromise = null; // don't cache a failure forever
      throw err;
    });
  }
  return masterKeyPromise;
}

/** SHA-256 of a string, hex-encoded (used to store API tokens). */
export async function sha256Hex(input: string): Promise<string> {
  const digest = await c.subtle.digest('SHA-256', utf8encode(input));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** URL-safe random token with the given number of random bytes. */
export function randomToken(bytes = 32): string {
  const buf = c.getRandomValues(new Uint8Array(bytes));
  return b64encode(buf).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export interface CipherBundle {
  ciphertext: string;
  iv: string;
  authTag: string;
}

export async function encryptString(plaintext: string, key: CryptoKeyHandle): Promise<CipherBundle> {
  const iv = c.getRandomValues(new Uint8Array(12));
  const encoded = utf8encode(plaintext);
  const ct = await c.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoded);
  const ctBuf = new Uint8Array(ct);
  const authTag = ctBuf.subarray(ctBuf.length - 16);
  const body = ctBuf.subarray(0, ctBuf.length - 16);
  return {
    ciphertext: b64encode(body),
    iv: b64encode(iv),
    authTag: b64encode(authTag),
  };
}

export async function decryptString(bundle: CipherBundle, key: CryptoKeyHandle): Promise<string> {
  const iv = b64decode(bundle.iv);
  const body = b64decode(bundle.ciphertext);
  const tag = b64decode(bundle.authTag);
  const combined = new Uint8Array(body.length + tag.length);
  combined.set(body);
  combined.set(tag, body.length);
  const pt = await c.subtle.decrypt({ name: 'AES-GCM', iv }, key, combined);
  return utf8decode(new Uint8Array(pt));
}

/** Constant-time string comparison for password checks. */
export function safeEqual(a: string, b: string): boolean {
  const ab = utf8encode(a);
  const bb = utf8encode(b);
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i++) diff |= ab[i] ^ bb[i];
  return diff === 0;
}

/** PBKDF2 hash of a password with a random salt (for owner password). */
export async function pbkdf2Hash(password: string): Promise<{ hash: string; salt: string }> {
  const salt = c.getRandomValues(new Uint8Array(16));
  const keyMaterial = await c.subtle.importKey('raw', utf8encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await c.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: 210_000, hash: 'SHA-256' },
    keyMaterial,
    256,
  );
  return {
    hash: b64encode(new Uint8Array(bits)),
    salt: b64encode(salt),
  };
}

export async function verifyPbkdf2(password: string, saltB64: string, expectedHashB64: string): Promise<boolean> {
  const salt = b64decode(saltB64);
  const keyMaterial = await c.subtle.importKey('raw', utf8encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await c.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: 210_000, hash: 'SHA-256' },
    keyMaterial,
    256,
  );
  const actual = b64encode(new Uint8Array(bits));
  return safeEqual(actual, expectedHashB64);
}
