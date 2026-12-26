import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql } from './client.js';
import { logger } from '../lib/logger.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = join(__dirname, '..', '..', 'drizzle');

function splitStatements(source: string): string[] {
  const stmts: string[] = [];
  let current = '';
  let inQuote = false;
  let quoteChar = '';
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (inQuote) {
      current += ch;
      if (ch === quoteChar) inQuote = false;
      continue;
    }
    if (ch === "'" || ch === '"') {
      inQuote = true;
      quoteChar = ch;
      current += ch;
      continue;
    }
    if (ch === ';') {
      const t = current.trim();
      if (t) stmts.push(t);
      current = '';
      continue;
    }
    current += ch;
  }
  const t = current.trim();
  if (t) stmts.push(t);
  return stmts;
}

export async function runMigrations(): Promise<void> {
  await sql`CREATE TABLE IF NOT EXISTS __drizzle_migrations (
      id serial PRIMARY KEY,
      name text NOT NULL UNIQUE,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`;

  let files: string[];
  try {
    files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith('.sql')).sort();
  } catch {
    logger.warn('no migrations directory found; skipping');
    return;
  }

  for (const file of files) {
    const applied = await sql`SELECT 1 FROM __drizzle_migrations WHERE name = ${file}`;
    if (applied.length > 0) {
      logger.info({ file }, 'migration already applied, skipping');
      continue;
    }
    logger.info({ file }, 'applying migration');
    const source = await readFile(join(MIGRATIONS_DIR, file), 'utf8');
    for (const stmt of splitStatements(source)) {
      await sql(stmt);
    }
    await sql`INSERT INTO __drizzle_migrations (name) VALUES (${file})`;
    logger.info({ file }, 'migration applied');
  }
}
