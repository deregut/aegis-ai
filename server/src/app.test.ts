import { describe, it, expect } from 'vitest';
import { createApp } from './app.js';
import { registerSpa } from './static.js';

describe('createApp', () => {
  it('serves /api/health', async () => {
    const app = createApp();
    const res = await app.request('/api/health');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
  });

  it('does not register the SPA fallback (serverless-safe by default) and returns 404', async () => {
    const app = createApp();
    const res = await app.request('/some/spa/route');
    expect(res.status).toBe(404);
  });

  it('registerSpa adds the SPA fallback (Node opt-in)', async () => {
    const app = createApp();
    registerSpa(app);
    const res = await app.request('/some/spa/route');
    expect(res.status).toBe(200);
  });
});
