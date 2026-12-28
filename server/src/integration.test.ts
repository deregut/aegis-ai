/**
 * Integration tests against a real Postgres (+pgvector). Skipped unless
 * TEST_DATABASE_URL is set. Locally: `npm run test:integration` starts an
 * in-process PGlite server and runs this file.
 *
 * Object storage and embedding providers are replaced with in-memory fakes.
 */
import { describe, it, expect, vi, beforeAll } from 'vitest';

const URL_ = process.env.TEST_DATABASE_URL;
const run = URL_ ? describe : describe.skip;

if (URL_) {
  process.env.DATABASE_URL = URL_;
  process.env.PG_POOL_MAX = '1';
}

// ── fakes ────────────────────────────────────────────────────────────────────
const objects = new Map<string, { body: Uint8Array; type: string }>();
vi.mock('./storage/storage.js', async (orig) => {
  const real = (await orig()) as Record<string, unknown>;
  return {
    ...real,
    putObject: vi.fn(async (key: string, body: string | Uint8Array, type: string) => {
      objects.set(key, { body: typeof body === 'string' ? new TextEncoder().encode(body) : body, type });
    }),
    getObject: vi.fn(async (key: string) => {
      const o = objects.get(key);
      if (!o) throw new Error('download failed: 404');
      return { body: o.body, contentType: o.type, truncated: false };
    }),
    headObject: vi.fn(async (key: string) => {
      const o = objects.get(key);
      return o ? { size: o.body.length, contentType: o.type, etag: 'e' } : null;
    }),
  };
});
vi.mock('./llm/embeddings.js', () => ({
  embedTexts: vi.fn(async (texts: string[]) => ({
    vectors: texts.map((t) => (t.includes('cat') ? [1, 0, 0] : t.includes('dog') ? [0, 1, 0] : [0.5, 0.5, 0.1])),
    dim: 3,
    model: 'fake',
  })),
}));

