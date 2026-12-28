// Vercel serverless function entrypoint (Node runtime).
//
// Vercel's static hosting serves web/dist; vercel.json rewrites /api/* here.
// process.env is read lazily by env.ts, so no setup is needed before import.
// The schema migrates automatically once per instance, before the first request.
import { handle } from '@hono/vercel';
import { createApp } from '../src/app.js';
import { migrationGate } from '../src/db/auto-migrate.js';

export const config = { runtime: 'nodejs', maxDuration: 300 };

const handler = handle(createApp());

export default async function vercelHandler(req: Request): Promise<Response> {
  return (await migrationGate()) ?? handler(req);
}
