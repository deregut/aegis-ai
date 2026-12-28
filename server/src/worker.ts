// Cloudflare Worker entrypoint.
//
// Env bindings only exist per request on Workers, so they are injected with
// setEnv() BEFORE the app module graph is loaded (dynamic import). Nothing in
// the app reads env at module scope. Static SPA hosting is done by Workers
// Static Assets (see wrangler.toml [assets]); /api/* is routed here.
import { setEnv } from './env.js';

type AppModule = typeof import('./app.js');
type RunnerModule = typeof import('./scheduler/runner.js');
type MigrateModule = typeof import('./db/auto-migrate.js');

let appPromise: Promise<ReturnType<AppModule['createApp']>> | null = null;

function inject(bindings: Record<string, unknown>): void {
  // AUTO_MIGRATE defaults to 'true' (env.ts); set the var to 'false' to opt out.
  setEnv({ NODE_ENV: 'production', ...bindings });
}

// Loaded after inject() like the app, so it binds the per-request env.
const loadMigrate = (): Promise<MigrateModule> => import('./db/auto-migrate.js');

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
      // Migrate the schema once per instance before the first request.
      const blocked = await (await loadMigrate()).migrationGate();
      if (blocked) return blocked;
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
    // A cron tick can be the first thing a fresh deploy runs: migrate first
    // (throws on failure, so the tick is skipped and retried on the next one).
    await (await loadMigrate()).ensureMigrated();
    const runner: RunnerModule = await import('./scheduler/runner.js');
    ctx.waitUntil(runner.runBackgroundTick().then(() => undefined));
  },
};
