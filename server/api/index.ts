// Vercel serverless function entrypoint.
//
// Vercel runs Node, so the same `pg` DB client and `createApp()` path work
// unchanged. Static SPA hosting is delegated to Vercel (files from the web/
// build are served by Vercel's static hosting) — the Hono API app here is
// API-only.
import { handle } from '@hono/vercel';
import { createApp } from '../src/app.js';
import { setEnv } from '../src/env.js';

// Vercel functions run in Node: inject process.env into the validated env model.
setEnv(process.env as Record<string, unknown>);

export default handle(createApp());
