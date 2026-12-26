import { describe, it, expect } from 'vitest';
import { createSession, verifySession } from './session.js';

describe('session JWT', () => {
  it('signs and verifies a session', async () => {
    const token = await createSession('owner-1', 3600);
    expect(token.split('.')).toHaveLength(3);
    const payload = await verifySession(token);
    expect(payload?.sub).toBe('owner-1');
  });

  it('rejects expired sessions', async () => {
    const token = await createSession('owner-1', -10);
    expect(await verifySession(token)).toBeNull();
  });

  it('rejects tampered signature', async () => {
    const token = await createSession('owner-1', 3600);
    const [h, b, s] = token.split('.');
    const forged = `${h}.${b.replace(/.$/, 'x')}.${s}`;
    expect(await verifySession(forged)).toBeNull();
  });
});
