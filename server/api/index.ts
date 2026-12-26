// Vercel serverless function entrypoint (Node runtime).
//
// Vercel's static hosting serves web/dist; vercel.json rewrites /api/* here.
// process.env is read lazily by env.ts, so no setup is needed before import.
import { handle } from '@hono/vercel';
import { createApp } from '../src/app.js';

export const config = { runtime: 'nodejs', maxDuration: 300 };

export default handle(createApp());
