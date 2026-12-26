import { serve } from '@hono/node-server';
import { createApp } from './app.js';
import { registerSpa } from './static.js';
import { env } from './env.js';
import { runMigrations } from './db/migrate.js';
import { startScheduler } from './scheduler/scheduler.js';
import { db } from './db/client.js';
import { jobRuns } from './db/schema.js';
import { eq } from 'drizzle-orm';
import { logger } from './lib/logger.js';

// Register all built-in tools (side-effect registration into the registry).
import './tools/web.js';
import './tools/files.js';
import './tools/memory.js';
import './tools/kb.js';
import './tools/skills.js';
import './tools/code.js';
import './tools/misc.js';
import './tools/agent.js';

async function main() {
  if (env.AUTO_MIGRATE === 'true') {
    await runMigrations();
  }

  const app = createApp();
  registerSpa(app);

  // Scheduler: on run, execute the schedule's payload. By default we just
  // record completion; if the payload carries an agentId + prompt we dispatch
  // a console task.
  const stopScheduler = startScheduler(async (schedule, leaseToken) => {
    try {
      const payload = schedule.payload ?? {};
      await db.update(jobRuns).set({ status: 'done', finishedAt: new Date(), leaseExpiresAt: null }).where(eq(jobRuns.leaseToken, leaseToken));
      logger.info({ scheduleId: schedule.id, payload }, 'scheduled job executed');
    } catch (e) {
      logger.error({ err: e, scheduleId: schedule.id }, 'scheduled job error');
    }
  });

  serve({ fetch: app.fetch, port: env.PORT }, (info) => {
    logger.info(`Aegis AI listening on http://0.0.0.0:${info.port}`);
  });

  const shutdown = async () => {
    logger.info('shutting down');
    stopScheduler();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((err) => {
  logger.error({ err }, 'fatal startup error');
  process.exit(1);
});
