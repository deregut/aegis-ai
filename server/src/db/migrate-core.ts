// Runtime-agnostic migration runner shared by every deployment target.
//
// No Node built-ins and no database client import: the caller passes the
// client (node-postgres pool on Node/Vercel/Netlify, Neon HTTP on Workers),
// so this module runs unchanged on every runtime.
//
// Safe for many instances starting at once:
//  * the no-op case (everything applied) is ONE cheap SELECT;
//  * every change runs inside a transaction that first takes a transaction-
//    scoped Postgres advisory lock (pg_advisory_xact_lock), which works with
//    both interactive (pg) and one-shot (Neon HTTP) transactions;
//  * after taking the lock each file re-checks its checksum, so an instance
//    that lost the race skips the file instead of applying it a second time.
import { logger } from '../lib/logger.js';

export interface MigrationFile {
  name: string;
  sql: string;
}

export interface MigrationStatement {
  text: string;
  params?: unknown[];
}

/** The two client calls the runner needs (both db clients export them). */
export interface MigrationClient {
  sql(text: string, params?: unknown[]): Promise<Record<string, any>[]>;
  runInTransaction(statements: MigrationStatement[]): Promise<void>;
}

/** Arbitrary constant: the advisory lock key every Aegis instance migrates under. */
export const MIGRATION_LOCK_KEY = 7_461_002_137;
const LOCK = { text: `SELECT pg_advisory_xact_lock(${MIGRATION_LOCK_KEY})` };
const ALREADY_APPLIED = 'aegis:migration-already-applied';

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

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

const quote = (s: string) => "'" + s.replace(/'/g, "''") + "'";

/** Recorded checksum per file, or null when the bookkeeping table/column is missing. */
async function readApplied(client: MigrationClient): Promise<Map<string, string | null> | null> {
  try {
    const rows = await client.sql('SELECT name, checksum FROM __drizzle_migrations');
    return new Map(rows.map((r) => [r.name as string, (r.checksum as string | null) ?? null]));
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === '42P01' || code === '42703') return null; // undefined table / column
    throw err;
  }
}

/** Apply one file under the lock; false when another instance already applied it. */
export async function applyMigrationFile(client: MigrationClient, file: MigrationFile, checksum: string): Promise<boolean> {
  try {
    await client.runInTransaction([
      LOCK,
      {
        text: `DO $aegis$ BEGIN IF EXISTS (SELECT 1 FROM __drizzle_migrations WHERE name = ${quote(file.name)} AND checksum = ${quote(checksum)}) THEN RAISE EXCEPTION '${ALREADY_APPLIED}'; END IF; END $aegis$`,
      },
      ...splitStatements(file.sql).map((text) => ({ text })),
      {
        text: 'INSERT INTO __drizzle_migrations (name, checksum) VALUES ($1, $2) ON CONFLICT (name) DO UPDATE SET checksum = EXCLUDED.checksum, applied_at = now()',
        params: [file.name, checksum],
      },
    ]);
    return true;
  } catch (err) {
    if (String((err as Error)?.message ?? '').includes(ALREADY_APPLIED)) return false;
    throw err;
  }
}

/**
 * Apply every file whose checksum differs from the recorded one, in name
 * order. Returns the names of the files this call applied.
 */
export async function applyMigrations(client: MigrationClient, files: MigrationFile[]): Promise<string[]> {
  const sorted = [...files].sort((a, b) => a.name.localeCompare(b.name));
  const checksums = await Promise.all(sorted.map((f) => sha256Hex(f.sql)));

  // Fast path: one query, nothing to do.
  let applied = await readApplied(client);
  if (applied && sorted.every((f, i) => applied!.get(f.name) === checksums[i])) return [];

  if (!applied) {
    // Bookkeeping table (or its checksum column) missing: create it under the lock.
    await client.runInTransaction([
      LOCK,
      {
        text: `CREATE TABLE IF NOT EXISTS __drizzle_migrations (
      id serial PRIMARY KEY,
      name text NOT NULL UNIQUE,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`,
      },
      { text: 'ALTER TABLE __drizzle_migrations ADD COLUMN IF NOT EXISTS checksum text' },
    ]);
    applied = new Map();
  }

  const done: string[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const file = sorted[i];
    const recorded = applied.get(file.name);
    if (recorded === checksums[i]) continue;
    // The schema file is idempotent (IF NOT EXISTS everywhere), so an updated
    // file is simply applied again; an unchanged one is skipped.
    if (recorded === null) logger.info({ file: file.name }, 're-applying migration (no checksum recorded)');
    else if (recorded !== undefined) logger.info({ file: file.name }, 're-applying changed migration');
    else logger.info({ file: file.name }, 'applying migration');
    if (await applyMigrationFile(client, file, checksums[i])) {
      done.push(file.name);
      logger.info({ file: file.name }, 'migration applied');
    } else {
      logger.info({ file: file.name }, 'migration already applied by another instance');
    }
  }
  return done;
}
