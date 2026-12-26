// Cloudflare Worker entrypoint.
//
// Runs the same Hono app as the Node self-hosted build, but with static SPA
// hosting delegated to Cloudflare (serveStatic is not registered). Platform
// env bindings are injected via setEnv() before the first request.
//
// Also exposes a guarded /api/cron route for Cloudflare Cron Triggers, so the
// scheduler tick can run without a long-lived setInterval.
import { createApp } from './app.js';
import { setEnv } from './env.js';
import { tickSchedules } from './scheduler/scheduler.js';

export interface Bindings {
  DATABASE_URL: string;
  S3_ENDPOINT: string;
  S3_BUCKET: string;
  S3_ACCESS_KEY_ID: string;
  S3_SECRET_ACCESS_KEY: string;
  S3_REGION?: string;
  ENCRYPTION_KEY: string;
  SESSION_SECRET: string;
  OWNER_PASSWORD?: string;
  CORS_ORIGIN?: string;
  AUTO_MIGRATE?: string;
  CRON_SECRET?: string;
  [key: string]: unknown;
}

const app = createApp();
let envInjected = false;

function injectEnv(bindings: Bindings): void {
  if (envInjected) return;
  // Bindings carry all required values; pass through to the validated env model.
  setEnv({
    DATABASE_URL: bindings.DATABASE_URL,
    S3_ENDPOINT: bindings.S3_ENDPOINT,
    S3_BUCKET: bindings.S3_BUCKET,
    S3_ACCESS_KEY_ID: bindings.S3_ACCESS_KEY_ID,
    S3_SECRET_ACCESS_KEY: bindings.S3_SECRET_ACCESS_KEY,
    S3_REGION: bindings.S3_REGION ?? 'us-east-1',
    ENCRYPTION_KEY: bindings.ENCRYPTION_KEY,
    SESSION_SECRET: bindings.SESSION_SECRET,
    OWNER_PASSWORD: bindings.OWNER_PASSWORD ?? 'change-me-strong-password',
    CORS_ORIGIN: bindings.CORS_ORIGIN ?? '',
    AUTO_MIGRATE: bindings.AUTO_MIGRATE ?? 'false', // migrations are a deploy step
    NODE_ENV: 'production',
  });
  envInjected = true;
}

/**
 * Cron trigger handler: runs a scheduler tick. Guarded by CRON_SECRET for
 * when invoked over HTTP from a Cron Trigger or an external scheduler.
 */
async function handleCron(request: Request, env: Bindings): Promise<Response> {
  const expected = env.CRON_SECRET;
  if (expected) {
    const provided = request.headers.get('x-cron-secret') ?? request.headers.get('authorization')?.replace(/^Bearer /, '');
    if (provided !== expected) {
      return new Response('unauthorized', { status: 401 });
    }
  }
  await tickSchedules(async () => {});
  return new Response('ok', { status: 200 });
}

export default {
  async fetch(request: Request, env: Bindings, ctx: ExecutionContext): Promise<Response> {
    injectEnv(env);
    if (request.method === 'GET' && new URL(request.url).pathname === '/api/cron') {
      return handleCron(request, env);
    }
    return app.fetch(request, env, ctx);
  },

  async scheduled(_event: ScheduledEvent, env: Bindings, ctx: ExecutionContext): Promise<void> {
    injectEnv(env);
    await tickSchedules(async () => {});
  },
};
