// Netlify Functions (v2) entrypoint: Request -> Response, streaming capable.
// `config.path` routes /api/* to this function, so no redirect rule is needed.
// The schema migrates automatically once per instance, before the first request.
import { handle } from '@hono/netlify';
import { createApp } from '../../src/app.js';
import { migrationGate } from '../../src/db/auto-migrate.js';

const handler = handle(createApp());

export default async function netlifyHandler(req: Request, context: unknown): Promise<Response> {
  return (await migrationGate()) ?? handler(req, context);
}

export const config = { path: '/api/*' };
