/**
 * The Workers path: applyMigrations through the Neon HTTP client surface
 * (createEdgeClient), backed by an in-process PGlite instead of Neon. Each
 * `.query()` is lazy like Neon's and `.transaction([...])` runs the batch as
 * one non-interactive transaction, exactly how the Neon HTTP driver works.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite-pgvector';
import { createEdgeClient, type NeonQueryFn } from './edge-client.js';
import { applyMigrations, sha256Hex } from './migrate-core.js';
import { MIGRATIONS } from './migrations.generated.js';

let pg: PGlite;

function neonLike(db: PGlite): NeonQueryFn {
  const lazy = (text: string, params: unknown[] = []) => ({
    text,
    params,
    then(ok: (rows: any[]) => unknown, fail?: (e: unknown) => unknown) {
      return db.query(text, params as any[]).then((r) => r.rows).then(ok, fail);
    },
  });
  const fn: any = (strings: TemplateStringsArray, ...values: unknown[]) =>
    lazy(strings.reduce((acc, s, i) => acc + s + (i < values.length ? `$${i + 1}` : ''), ''), values);
  fn.query = lazy;
  fn.transaction = (queries: { text: string; params: unknown[] }[]) =>
    db.transaction(async (tx) => {
      const out = [];
      for (const q of queries) out.push((await tx.query(q.text, q.params as any[])).rows);
      return out;
    });
  return fn as NeonQueryFn;
}

describe('migrations through the edge (Neon HTTP) client', () => {
  beforeAll(async () => {
    pg = await PGlite.create({ extensions: { vector } });
  }, 60_000);
  afterAll(async () => {
    await pg?.close();
  });

  it('creates the whole schema on an empty database, then is a no-op', async () => {
    const edge = createEdgeClient(neonLike(pg));
    const client = { sql: (text: string, params: unknown[] = []) => edge.sql(text, params), runInTransaction: edge.runInTransaction };

    expect(await applyMigrations(client, MIGRATIONS)).toEqual(MIGRATIONS.map((m) => m.name));
    const tables = (await pg.query<{ t: string }>("SELECT table_name AS t FROM information_schema.tables WHERE table_schema = 'public'")).rows.map((r) => r.t);
    for (const t of ['owners', 'settings', 'secrets', '__drizzle_migrations']) expect(tables).toContain(t);
    const rec = (await pg.query<{ checksum: string }>('SELECT checksum FROM __drizzle_migrations')).rows;
    expect(rec.map((r) => r.checksum)).toEqual(await Promise.all(MIGRATIONS.map((m) => sha256Hex(m.sql))));

    // Owner bootstrap works on the fresh schema (same insert ensureOwner runs).
    await pg.query("INSERT INTO owners (password_hash, salt) VALUES ('h', 's') ON CONFLICT DO NOTHING");
    expect((await pg.query<{ n: number }>('SELECT count(*)::int AS n FROM owners')).rows[0].n).toBe(1);

    expect(await applyMigrations(client, MIGRATIONS)).toEqual([]);
    // Two concurrent "instances" after a schema change: applied exactly once.
    const changed = MIGRATIONS.map((m) => ({ ...m, sql: m.sql + '\n-- touched\n' }));
    const results = await Promise.all([applyMigrations(client, changed), applyMigrations(client, changed)]);
    expect(results.flat()).toEqual(MIGRATIONS.map((m) => m.name));
  }, 60_000);
});
