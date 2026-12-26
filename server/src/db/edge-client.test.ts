import { describe, it, expect } from 'vitest';
import { createEdgeClient, type NeonQueryFn } from './edge-client.js';

/**
 * A fake Neon-style executor: supports tagged-template calls AND `.query(text,
 * params)`. Records the calls so we can assert the SQL shape.
 */
function makeExecutor() {
  const calls: { kind: 'tagged' | 'query'; text: string; params: unknown[] }[] = [];
  function fn(strings: TemplateStringsArray, ...values: unknown[]) {
    // Reconstruct a pseudo-SQL string by interleaving $1..$n like pg does.
    let text = '';
    strings.forEach((s, i) => {
      text += s;
      if (i < values.length) text += `$${i + 1}`;
    });
    calls.push({ kind: 'tagged', text, params: values });
    return Promise.resolve([{ ok: 1 } as any]);
  }
  (fn as any).query = (text: string, params: unknown[] = []) => {
    calls.push({ kind: 'query', text, params });
    return Promise.resolve([{ x: 42 } as any]);
  };
  return { fn: fn as unknown as NeonQueryFn, calls };
}

describe('createEdgeClient', () => {
  it('sql tagged template substitutes $n placeholders and returns rows', async () => {
    const { fn, calls } = makeExecutor();
    const { sql } = createEdgeClient(fn, 'postgres://user@host/db');

    const rows = await sql`select * from t where id = ${'abc'} and n = ${7}`;

    expect(rows).toEqual([{ ok: 1 }]);
    expect(calls).toHaveLength(1);
    expect(calls[0].kind).toBe('tagged');
    expect(calls[0].text).toContain('$1');
    expect(calls[0].text).toContain('$2');
    expect(calls[0].params).toEqual(['abc', 7]);
  });

  it('sql string form calls query(text, params) and returns rows', async () => {
    const { fn, calls } = makeExecutor();
    const { sql } = createEdgeClient(fn, 'postgres://user@host/db');

    const rows = await sql('select * from t where id = $1', ['abc']);

    expect(rows).toEqual([{ x: 42 }]);
    expect(calls[0].kind).toBe('query');
    expect(calls[0].text).toBe('select * from t where id = $1');
    expect(calls[0].params).toEqual(['abc']);
  });

  it('pool.query returns { rows }', async () => {
    const { fn } = makeExecutor();
    const { pool } = createEdgeClient(fn, 'postgres://user@host/db');

    const r = await pool.query('delete from t where id = $1', ['abc']);
    expect(r.rows).toEqual([{ x: 42 }]);
  });

  it('ping resolves true when select 1 succeeds', async () => {
    const { fn } = makeExecutor();
    const { ping } = createEdgeClient(fn, 'postgres://user@host/db');
    await expect(ping()).resolves.toBe(true);
  });

  it('ping resolves false when the query throws', async () => {
    const failing = ((() => Promise.reject(new Error('boom'))) as any);
    const { ping } = createEdgeClient(failing, 'postgres://user@host/db');
    await expect(ping()).resolves.toBe(false);
  });
});
