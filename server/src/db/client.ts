import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { logger } from '../lib/logger.js';
import { env } from '../env.js';
import * as schema from './schema.js';

const { Pool } = pg;

export const connectionString = env.DATABASE_URL;

export const pool = new Pool({ connectionString });

type Row = Record<string, any>;

/**
 * Universal SQL executor that works both as a tagged template
 * (sql`select ... ${x}`) and as a plain-string call (sql('select ...')).
 * Returns the rows array; drizzle also uses the same pool under the hood.
 */
export function sql(strings: TemplateStringsArray | string, ...values: unknown[]): Promise<Row[]> {
  if (typeof strings === 'string') {
    return pool.query<Row>(strings).then((r) => r.rows);
  }
  let text = '';
  strings.forEach((s, i) => {
    text += s;
    if (i < values.length) text += '$' + (i + 1);
  });
  return pool.query<Row>(text, values as any[]).then((r) => r.rows);
}

export const db = drizzle(pool, { schema });

export async function ping(): Promise<boolean> {
  try {
    const rows = await sql`select 1 as ok`;
    return !!rows && rows[0]?.ok === 1;
  } catch (err) {
    logger.warn({ err }, 'database ping failed');
    return false;
  }
}
