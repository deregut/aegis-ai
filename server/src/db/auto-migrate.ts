// Automatic schema migration for serverless entrypoints (Workers, Vercel,
// Netlify). Each instance migrates once, before it handles its first request,
// so merge → auto-deploy needs no manual `npm run db:migrate`.
//
// The specifier below is '../db/client.js' on purpose: wrangler.toml aliases
// exactly that specifier to the Neon HTTP client, so the Worker bundle gets
// edge-client.ts while Node (Vercel/Netlify) gets the node-postgres pool.
import { sql, runInTransaction } from '../db/client.js';
import { env } from '../env.js';
import { logger } from '../lib/logger.js';
import { applyMigrations } from './migrate-core.js';
import { MIGRATIONS } from './migrations.generated.js';

export interface MigrationGate {
  /** Resolves once this instance's schema is current; rejects on failure. */
  ensure(): Promise<void>;
  /** null when the request may proceed, else a 503 JSON response. */
  check(): Promise<Response | null>;
}

/**
 * Memoize `run` as a single in-flight promise per instance. Success is cached
 * forever; a failure is NOT cached, so the next request tries again.
 * AUTO_MIGRATE defaults to on; only an explicit 'false' skips migration.
 */
export function createMigrationGate(run: () => Promise<unknown>, autoMigrate: () => string | undefined): MigrationGate {
  let done = false;
  let inflight: Promise<void> | null = null;

  function ensure(): Promise<void> {
    if (done) return Promise.resolve();
    if ((autoMigrate() ?? '').trim().toLowerCase() === 'false') {
      done = true;
      return Promise.resolve();
    }
    if (!inflight) {
      inflight = Promise.resolve()
        .then(run)
        .then(() => {
          done = true;
        })
        .finally(() => {
          inflight = null;
        });
    }
    return inflight;
  }

  async function check(): Promise<Response | null> {
    try {
      await ensure();
      return null;
    } catch (err) {
      logger.error({ err }, 'automatic database migration failed');
      return new Response(
        JSON.stringify({
          error: 'database migration failed',
          detail: (err as Error)?.message ?? String(err),
          retry: 'the migration is retried on the next request',
        }),
        { status: 503, headers: { 'content-type': 'application/json', 'retry-after': '5' } },
      );
    }
  }

  return { ensure, check };
}

const gate = createMigrationGate(async () => {
  const applied = await applyMigrations({ sql: (text, params = []) => sql(text, params), runInTransaction }, MIGRATIONS);
  if (applied.length) logger.info({ applied }, 'migrations applied');
}, () => env.AUTO_MIGRATE);

/** Run pending migrations once per instance (no-op after the first success). */
export const ensureMigrated = gate.ensure;
/** For request handlers: null to continue, or a 503 JSON response on failure. */
export const migrationGate = gate.check;
