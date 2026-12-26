// Node self-hosted entrypoint (Docker / bare metal).
import 'dotenv/config';
import { serve } from '@hono/node-server';
import { createApp } from './app.js';
import { registerSpa } from './static.js';
import { env, loadEnv } from './env.js';
import { logger } from './lib/logger.js';
import { runMigrations } from './db/migrate.js';
import { startScheduler } from './scheduler/scheduler.js';
import { runBackgroundTick } from './scheduler/runner.js';

async function main() {
  loadEnv(); // fail fast with a readable message on bad env
  if (env.AUTO_MIGRATE === 'true') {
    const applied = await runMigrations();
    if (applied.length) logger.info({ applied }, 'migrations applied');
  }

  const app = createApp();
  registerSpa(app);

  const server = serve({ fetch: app.fetch, port: env.PORT, hostname: '0.0.0.0' }, (info) => {
    logger.info({ port: info.port }, 'Aegis AI listening');
  });

  // In-process scheduler: due schedules + queued console tasks + approval expiry.
  const stopScheduler = startScheduler(() => runBackgroundTick());

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'shutting down');
    stopScheduler();
    // stop accepting connections, give in-flight requests up to 10s
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 10_000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err) => {
  logger.error({ err }, 'fatal startup error');
  process.exit(1);
});
