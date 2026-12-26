// Cloudflare Workers (edge) database client.
//
// Uses the Neon HTTP driver (Postgres over HTTPS, no TCP sockets) plus
// Drizzle's neon-http adapter. Exports the SAME surface as ./client.ts
// (db, sql, pool, runInTransaction, ping). Everything is created lazily so
// importing this module never reads env before setEnv() has run.
import { neon } from '@neondatabase/serverless';
import type { NeonQueryFunction } from '@neondatabase/serverless';
import { drizzle } from 'drizzle-orm/neon-http';
import { env } from '../env.js';
import * as schema from './schema.js';

type Row = Record<string, any>;

export type NeonQueryFn = NeonQueryFunction<any, any>;

export interface Statement {
  text: string;
  params?: unknown[];
}

export interface EdgeClient {
  sql(strings: TemplateStringsArray, ...values: unknown[]): Promise<Row[]>;
  sql(text: string, ...values: unknown[]): Promise<Row[]>;
  pool: {
    query<T extends Row = Row>(text: string, values?: unknown[]): Promise<{ rows: T[] }>;
  };
  db: ReturnType<typeof drizzle>;
  runInTransaction(statements: Statement[]): Promise<void>;
  ping(): Promise<boolean>;
}

export function createEdgeClient(queryFn: NeonQueryFn): EdgeClient {
  function sql(strings: TemplateStringsArray | string, ...values: unknown[]): Promise<Row[]> {
    if (typeof strings === 'string') {
      const params = values.length === 1 && Array.isArray(values[0]) ? values[0] : values;
      return queryFn.query(strings, params as unknown[]) as Promise<Row[]>;
    }
    return queryFn(strings, ...values) as Promise<Row[]>;
  }

  const pool = {
    async query<T extends Row = Row>(text: string, values: unknown[] = []): Promise<{ rows: T[] }> {
      const rows = await (queryFn.query(text, values) as Promise<T[]>);
      return { rows };
    },
  };

  const db = drizzle(queryFn, { schema });

  async function runInTransaction(statements: Statement[]): Promise<void> {
    if (!statements.length) return;
    // Neon HTTP supports non-interactive transactions: all statements are sent
    // in one request and committed atomically.
    await (queryFn as any).transaction(statements.map((s) => queryFn.query(s.text, s.params ?? [])));
  }

  async function ping(): Promise<boolean> {
    try {
      const rows = await sql`select 1 as ok`;
      return !!rows && rows[0]?.ok === 1;
    } catch {
      return false;
    }
  }

  return { sql: sql as EdgeClient['sql'], pool, db, runInTransaction, ping };
}

let client: EdgeClient | null = null;
function getClient(): EdgeClient {
  if (!client) client = createEdgeClient(neon(env.DATABASE_URL) as unknown as NeonQueryFn);
  return client;
}

export const db: EdgeClient['db'] = new Proxy({} as EdgeClient['db'], {
  get(_t, prop) {
    const d = getClient().db as any;
    const v = d[prop];
    return typeof v === 'function' ? v.bind(d) : v;
  },
});
export const sql = ((strings: any, ...values: unknown[]) => (getClient().sql as any)(strings, ...values)) as EdgeClient['sql'];
export const pool: EdgeClient['pool'] = { query: (text, values) => getClient().pool.query(text, values) };
export const runInTransaction = (statements: Statement[]) => getClient().runInTransaction(statements);
export const ping = () => getClient().ping();
