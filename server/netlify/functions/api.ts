// Netlify function entrypoint.
//
// Netlify runs Node, so the `pg` DB client and `createApp()` path work
// unchanged. Static SPA hosting is delegated to Netlify (web/dist); this
// function serves the API only.
import { handle } from '@hono/netlify';
import { createApp } from '../../src/app.js';
import { setEnv } from '../../src/env.js';

setEnv(process.env as Record<string, unknown>);

export const handler = handle(createApp());
