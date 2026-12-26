// Node-only static serving for the self-hosted deployment (Docker / npm run
// start). Kept in its own module so serverless entrypoints never import it —
// its node:fs / @hono/node-server imports stay out of edge bundles.
import type { Hono } from 'hono';
import { serveStatic } from '@hono/node-server/serve-static';
import { readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const WEB_DIST = join(__dirname, '..', '..', 'web', 'dist');

export function registerSpa(app: Hono): void {
  app.use('*', serveStatic({ root: WEB_DIST }));
  app.get('*', async (c) => {
    if (c.req.path.startsWith('/api/') || c.req.path === '/api') return c.json({ error: 'not found' }, 404);
    try {
      const html = await readFile(join(WEB_DIST, 'index.html'), 'utf8');
      return c.html(html);
    } catch {
      return c.text('Aegis AI server is running (web build not found). Build it with `npm run build -w web`.', 200);
    }
  });
}
