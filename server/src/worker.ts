// Cloudflare Worker entrypoint.
//
// Env bindings only exist per request on Workers, so they are injected with
// setEnv() BEFORE the app module graph is loaded (dynamic import). Nothing in
// the app reads env at module scope. Static SPA hosting is done by Workers
// Static Assets (see wrangler.toml [assets]); /api/* is routed here.
import { setEnv } from './env.js';

type AppModule = typeof import('./app.js');
type RunnerModule = typeof import('./scheduler/runner.js');

let appPromise: Promise<ReturnType<AppModule['createApp']>> | null = null;

function inject(bindings: Record<string, unknown>): void {
  setEnv({ NODE_ENV: 'production', AUTO_MIGRATE: 'false', ...bindings });
}

function getApp() {
  if (!appPromise) {
    appPromise = import('./app.js').then((m) => m.createApp()).catch((err) => {
      appPromise = null; // allow a retry after fixing bindings
      throw err;
    });
  }
  return appPromise;
}

export default {
  async fetch(request: Request, env: Record<string, unknown>, ctx: ExecutionContext): Promise<Response> {
    inject(env);
    try {
      const app = await getApp();
      return app.fetch(request, env, ctx);
    } catch (err) {
      // Most likely a missing/invalid binding: say which one instead of a blank 500.
      return new Response(JSON.stringify({ error: 'server misconfigured', detail: (err as Error).message }), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      });
    }
  },

  async scheduled(_event: ScheduledEvent, env: Record<string, unknown>, ctx: ExecutionContext): Promise<void> {
    inject(env);
    const runner: RunnerModule = await import('./scheduler/runner.js');
    ctx.waitUntil(runner.runBackgroundTick().then(() => undefined));
  },
};