run('integration (real Postgres)', () => {
  let m: any; // lazily imported modules
  let cookie = '';

  beforeAll(async () => {
    const { pool } = await import('./db/client.js');
    await pool.query('DROP SCHEMA IF EXISTS public CASCADE');
    await pool.query('CREATE SCHEMA public');
    const { runMigrations } = await import('./db/migrate.js');
    expect(await runMigrations()).toEqual(['0001_schema.sql']);
    expect(await runMigrations()).toEqual([]); // idempotent bookkeeping
    m = {
      db: (await import('./db/client.js')).db,
      schema: await import('./db/schema.js'),
      app: (await import('./app.js')).createApp(),
      owner: await import('./auth/owner.js'),
      session: await import('./auth/session.js'),
    };
    const owner = await m.owner.ensureOwner();
    cookie = `aegis_session=${await m.session.createSession(owner.id, 3600, owner.sessionVersion)}`;
  }, 60_000);

  const api = (path: string, init: RequestInit = {}) =>
    m.app.request(`/api${path}`, { ...init, headers: { 'content-type': 'application/json', cookie, ...(init.headers ?? {}) } });

  it('auth: /api/auth/me requires a session (regression: it answered authed:true to anyone)', async () => {
    const anon = await m.app.request('/api/auth/me');
    expect(anon.status).toBe(401);
    const me = await api('/auth/me');
    expect(me.status).toBe(200);
  });

  it('auth: concurrent first logins create exactly one owner', async () => {
    await Promise.all(Array.from({ length: 5 }, () => m.owner.ensureOwner()));
    const { pool } = await import('./db/client.js');
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM owners');
    expect(rows[0].n).toBe(1);
  });

  it('auth: login is throttled after repeated failures', async () => {
    const tryLogin = () => m.app.request('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json', 'x-real-ip': '203.0.113.9' }, body: JSON.stringify({ password: 'wrong-password' }) });
    const statuses = [];
    for (let i = 0; i < 6; i++) statuses.push((await tryLogin()).status);
    expect(statuses.slice(0, 5)).toEqual([401, 401, 401, 401, 401]);
    expect(statuses[5]).toBe(429);
  });

  it('auth: logout-all revokes existing session cookies', async () => {
    const owner = await m.owner.ensureOwner();
    const old = `aegis_session=${await m.session.createSession(owner.id, 3600, owner.sessionVersion)}`;
    const r = await m.app.request('/api/auth/logout-all', { method: 'POST', headers: { cookie: old, 'content-type': 'application/json' } });
    expect(r.status).toBe(200);
    m.owner.invalidateOwnerCache();
    expect((await m.app.request('/api/auth/me', { headers: { cookie: old } })).status).toBe(401);
    const fresh = await m.owner.ensureOwner();
    cookie = `aegis_session=${await m.session.createSession(fresh.id, 3600, fresh.sessionVersion)}`;
  });

  it('api: bad ids are 404, mass assignment is rejected, reserved settings are protected', async () => {
    expect((await api('/projects/not-a-uuid', { method: 'PATCH', body: '{}' })).status).toBe(404);
    const p = await (await api('/projects', { method: 'POST', body: JSON.stringify({ name: 'P' }) })).json();
    const bad = await api(`/projects/${p.id}`, { method: 'PATCH', body: JSON.stringify({ permissionMode: 'god' }) });
    expect(bad.status).toBe(400);
    const ok = await api(`/projects/${p.id}`, { method: 'PATCH', body: JSON.stringify({ id: '00000000-0000-0000-0000-000000000000', name: 'P2' }) });
    expect((await ok.json()).id).toBe(p.id);
    expect((await api('/settings', { method: 'PUT', body: JSON.stringify({ 'todos:x': [] }) })).status).toBe(400);
  });

  it('files: complete rejects keys outside files/ and objects that were never uploaded', async () => {
    expect((await api('/files/complete', { method: 'POST', body: JSON.stringify({ key: 'backups/x.json', filename: 'x' }) })).status).toBe(400);
    expect((await api('/files/complete', { method: 'POST', body: JSON.stringify({ key: 'files/nope/x.txt', filename: 'x.txt' }) })).status).toBe(422);
    objects.set('files/k1/a.txt', { body: new TextEncoder().encode('hello'), type: 'text/plain' });
    const r = await api('/files/complete', { method: 'POST', body: JSON.stringify({ key: 'files/k1/a.txt', filename: 'a.txt', size: 999999 }) });
    expect(r.status).toBe(201);
    expect((await r.json()).size).toBe(5); // size from storage, not from the client
  });

  it('folders: rename/delete stay inside the project (regression: cross-project LIKE)', async () => {
    const pA = await (await api('/projects', { method: 'POST', body: JSON.stringify({ name: 'A' }) })).json();
    const pB = await (await api('/projects', { method: 'POST', body: JSON.stringify({ name: 'B' }) })).json();
    const fa = await (await api('/folders', { method: 'POST', body: JSON.stringify({ name: 'docs', projectId: pA.id }) })).json();
    await api('/folders', { method: 'POST', body: JSON.stringify({ name: 'sub', parentId: fa.id }) });
    const fb = await (await api('/folders', { method: 'POST', body: JSON.stringify({ name: 'docs', projectId: pB.id }) })).json();
    await api(`/folders/${fa.id}`, { method: 'PATCH', body: JSON.stringify({ name: 'notes' }) });
    const listA = await (await api(`/folders?projectId=${pA.id}`)).json();
    expect(listA.map((f: any) => f.path).sort()).toEqual(['notes', 'notes/sub']);
    await api(`/folders/${listA.find((f: any) => f.path === 'notes').id}`, { method: 'DELETE' });
    const listB = await (await api(`/folders?projectId=${pB.id}`)).json();
    expect(listB.map((f: any) => f.id)).toEqual([fb.id]);
  });

  it('memory + KB: vector and full-text search return results (regression: db.execute rows bug made them empty)', async () => {
    const { saveMemory, recallMemories } = await import('./tools/memory.js');
    await saveMemory('the cat sleeps on the sofa', 'global', {});
    await saveMemory('the dog barks', 'global', {});
    const hits = await recallMemories({ query: 'cat', scope: 'global', topK: 1 });
    expect(hits[0]?.content).toContain('cat');

    const kb = await (await api('/kb', { method: 'POST', body: JSON.stringify({ name: 'K' }) })).json();
    const ing = await (await api(`/kb/${kb.id}/ingest`, { method: 'POST', body: JSON.stringify({ sourceName: 'doc', text: 'A cat is a small animal.\n\n向量資料庫支援混合檢索。' }) })).json();
    expect(ing.ingested).toBeGreaterThan(0);
    const { hybridSearch } = await import('./tools/kb.js');
    expect((await hybridSearch({ kbId: kb.id, query: 'cat', topK: 3 })).length).toBeGreaterThan(0);
    expect((await hybridSearch({ kbId: kb.id, query: '資料庫', topK: 3 })).length).toBeGreaterThan(0);
  });

  it('usage: spend caps are computed and enforced', async () => {
    const { recordUsage, isOverCap, setSpendCap, assertWithinBudget, clearSpendCap } = await import('./usage/usage.js');
    await recordUsage({ model: 'x', kind: 'chat', promptTokens: 0, completionTokens: 0, costUsd: 2.5 });
    await setSpendCap('daily', '2', 80);
    const s = await isOverCap();
    expect(s.spent.daily).toBeCloseTo(2.5);
    expect(s.over).toBe(true);
    await expect(assertWithinBudget()).rejects.toThrow(/Spend cap/);
    await clearSpendCap('daily');
    await expect(assertWithinBudget()).resolves.toBeUndefined();
  });

  it('tasks: atomic claims respect dependencies and concurrency groups', async () => {
    const { createAgent, dispatchTask, claimTasks, completeTask } = await import('./console/console.js');
    const agent = await createAgent({ name: 'worker', instructions: '' });
    const t1 = await dispatchTask({ agentId: agent.id, description: 'a', concurrencyGroup: 'g', priority: 1 });
    const t2 = await dispatchTask({ agentId: agent.id, description: 'b', concurrencyGroup: 'g' });
    const t3 = await dispatchTask({ agentId: agent.id, description: 'c', dependsOn: [t1] });
    const first = await claimTasks(10);
    expect(first.map((t: any) => t.id)).toEqual([t1]); // t2 same group, t3 waits for t1
    expect(await claimTasks(10)).toEqual([]);
    await completeTask(t1, first[0].leaseToken, { ok: 1 });
    const second = (await claimTasks(10)).map((t: any) => t.id).sort();
    expect(second).toEqual([t2, t3].sort());
  });

  it('scheduler: a once schedule runs exactly once, then is disabled', async () => {
    const { tickSchedules } = await import('./scheduler/scheduler.js');
    const r = await api('/schedules', { method: 'POST', body: JSON.stringify({ name: 'soon', kind: 'once', atTime: new Date(Date.now() + 1500).toISOString() }) });
    expect(r.status).toBe(201);
    const pastAt = await api('/schedules', { method: 'POST', body: JSON.stringify({ name: 'past', kind: 'once', atTime: '2020-01-01T00:00:00Z' }) });
    expect(pastAt.status).toBe(400);
    const bad = await api('/schedules', { method: 'POST', body: JSON.stringify({ name: 'bad', kind: 'cron', cronExpr: '99 * * * *' }) });
    expect(bad.status).toBe(400);
    await new Promise((res) => setTimeout(res, 1600));
    let runs = 0;
    await tickSchedules(async () => { runs++; });
    await tickSchedules(async () => { runs++; });
    expect(runs).toBe(1);
    const [s] = await (await api('/schedules')).json();
    expect(s.enabled).toBe(false);
  });

  it('chat engine: multi-tool turn persists one assistant per step and a connected branch', async () => {
    await api('/providers/chat', {
      method: 'PUT',
      body: JSON.stringify({ list: [{ id: 'relay', provider: 'custom', name: 'relay', model: 'relay-model', baseUrl: 'https://llm.test/v1', enabled: true }] }),
    });
    const enc = new TextEncoder();
    const sse = (events: unknown[]) =>
      new Response(new ReadableStream({ start(c) { for (const e of events) c.enqueue(enc.encode(`data: ${JSON.stringify(e)}\n\n`)); c.enqueue(enc.encode('data: [DONE]\n\n')); c.close(); } }), { headers: { 'content-type': 'text/event-stream' } });
    let call = 0;
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: any, init: any) => {
      if (!String(url).startsWith('https://llm.test')) return realFetch(url, init);
      call++;
      const body = JSON.parse(init.body);
      if (call === 1) {
        return sse([
          { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'todo', arguments: '{"items":[{"content":"one"}]}' } }, { index: 1, id: 'c2', function: { name: 'todo', arguments: '{}' } }] } }] },
          { usage: { prompt_tokens: 10, completion_tokens: 5 } },
        ]);
      }
      // second call must contain exactly one assistant message with both tool calls, then two tool results
      const roles = body.messages.map((x: any) => x.role);
      expect(roles.filter((r: string) => r === 'assistant')).toHaveLength(1);
      expect(roles.slice(-3)).toEqual(['assistant', 'tool', 'tool']);
      return sse([{ choices: [{ delta: { content: 'all done' } }] }, { usage: { prompt_tokens: 1000, completion_tokens: 500 } }]);
    }) as any;
    try {
      // owner-set price (USD per 1M tokens) drives the per-reply cost
      await api('/settings', { method: 'PUT', body: JSON.stringify({ model_prices: { 'relay-model': { in: 2, out: 10 } } }) });
      const prices = await (await api('/usage/prices')).json();
      expect(prices).toEqual([{ model: 'relay-model', in: 2, out: 10, source: 'owner' }]);
      const conv = await (await api('/conversations', { method: 'POST', body: '{}' })).json();
      const { runTurn } = await import('./chat/engine.js');
      const events: any[] = [];
      for await (const ev of runTurn({ conversationId: conv.id, content: 'plan it', mode: 'smart' })) events.push(ev);
      expect(events.find((e) => e.type === 'error')).toBeUndefined();
      const done = events.find((e) => e.type === 'done');
      const branch = await (await api(`/conversations/${conv.id}/messages?leaf=${done.leafId}`)).json();
      expect(branch.map((x: any) => x.role)).toEqual(['user', 'assistant', 'tool', 'tool', 'assistant']);
      expect(branch[4].content).toBe('all done');
      expect(branch[2].toolName).toBe('todo');
      // each assistant message keeps the tokens and cost of its own model call
      expect(branch[1].usage).toEqual({ promptTokens: 10, completionTokens: 5, costUsd: 10 * 2e-6 + 5 * 10e-6 });
      expect(branch[4].usage.promptTokens).toBe(1000);
      expect(branch[4].usage.costUsd).toBeCloseTo(1000 * 2e-6 + 500 * 10e-6, 10);
      expect(events.filter((e) => e.type === 'assistant_message').map((e) => e.usage?.completionTokens)).toEqual([5, 500]);
      // no price → tokens only, cost null
      await api('/settings', { method: 'PUT', body: JSON.stringify({ model_prices: null }) });
      call = 0;
      const conv2 = await (await api('/conversations', { method: 'POST', body: '{}' })).json();
      const ev2: any[] = [];
      for await (const ev of runTurn({ conversationId: conv2.id, content: 'again', mode: 'smart' })) ev2.push(ev);
      const b2 = await (await api(`/conversations/${conv2.id}/messages?leaf=${ev2.find((e) => e.type === 'done').leafId}`)).json();
      expect(b2[1].usage).toEqual({ promptTokens: 10, completionTokens: 5, costUsd: null });
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('backup: round-trips data, and a failed restore leaves the database untouched', async () => {
    const { createBackup, restoreBackup } = await import('./backup/backup.js');
    await api('/secrets', { method: 'POST', body: JSON.stringify({ name: 'svc', value: 'v', allowedDomains: 'api.example.com' }) });
    const { id, key } = await createBackup();
    await api('/projects', { method: 'POST', body: JSON.stringify({ name: 'after-backup' }) });
    const r = await api(`/backups/${id}/restore`, { method: 'POST', body: JSON.stringify({ confirm: true }) });
    expect(r.status).toBe(200);
    const names = (await (await api('/projects')).json()).map((p: any) => p.name);
    expect(names).not.toContain('after-backup');
    expect(names).toContain('A');
    const secrets = await (await api('/secrets')).json();
    expect(secrets.find((s: any) => s.name === 'svc').allowedDomains).toEqual(['api.example.com']);

    // corrupt the object: restore must fail without deleting anything
    const before = (await (await api('/projects')).json()).length;
    const payload = JSON.parse(new TextDecoder().decode(objects.get(key)!.body));
    payload.tables.projects.push({ id: 'not-a-uuid', name: 'x' });
    objects.set(key, { body: new TextEncoder().encode(JSON.stringify(payload)), type: 'application/json' });
    const bad = await api(`/backups/${id}/restore`, { method: 'POST', body: JSON.stringify({ confirm: true }) });
    expect(bad.status).toBe(422);
    expect((await (await api('/projects')).json()).length).toBe(before);
  });
});

run('integration: CSRF', () => {
  it('blocks a cross-site form POST with a session cookie', async () => {
    const { createApp } = await import('./app.js');
    const app = createApp();
    const r = await app.request('/api/projects', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://evil.example', cookie: 'aegis_session=x' }, body: 'name=x' });
    expect(r.status).toBe(403);
  });
});
