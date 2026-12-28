import { describe, it, expect, vi } from 'vitest';
import { createMigrationGate } from './auto-migrate.js';

describe('serverless migration gate', () => {
  it('runs once per instance, sharing one in-flight promise between concurrent requests', async () => {
    let release!: () => void;
    const run = vi.fn(() => new Promise<void>((r) => (release = r)));
    const gate = createMigrationGate(run, () => undefined);
    const pending = Array.from({ length: 10 }, () => gate.check());
    await Promise.resolve();
    expect(run).toHaveBeenCalledTimes(1);
    release();
    expect(await Promise.all(pending)).toEqual(Array(10).fill(null));
    await gate.ensure();
    expect(await gate.check()).toBeNull();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('does not cache a failure: answers 503 JSON, then retries on the next request', async () => {
    const run = vi.fn().mockRejectedValueOnce(new Error('connection refused')).mockResolvedValue(undefined);
    const gate = createMigrationGate(run, () => 'true');
    const res = await gate.check();
    expect(res?.status).toBe(503);
    expect(res?.headers.get('content-type')).toContain('application/json');
    const body = await res!.json();
    expect(body.error).toBe('database migration failed');
    expect(body.detail).toContain('connection refused');
    expect(await gate.check()).toBeNull();
    expect(run).toHaveBeenCalledTimes(2);
    expect(await gate.check()).toBeNull();
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('concurrent requests during a failing run all get 503 and the next one retries', async () => {
    let fail!: (e: Error) => void;
    const run = vi.fn().mockImplementationOnce(() => new Promise((_r, j) => (fail = j))).mockResolvedValue(undefined);
    const gate = createMigrationGate(run, () => undefined);
    const pending = [gate.check(), gate.check(), gate.check()];
    await Promise.resolve();
    fail(new Error('boom'));
    expect((await Promise.all(pending)).map((r) => r?.status)).toEqual([503, 503, 503]);
    expect(run).toHaveBeenCalledTimes(1);
    expect(await gate.check()).toBeNull();
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("skips migration only when AUTO_MIGRATE is explicitly 'false'", async () => {
    const off = vi.fn();
    const gateOff = createMigrationGate(off, () => 'false');
    expect(await gateOff.check()).toBeNull();
    expect(off).not.toHaveBeenCalled();

    for (const value of [undefined, '', 'true', '1']) {
      const run = vi.fn(async () => {});
      expect(await createMigrationGate(run, () => value).check()).toBeNull();
      expect(run).toHaveBeenCalledTimes(1);
    }
  });
});
