// Netlify Functions (v2) entrypoint: Request -> Response, streaming capable.
// `config.path` routes /api/* to this function, so no redirect rule is needed.
import { handle } from '@hono/netlify';
import { createApp } from '../../src/app.js';

export default handle(createApp());

export const config = { path: '/api/*' };
