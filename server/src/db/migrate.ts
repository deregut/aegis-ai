import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql, runInTransaction } from './client.js';
import { logger } from '../lib/logger.js';
import { applyMigrations, splitStatements, type MigrationFile } from './migrate-core.js';

export { splitStatements };

const __dirname = dirname(fileURLToPath(import.meta.url));
// src/db -> server/drizzle (dev, tsx) and dist/db -> server/drizzle (built)
const MIGRATIONS_DIR = join(__dirname, '..', '..', 'drizzle');

/** Node runner (startup + CLI): reads server/drizzle/*.sql from disk. */
export async function runMigrations(dir = MIGRATIONS_DIR): Promise<string[]> {
  let files: MigrationFile[];
  try {
    const names = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
    files = await Promise.all(names.map(async (name) => ({ name, sql: await readFile(join(dir, name), 'utf8') })));
  } catch {
    logger.warn({ dir }, 'no migrations directory found; skipping');
    return [];
  }
  return applyMigrations({ sql: (text, params = []) => sql(text, params), runInTransaction }, files);
}

// CLI: `npm run db:migrate` (works for every deployment target; optional for
// serverless builds, which also migrate automatically on their first request).
const invokedDirectly = (() => {
  try {
    return resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
})();
if (invokedDirectly) {
  await import('dotenv/config');
  runMigrations()
    .then((files) => {
      logger.info({ applied: files }, files.length ? 'migrations complete' : 'database already up to date');
      process.exit(0);
    })
    .catch((err) => {
      logger.error({ err }, 'migration failed');
      process.exit(1);
    });
}
