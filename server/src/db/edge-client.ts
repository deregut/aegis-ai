// Cloudflare Workers (edge) database client.
//
// Uses the Neon HTTP driver (a `neon()` query function that speaks Postgres
// over HTTPS — no Node TCP sockets), plus Drizzle's neon-http adapter. Exports
// the SAME surface as ./client.ts (db, sql, connectionString, pool, ping) so
// all application modules work unchanged on edge runtimes.
//
// The client is built by createEdgeClient(queryFn, connectionString). The
// default export wires it to the real Neon query function. Tests inject a fake
// queryFn to exercise the SQL/API-shape logic without a live Neon database.
import { neon } from '@neondatabase/serverless';
import type { NeonQueryFunction } from '@neondatabase/serverless';
import { drizzle } from 'drizzle-orm/neon-http';
import { env } from '../env.js';
import * as schema from './schema.js';

type Row = Record<string, any>;

/**
 * The minimal Neon-style query surface we depend on: callable as a tagged
 * template AND exposing `.query(text, params)`. Drizzle's neon-http adapter
 * expects the full NeonQueryFunction; we cast to it where needed.
 */
export type NeonQueryFn = NeonQueryFunction<any, any>;

export interface EdgeClient {
  connectionString: string;
  sql(strings: TemplateStringsArray, ...values: unknown[]): Promise<Row[]>;
  sql(text: string, ...values: unknown[]): Promise<Row[]>;
  pool: {
    query<T extends Row = Row>(text: string, values?: unknown[]): Promise<{ rows: T[] }>;
  };
  db: ReturnType<typeof drizzle>;
  ping(): Promise<boolean>;
}

export function createEdgeClient(queryFn: NeonQueryFn, connectionStringValue: string): EdgeClient {
  function sql(strings: TemplateStringsArray | string, ...values: unknown[]): Promise<Row[]> {
    if (typeof strings === 'string') {
      // Callers use either sql('...', a, b) or sql('...', [a, b]).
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

  async function ping(): Promise<boolean> {
    try {
      const rows = await sql`select 1 as ok`;
      return !!rows && rows[0]?.ok === 1;
    } catch {
      return false;
    }
  }

  return { connectionString: connectionStringValue, sql: sql as EdgeClient['sql'], pool, db, ping };
}

export const connectionString = env.DATABASE_URL;
const neonQuery = neon(connectionString) as unknown as NeonQueryFn;

const client = createEdgeClient(neonQuery, connectionString);

export const sql = client.sql;
export const pool = client.pool;
export const db = client.db;
export const ping = client.ping;
