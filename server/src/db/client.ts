import pg from 'pg';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { logger } from '../lib/logger.js';
import { env } from '../env.js';
import * as schema from './schema.js';

const { Pool } = pg;

type Row = Record<string, any>;

let _pool: pg.Pool | null = null;
let _db: NodePgDatabase<typeof schema> | null = null;

function serverless(): boolean {
  const e = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
  return !!(e.VERCEL || e.NETLIFY || e.AWS_LAMBDA_FUNCTION_NAME);
}

function getPool(): pg.Pool {
  if (!_pool) {
    // Serverless functions get one connection each; use Neon's *pooled*
    // connection string there so concurrent invocations don't exhaust Postgres.
    _pool = new Pool({
      connectionString: env.DATABASE_URL,
      max: Number((globalThis as any).process?.env?.PG_POOL_MAX) || (serverless() ? 1 : 10),
      idleTimeoutMillis: serverless() ? 5_000 : 30_000,
    });
    _pool.on('error', (err) => logger.warn({ err }, 'pg pool error'));
  }
  return _pool;
}

function getDb(): NodePgDatabase<typeof schema> {
  if (!_db) _db = drizzle(getPool(), { schema });
  return _db;
}

/** Lazily-initialised so importing this module never reads env. */
export const db: NodePgDatabase<typeof schema> = new Proxy({} as NodePgDatabase<typeof schema>, {
  get(_t, prop) {
    const d = getDb() as any;
    const v = d[prop];
    return typeof v === 'function' ? v.bind(d) : v;
  },
});

export const pool = {
  query<T extends Row = Row>(text: string, values: unknown[] = []): Promise<{ rows: T[] }> {
    return getPool().query<T>(text, values as any[]).then((r) => ({ rows: r.rows }));
  },
};

/**
 * Universal SQL executor that works both as a tagged template
 * (sql`select ... ${x}`) and as a plain-string call (sql('select ...', [params])).
 */
export function sql(strings: TemplateStringsArray | string, ...values: unknown[]): Promise<Row[]> {
  if (typeof strings === 'string') {
    const params = values.length === 1 && Array.isArray(values[0]) ? values[0] : values;
    return getPool().query<Row>(strings, params as any[]).then((r) => r.rows);
  }
  let text = '';
  strings.forEach((s, i) => {
    text += s;
    if (i < values.length) text += '$' + (i + 1);
  });
  return getPool().query<Row>(text, values as any[]).then((r) => r.rows);
}

export interface Statement {
  text: string;
  params?: unknown[];
}

/** Run statements atomically (BEGIN … COMMIT, ROLLBACK on any error). */
export async function runInTransaction(statements: Statement[]): Promise<void> {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    for (const s of statements) await client.query(s.text, (s.params ?? []) as any[]);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function ping(): Promise<boolean> {
  try {
    const rows = await sql`select 1 as ok`;
    return !!rows && rows[0]?.ok === 1;
  } catch (err) {
    logger.warn({ err }, 'database ping failed');
    return false;
  }
}
