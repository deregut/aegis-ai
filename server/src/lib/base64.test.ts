import { describe, it, expect } from 'vitest';
import { b64encode, b64decode, b64urlEncode, b64urlDecode } from './base64.js';

describe('base64 helpers', () => {
  it('round-trips utf8 bytes', () => {
    const bytes = new TextEncoder().encode('sk-super-secret-123');
    expect(new TextDecoder().decode(b64decode(b64encode(bytes)))).toBe('sk-super-secret-123');
  });
  it('round-trips base64url', () => {
    const bytes = new Uint8Array([0xfb, 0xff, 0x00, 0x01]);
    expect(Array.from(b64urlDecode(b64urlEncode(bytes)))).toEqual(Array.from(bytes));
  });
  it('b64url has no + or / padding', () => {
    expect(b64urlEncode(new Uint8Array([0xff, 0xff, 0xff]))).not.toMatch(/[+\/=]/);
  });
});
