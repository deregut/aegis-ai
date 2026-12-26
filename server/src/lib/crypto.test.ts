import { describe, it, expect } from 'vitest';
import { deriveAesKey, encryptString, decryptString, pbkdf2Hash, verifyPbkdf2 } from './crypto.js';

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
});
