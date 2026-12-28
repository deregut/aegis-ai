import { describe, it, expect } from 'vitest';
import { readdir, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { applyMigrations, sha256Hex, MIGRATION_LOCK_KEY, type MigrationClient, type MigrationStatement } from './migrate-core.js';
import { MIGRATIONS } from './migrations.generated.js';

/** In-memory fake: records every query/transaction; serializes transactions like an advisory lock. */
function fakeDb(opts: { table?: boolean; rows?: { name: string; checksum: string | null }[] } = {}) {
  let table = opts.table ?? true;
  const rows = new Map((opts.rows ?? []).map((r) => [r.name, r.checksum]));
  const queries: string[] = [];
  const transactions: MigrationStatement[][] = [];
  let lock: Promise<void> = Promise.resolve();
  let holders = 0;
  let maxHolders = 0;
  const client: MigrationClient = {
    async sql(text) {
      queries.push(text);
      if (!table) throw Object.assign(new Error('relation "__drizzle_migrations" does not exist'), { code: '42P01' });
      return [...rows].map(([name, checksum]) => ({ name, checksum }));
    },
    async runInTransaction(statements) {
      transactions.push(statements);
      const prev = lock;
      let release!: () => void;
      lock = new Promise((r) => (release = r));
      await prev; // pg_advisory_xact_lock: wait for the previous holder
      holders++;
      maxHolders = Math.max(maxHolders, holders);
      try {
        await new Promise((r) => setTimeout(r, 5));
        for (const s of statements) {
          if (s.text.startsWith('CREATE TABLE IF NOT EXISTS __drizzle_migrations')) table = true;
          const guard = /name = '([^']+)' AND checksum = '([^']+)'/.exec(s.text);
          if (s.text.startsWith('DO $aegis$') && guard && rows.get(guard[1]) === guard[2]) {
            throw new Error('ERROR: aegis:migration-already-applied');
          }
          if (s.text.startsWith('INSERT INTO __drizzle_migrations')) rows.set(s.params![0] as string, s.params![1] as string);
        }
      } finally {
        holders--;
        release();
      }
    },
  };
  return { client, queries, transactions, rows, maxHolders: () => maxHolders };
}

const files = [
  { name: '0002_b.sql', sql: 'ALTER TABLE t ADD COLUMN b text;' },
  { name: '0001_a.sql', sql: "CREATE TABLE t (a text DEFAULT 'x;y');" },
];

describe('migration core (runtime-agnostic)', () => {
  it('embedded migrations match drizzle/*.sql exactly (run `npm run db:embed` after editing)', async () => {
    const dir = new URL('../../drizzle/', import.meta.url);
    const names = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
    expect(MIGRATIONS.map((m) => m.name)).toEqual(names);
    for (const m of MIGRATIONS) expect(m.sql).toBe(await readFile(new URL(m.name, dir), 'utf8'));
  });

  it('checksums with WebCrypto equal the node:crypto checksums already recorded', async () => {
    for (const m of MIGRATIONS) expect(await sha256Hex(m.sql)).toBe(createHash('sha256').update(m.sql).digest('hex'));
  });

  it('empty database: creates bookkeeping and applies every file in order, each under the advisory lock', async () => {
    const db = fakeDb({ table: false });
    expect(await applyMigrations(db.client, files)).toEqual(['0001_a.sql', '0002_b.sql']);
    expect(db.transactions).toHaveLength(3);
    for (const tx of db.transactions) expect(tx[0].text).toBe(`SELECT pg_advisory_xact_lock(${MIGRATION_LOCK_KEY})`);
    expect(db.transactions[1].some((s) => s.text.includes("'x;y'"))).toBe(true);
  });

  it('up-to-date database is a single cheap query and no transaction', async () => {
    const rows = await Promise.all(files.map(async (f) => ({ name: f.name, checksum: await sha256Hex(f.sql) })));
    const db = fakeDb({ rows });
    expect(await applyMigrations(db.client, files)).toEqual([]);
    expect(db.queries).toHaveLength(1);
    expect(db.transactions).toHaveLength(0);
  });

  it('applies only changed or new files', async () => {
    const db = fakeDb({ rows: [{ name: '0001_a.sql', checksum: await sha256Hex(files[1].sql) }, { name: '0002_b.sql', checksum: 'old' }] });
    expect(await applyMigrations(db.client, files)).toEqual(['0002_b.sql']);
  });

  it('concurrent instances: lock serializes them and each file is applied exactly once', async () => {
    const db = fakeDb({ table: false });
    const results = await Promise.all(Array.from({ length: 5 }, () => applyMigrations(db.client, files)));
    expect(results.flat().sort()).toEqual(['0001_a.sql', '0002_b.sql']);
    expect(db.maxHolders()).toBe(1);
    expect(db.rows.size).toBe(2);
  });

  it('propagates real migration errors', async () => {
    const db = fakeDb({ table: true });
    db.client.runInTransaction = async () => {
      throw new Error('syntax error at or near "ALTR"');
    };
    await expect(applyMigrations(db.client, files)).rejects.toThrow('syntax error');
  });
});
