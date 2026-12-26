import { describe, it, expect } from 'vitest';
import { hmacSha256 } from './hmac.js';

describe('hmacSha256', () => {
  it('round-trips a signature via base64url', async () => {
    const sig = await hmacSha256('secret', 'header.body');
    expect(typeof sig).toBe('string');
    expect(sig).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(sig).toHaveLength(43); // 32 bytes => 43 base64url chars, unpadded
  });
  it('differs for different messages', async () => {
    const a = await hmacSha256('secret', 'one');
    const b = await hmacSha256('secret', 'two');
    expect(a).not.toBe(b);
  });
});
