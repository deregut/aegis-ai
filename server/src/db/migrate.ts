import { readdir, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql, runInTransaction } from './client.js';
import { logger } from '../lib/logger.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
// src/db -> server/drizzle (dev, tsx) and dist/db -> server/drizzle (built)
const MIGRATIONS_DIR = join(__dirname, '..', '..', 'drizzle');

/**
 * Split a SQL script into statements. Understands '…' and "…" quoting,
 * -- line comments, block comments and $tag$ … $tag$ dollar quoting, so
 * a semicolon or apostrophe inside any of those never splits a statement.
 */
export function splitStatements(source: string): string[] {
  const out: string[] = [];
  let cur = '';
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === '-' && next === '-') {
      const end = source.indexOf('\n', i);
      i = end === -1 ? n : end + 1;
      cur += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end === -1 ? n : end + 2;
      cur += ' ';
      continue;
    }
    if (ch === "'" || ch === '"') {
      let j = i + 1;
      while (j < n) {
        if (source[j] === ch) {
          if (source[j + 1] === ch) { j += 2; continue; } // escaped '' or ""
          break;
        }
        j++;
      }
      cur += source.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if (ch === '$') {
      const m = /^\$[A-Za-z_]*\$/.exec(source.slice(i));
      if (m) {
        const tag = m[0];
        const end = source.indexOf(tag, i + tag.length);
        const stop = end === -1 ? n : end + tag.length;
        cur += source.slice(i, stop);
        i = stop;
        continue;
      }
    }
    if (ch === ';') {
      const t = cur.trim();
      if (t) out.push(t);
      cur = '';
      i++;
      continue;
    }
    cur += ch;
    i++;
  }
  const t = cur.trim();
  if (t) out.push(t);
  return out;
}

export async function runMigrations(dir = MIGRATIONS_DIR): Promise<string[]> {
  await sql`CREATE TABLE IF NOT EXISTS __drizzle_migrations (
      id serial PRIMARY KEY,
      name text NOT NULL UNIQUE,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`;

  let files: string[];
  try {
    files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
  } catch {
    logger.warn({ dir }, 'no migrations directory found; skipping');
    return [];
  }

  await sql`ALTER TABLE __drizzle_migrations ADD COLUMN IF NOT EXISTS checksum text`;

  const applied: string[] = [];
  for (const file of files) {
    const source = await readFile(join(dir, file), 'utf8');
    const checksum = createHash('sha256').update(source).digest('hex');
    const done = (await sql`SELECT checksum FROM __drizzle_migrations WHERE name = ${file}`) as { checksum: string | null }[];
    // The schema file is idempotent (IF NOT EXISTS everywhere), so an updated
    // file is simply applied again; an unchanged one is skipped.
    if (done.length > 0 && done[0].checksum === checksum) continue;
    if (done.length > 0 && done[0].checksum === null) {
      // Recorded before checksums existed: apply once more to pick up upgrades.
      logger.info({ file }, 're-applying migration (no checksum recorded)');
    } else if (done.length > 0) logger.info({ file }, 're-applying changed migration');
    else logger.info({ file }, 'applying migration');
    // Each file is applied atomically together with its bookkeeping row.
    await runInTransaction([
      ...splitStatements(source).map((text) => ({ text })),
      {
        text: 'INSERT INTO __drizzle_migrations (name, checksum) VALUES ($1, $2) ON CONFLICT (name) DO UPDATE SET checksum = EXCLUDED.checksum, applied_at = now()',
        params: [file, checksum],
      },
    ]);
    applied.push(file);
    logger.info({ file }, 'migration applied');
  }
  return applied;
}

// CLI: `npm run db:migrate` (works for every deployment target; run it from a
// machine/CI that has DATABASE_URL before deploying serverless builds).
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
