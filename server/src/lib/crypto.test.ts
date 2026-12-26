import { describe, it, expect } from 'vitest';
import { deriveAesKey, encryptString, decryptString, pbkdf2Hash, verifyPbkdf2, needsRehash, PBKDF2_ITERATIONS } from './crypto.js';
import { webcrypto } from 'node:crypto';

const KEY = Buffer.from('0123456789abcdef0123456789abcdef', 'utf8').toString('base64'); // 32 bytes

describe('AES-256-GCM vault crypto', () => {
  it('round-trips a secret', async () => {
    const key = await deriveAesKey(KEY);
    const bundle = await encryptString('sk-super-secret-123', key);
    expect(bundle.ciphertext).toBeTruthy();
    expect(bundle.iv).toBeTruthy();
    expect(bundle.authTag).toBeTruthy();
    const plain = await decryptString(bundle, key);
    expect(plain).toBe('sk-super-secret-123');
  });

  it('fails on tampered ciphertext', async () => {
    const key = await deriveAesKey(KEY);
    const bundle = await encryptString('hello', key);
    const tampered = { ...bundle, ciphertext: 'AAAA' + bundle.ciphertext.slice(4) };
    await expect(decryptString(tampered, key)).rejects.toThrow();
  });

  it('rejects wrong-length master key', async () => {
    await expect(deriveAesKey(Buffer.from('short').toString('base64'))).rejects.toThrow();
  });
});

describe('PBKDF2 owner password', () => {
  it('hashes and verifies', async () => {
    const { hash, salt } = await pbkdf2Hash('correct horse battery staple');
    expect(await verifyPbkdf2('correct horse battery staple', salt, hash)).toBe(true);
    expect(await verifyPbkdf2('wrong password', salt, hash)).toBe(false);
  });

  it('stores the iteration count (Workers-compatible) and still verifies legacy 210k hashes', async () => {
    const { hash, salt } = await pbkdf2Hash('another long password');
    expect(hash.startsWith(`pbkdf2-sha256$${PBKDF2_ITERATIONS}$`)).toBe(true);
    expect(PBKDF2_ITERATIONS).toBeLessThanOrEqual(100_000);
    expect(needsRehash(hash)).toBe(false);

    const legacySalt = new Uint8Array(16).fill(3);
    const km = await webcrypto.subtle.importKey('raw', new TextEncoder().encode('legacy password!'), 'PBKDF2', false, ['deriveBits']);
    const bits = await webcrypto.subtle.deriveBits({ name: 'PBKDF2', salt: legacySalt, iterations: 210_000, hash: 'SHA-256' }, km, 256);
    const legacy = Buffer.from(bits).toString('base64');
    const legacySaltB64 = Buffer.from(legacySalt).toString('base64');
    expect(needsRehash(legacy)).toBe(true);
    expect(await verifyPbkdf2('legacy password!', legacySaltB64, legacy)).toBe(true);
    expect(await verifyPbkdf2('nope', legacySaltB64, legacy)).toBe(false);
    expect(await verifyPbkdf2('x', salt, 'pbkdf2-sha256$abc$zzz')).toBe(false);
  });
});
