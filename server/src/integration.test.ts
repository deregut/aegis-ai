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

// Runs first: a brand-new deployment whose database is completely EMPTY,
// reached through the real serverless entrypoints (Vercel / Netlify).
run('serverless entry: automatic migration on an empty database', () => {
  // Non-literal specifiers keep the entry files (outside src/) out of `tsc`'s rootDir.
  const entry = async (path: string) => (await import(/* @vite-ignore */ path)).default as (req: Request, ctx?: unknown) => Promise<Response>;
  const login = (password: string) =>
    new Request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-real-ip': '198.51.100.7' },
      body: JSON.stringify({ password }),
    });

  it('first request creates the whole schema, then owner bootstrap + login work', async () => {
    const { pool } = await import('./db/client.js');
    await pool.query('DROP SCHEMA IF EXISTS public CASCADE');
    await pool.query('CREATE SCHEMA public');
    const before = await pool.query("SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public'");
    expect(before.rows[0].n).toBe(0);

    const vercel = await entry('../api/index.js');
    const res = await vercel(login(process.env.OWNER_PASSWORD!));
    expect(res.status).toBe(200);
    expect(res.headers.get('set-cookie') ?? '').toContain('aegis_session=');

    const { MIGRATIONS } = await import('./db/migrations.generated.js');
    const { sha256Hex } = await import('./db/migrate-core.js');
    const recorded = await pool.query('SELECT name, checksum FROM __drizzle_migrations ORDER BY name');
    expect(recorded.rows).toEqual(await Promise.all(MIGRATIONS.map(async (m) => ({ name: m.name, checksum: await sha256Hex(m.sql) }))));
    const tables = await pool.query("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'");
    const names = tables.rows.map((r: any) => r.table_name);
    for (const t of ['owners', 'settings', 'secrets', '__drizzle_migrations']) expect(names).toContain(t);
    const owners = await pool.query('SELECT count(*)::int AS n FROM owners');
    expect(owners.rows[0].n).toBe(1);

    // Later requests on the same instance do not migrate again.
    const stamp = await pool.query('SELECT applied_at FROM __drizzle_migrations');
    expect((await vercel(login('wrong-password-123'))).status).toBe(401);
    const netlify = await entry('../netlify/functions/api.js');
    expect((await netlify(new Request('http://localhost/api/health'), {})).status).toBe(200);
    expect((await pool.query('SELECT applied_at FROM __drizzle_migrations')).rows).toEqual(stamp.rows);
  });

  it('concurrent instances on an empty database apply the schema exactly once', async () => {
    const { pool, sql, runInTransaction } = await import('./db/client.js');
    await pool.query('DROP SCHEMA IF EXISTS public CASCADE');
    await pool.query('CREATE SCHEMA public');
    const { applyMigrations, applyMigrationFile, sha256Hex } = await import('./db/migrate-core.js');
    const { MIGRATIONS } = await import('./db/migrations.generated.js');
    const client = { sql: (text: string, params: unknown[] = []) => sql(text, params), runInTransaction };
    const results = await Promise.all(Array.from({ length: 4 }, () => applyMigrations(client, MIGRATIONS)));
    expect(results.flat()).toEqual(MIGRATIONS.map((m) => m.name));
    // An instance that read stale state skips (post-lock re-check) instead of re-applying.
    expect(await applyMigrationFile(client, MIGRATIONS[0], await sha256Hex(MIGRATIONS[0].sql))).toBe(false);
    expect(await applyMigrations(client, MIGRATIONS)).toEqual([]);
  });
});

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
      drizzle: await import('drizzle-orm'),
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
      // tool_result events name their parent, so a client can keep the branch connected while streaming
      const results = events.filter((e) => e.type === 'tool_result');
      expect(results.map((e) => e.parentId)).toEqual([branch[1].id, branch[2].id]);
      expect(results.map((e) => e.messageId)).toEqual([branch[2].id, branch[3].id]);
      expect(events.filter((e) => e.type === 'assistant_start').map((e) => e.parentId)).toEqual([branch[0].id, branch[3].id]);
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

  it('chat turns: running state is in the database, so another instance sees it and can stop it', async () => {
    const { TurnTracker } = await import('./chat/turns.js');
    const conv = await (await api('/conversations', { method: 'POST', body: '{}' })).json();
    // Two trackers = two server instances sharing one database; the API's own tracker is a third.
    const a = new TurnTracker();
    const b = new TurnTracker();
    const abortA = new AbortController();
    const turnA = await a.start(conv.id, abortA);
    expect(await b.isRunning(conv.id)).toBe(true);
    expect(await (await api(`/chat/${conv.id}/running`)).json()).toEqual({ running: true });
    // Stop on another instance: recorded in the DB, the owning turn aborts on its next heartbeat.
    expect(await (await api(`/chat/${conv.id}/stop`, { method: 'POST', body: '{}' })).json()).toEqual({ ok: true, stopped: true });
    expect(abortA.signal.aborted).toBe(false);
    await turnA.beat();
    expect(abortA.signal.aborted).toBe(true);
    await turnA.end();
    expect(await b.isRunning(conv.id)).toBe(false);
    expect(await (await api(`/chat/${conv.id}/running`)).json()).toEqual({ running: false });
    expect(await (await api(`/chat/${conv.id}/stop`, { method: 'POST', body: '{}' })).json()).toEqual({ ok: true, stopped: false });
    // a new turn starts with the stop flag cleared
    const abortA2 = new AbortController();
    const turnA2 = await a.start(conv.id, abortA2);
    await turnA2.beat();
    expect(abortA2.signal.aborted).toBe(false);
    await turnA2.end();
    // conversation updates from the turn bookkeeping never move it in the list
    const [row] = await m.db.select().from(m.schema.conversations).where(m.drizzle.eq(m.schema.conversations.id, conv.id));
    expect(row.updatedAt.toISOString()).toBe(new Date(conv.updatedAt).toISOString());
  });

  it('chat turns: a missed heartbeat expires the turn; a newer turn is not cleared by an older one', async () => {
    const { TurnTracker } = await import('./chat/turns.js');
    const { pool } = await import('./db/client.js');
    const conv = await (await api('/conversations', { method: 'POST', body: '{}' })).json();
    const a = new TurnTracker();
    const b = new TurnTracker();
    const turnA = await a.start(conv.id, new AbortController());
    await pool.query(`UPDATE conversations SET turn_heartbeat_at = now() - interval '31 seconds' WHERE id = $1`, [conv.id]);
    expect(await b.isRunning(conv.id)).toBe(false); // the instance running it is gone
    expect(await a.isRunning(conv.id)).toBe(true); // local fast path on the owning instance
    expect(await (await api(`/chat/${conv.id}/stop`, { method: 'POST', body: '{}' })).json()).toEqual({ ok: true, stopped: false });
    await turnA.beat(); // still alive after all: the heartbeat brings it back
    expect(await b.isRunning(conv.id)).toBe(true);
    // another instance starts a newer turn in the same conversation; the old one ending must not clear it
    const turnB = await b.start(conv.id, new AbortController());
    await turnA.end();
    expect(await new TurnTracker().isRunning(conv.id)).toBe(true);
    await turnB.end();
    expect(await new TurnTracker().isRunning(conv.id)).toBe(false);
  });

  it('chat turns: POST /chat streams while the turn is recorded as running, and clears it at the end', async () => {
    const { TurnTracker } = await import('./chat/turns.js');
    const { pool } = await import('./db/client.js');
    await api('/providers/chat', {
      method: 'PUT',
      body: JSON.stringify({ list: [{ id: 'relay', provider: 'custom', name: 'relay', model: 'relay-model', baseUrl: 'https://llm.test/v1', enabled: true }] }),
    });
    const enc = new TextEncoder();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: any, init: any) => {
      if (!String(url).startsWith('https://llm.test')) return realFetch(url, init);
      return new Response(
        new ReadableStream({
          async start(c) {
            c.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: 'part one ' } }] })}\n\n`));
            await gate;
            c.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: 'part two' } }] })}\n\n`));
            c.enqueue(enc.encode('data: [DONE]\n\n'));
            c.close();
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      );
    }) as any;
    try {
      const conv = await (await api('/conversations', { method: 'POST', body: '{}' })).json();
      const res = await api(`/chat/${conv.id}`, { method: 'POST', body: JSON.stringify({ content: 'hi', mode: 'smart' }) });
      expect(res.status).toBe(200);
      const reader = res.body!.getReader();
      const dec = new TextDecoder();
      let text = '';
      while (!text.includes('part one')) {
        const { value, done } = await reader.read();
        if (done) break;
        text += dec.decode(value);
      }
      const live = (await pool.query('SELECT turn_id, turn_heartbeat_at FROM conversations WHERE id = $1', [conv.id])).rows[0];
      expect(live.turn_id).toBeTruthy();
      expect(live.turn_heartbeat_at).toBeTruthy();
      expect(await new TurnTracker().isRunning(conv.id)).toBe(true); // what another instance sees
      release();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        text += dec.decode(value);
      }
      expect(text).toContain('"type":"done"');
      const after = (await pool.query('SELECT turn_id, turn_heartbeat_at, turn_stop_requested FROM conversations WHERE id = $1', [conv.id])).rows[0];
      expect(after).toEqual({ turn_id: null, turn_heartbeat_at: null, turn_stop_requested: false });
      expect(await (await api(`/chat/${conv.id}/running`)).json()).toEqual({ running: false });
    } finally {
      release();
      globalThis.fetch = realFetch;
    }
  });

  it('conversations: per-chat system prompt reaches the model after project instructions; pinned chats list first', async () => {
    const proj = await (await api('/projects', { method: 'POST', body: JSON.stringify({ name: 'SP', instructions: 'PROJECT-INSTRUCTIONS' }) })).json();
    const older = await (await api('/conversations', { method: 'POST', body: JSON.stringify({ projectId: proj.id, title: 'older' }) })).json();
    await new Promise((r) => setTimeout(r, 20));
    const newer = await (await api('/conversations', { method: 'POST', body: JSON.stringify({ projectId: proj.id, title: 'newer' }) })).json();
    let list = await (await api(`/conversations?projectId=${proj.id}`)).json();
    expect(list.map((c: any) => c.title)).toEqual(['newer', 'older']);
    const pinned = await (await api(`/conversations/${older.id}`, { method: 'PATCH', body: JSON.stringify({ pinned: true, systemPrompt: 'CHAT-PROMPT: answer in French' }) })).json();
    expect(pinned.pinned).toBe(true);
    expect(pinned.systemPrompt).toBe('CHAT-PROMPT: answer in French');
    expect(new Date(pinned.updatedAt).getTime()).toBe(new Date(older.updatedAt).getTime()); // pinning doesn't reorder by time
    list = await (await api(`/conversations?projectId=${proj.id}`)).json();
    expect(list.map((c: any) => c.title)).toEqual(['older', 'newer']);
    expect((await api(`/conversations/${older.id}`, { method: 'PATCH', body: JSON.stringify({ systemPrompt: 'x'.repeat(20_001) }) })).status).toBe(400);
    void newer;

    const realFetch = globalThis.fetch;
    let system = '';
    globalThis.fetch = (async (url: any, init: any) => {
      if (!String(url).startsWith('https://llm.test')) return realFetch(url, init);
      const body = JSON.parse(init.body);
      system = body.messages.find((x: any) => x.role === 'system')?.content ?? '';
      const enc = new TextEncoder();
      return new Response(new ReadableStream({ start(c) { c.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: 'ok' } }] })}\n\ndata: [DONE]\n\n`)); c.close(); } }), { headers: { 'content-type': 'text/event-stream' } });
    }) as any;
    try {
      const { runTurn } = await import('./chat/engine.js');
      for await (const ev of runTurn({ conversationId: older.id, content: 'hi', mode: 'smart' })) void ev;
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(system).toContain('PROJECT-INSTRUCTIONS');
    expect(system).toContain('CHAT-PROMPT: answer in French');
    expect(system.indexOf('PROJECT-INSTRUCTIONS')).toBeLessThan(system.indexOf('CHAT-PROMPT'));
  });

  it('conversations: import the Markdown export and JSON as new linear chats', async () => {
    const md = ['# Imported MD', '', '## user', '', 'first question', '', '## assistant', '', 'first answer', '', '## user', '', 'second'].join('\n');
    const r = await api('/conversations/import', { method: 'POST', body: JSON.stringify({ content: md, filename: 'chat.md' }) });
    expect(r.status).toBe(201);
    const out = await r.json();
    expect(out.imported).toBe(1);
    const conv = out.conversations[0];
    expect(conv.title).toBe('Imported MD');
    const msgs = await (await api(`/conversations/${conv.id}/messages`)).json();
    expect(msgs.map((m: any) => [m.role, m.content])).toEqual([['user', 'first question'], ['assistant', 'first answer'], ['user', 'second']]);
    // linear: each message's parent is the one before; the newest leaf's branch is the whole chat
    expect(msgs[0].parentId).toBeNull();
    expect(msgs[1].parentId).toBe(msgs[0].id);
    const branch = await (await api(`/conversations/${conv.id}/messages?leaf=${msgs[2].id}`)).json();
    expect(branch).toHaveLength(3);

    // round trip: the app's own export imports back
    const exported = await (await api(`/conversations/${conv.id}/export`)).text();
    const again = await (await api('/conversations/import', { method: 'POST', body: JSON.stringify({ content: exported, filename: 'x.md' }) })).json();
    expect((await (await api(`/conversations/${again.conversations[0].id}/messages`)).json()).map((m: any) => m.content)).toEqual(['first question', 'first answer', 'second']);

    const json = JSON.stringify([{ title: 'J1', systemPrompt: 'be terse', messages: [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }] }, { title: 'J2', messages: [{ role: 'user', content: 'c' }] }]);
    const j = await (await api('/conversations/import', { method: 'POST', body: JSON.stringify({ content: json, filename: 'all.json' }) })).json();
    expect(j.conversations.map((c: any) => [c.title, c.systemPrompt])).toEqual([['J1', 'be terse'], ['J2', '']]);
    expect((await api('/conversations/import', { method: 'POST', body: JSON.stringify({ content: '{"foo":1}' }) })).status).toBe(422);
  });

  it('prompt library: create, list, edit, delete', async () => {
    const a = await (await api('/prompts', { method: 'POST', body: JSON.stringify({ title: 'Summarize', content: 'Summarize this:' }) })).json();
    await api('/prompts', { method: 'POST', body: JSON.stringify({ title: 'Ask', content: 'Ask me questions first.' }) });
    expect((await api('/prompts', { method: 'POST', body: JSON.stringify({ title: ' ', content: 'x' }) })).status).toBe(400);
    expect((await (await api('/prompts')).json()).map((p: any) => p.title)).toEqual(['Ask', 'Summarize']);
    const ed = await (await api(`/prompts/${a.id}`, { method: 'PATCH', body: JSON.stringify({ content: 'Summarize in 3 bullets:' }) })).json();
    expect(ed.content).toBe('Summarize in 3 bullets:');
    expect(ed.title).toBe('Summarize');
    expect((await api(`/prompts/${a.id}`, { method: 'DELETE' })).status).toBe(200);
    expect((await api(`/prompts/${a.id}`, { method: 'DELETE' })).status).toBe(404);
    expect((await (await api('/prompts')).json()).map((p: any) => p.title)).toEqual(['Ask']);
  });

  it('PDF and Word files: knowledge-base ingest, file_read and chat attachments use their text', async () => {
    const { makePdf, makeDocx } = await import('./files/test-fixtures.js');
    objects.set('files/x1/report.pdf', { body: makePdf(['Quarterly zebra report', 'Page two text']), type: 'application/pdf' });
    objects.set('files/x2/memo.docx', { body: makeDocx('<w:p><w:r><w:t>Memo about giraffes</w:t></w:r></w:p>'), type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
    const pdf = await (await api('/files/complete', { method: 'POST', body: JSON.stringify({ key: 'files/x1/report.pdf', filename: 'report.pdf', mime: 'application/pdf' }) })).json();
    const docx = await (await api('/files/complete', { method: 'POST', body: JSON.stringify({ key: 'files/x2/memo.docx', filename: 'memo.docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }) })).json();

    const kb = await (await api('/kb', { method: 'POST', body: JSON.stringify({ name: 'Docs' }) })).json();
    for (const f of [pdf, docx]) {
      const r = await api(`/kb/${kb.id}/ingest`, { method: 'POST', body: JSON.stringify({ fileId: f.id }) });
      expect(r.status).toBe(201);
      expect((await r.json()).ingested).toBeGreaterThan(0);
    }
    const { hybridSearch } = await import('./tools/kb.js');
    expect((await hybridSearch({ kbId: kb.id, query: 'zebra', topK: 3 }))[0]?.content).toContain('zebra');
    expect((await hybridSearch({ kbId: kb.id, query: 'giraffes', topK: 3 }))[0]?.sourceName).toBe('memo.docx');

    const { executeTool } = await import('./tools/registry.js');
    const read = await executeTool('file_read', { path: 'report.pdf' }, { projectId: null }, 'smart');
    expect(read.ok).toBe(true);
    expect(read.content).toContain('Quarterly zebra report');
    expect(read.content).toContain('Page two text');
    const readDoc = await executeTool('file_read', { path: 'memo.docx' }, { projectId: null }, 'smart');
    expect(readDoc.content).toContain('Memo about giraffes');

    const realFetch = globalThis.fetch;
    let userText = '';
    globalThis.fetch = (async (url: any, init: any) => {
      if (!String(url).startsWith('https://llm.test')) return realFetch(url, init);
      const body = JSON.parse(init.body);
      const u = [...body.messages].reverse().find((x: any) => x.role === 'user');
      userText = typeof u.content === 'string' ? u.content : u.content.map((p: any) => p.text ?? '').join('\n');
      const enc = new TextEncoder();
      return new Response(new ReadableStream({ start(c) { c.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: 'ok' } }] })}\n\ndata: [DONE]\n\n`)); c.close(); } }), { headers: { 'content-type': 'text/event-stream' } });
    }) as any;
    try {
      const conv = await (await api('/conversations', { method: 'POST', body: '{}' })).json();
      const { runTurn } = await import('./chat/engine.js');
      for await (const ev of runTurn({ conversationId: conv.id, content: 'what is in these?', attachments: [pdf.id, docx.id], mode: 'smart' })) void ev;
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(userText).toContain('Quarterly zebra report');
    expect(userText).toContain('Memo about giraffes');
    expect(userText).toContain('text extracted from PDF');
  });

  it('MCP OAuth 2.1: discovery, dynamic registration, PKCE callback, vault tokens, refresh; static tokens still work', async () => {
    await api('/settings', { method: 'PUT', body: JSON.stringify({ mcp_allow_private_hosts: true }) });
    const MCP = 'https://mcp.oauth.test/mcp';
    const AS = 'https://auth.oauth.test';
    let issued = 0;
    let rejectToken = '';
    let lastVerifierOk = false;
    let challenge = '';
    const registrations: any[] = [];
    const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
    const rpc = (req: any, auth: string | null, expected: string) => {
      if (auth !== expected) return json(401, { error: 'unauthorized' }, { 'www-authenticate': `Bearer resource_metadata="https://mcp.oauth.test/.well-known/oauth-protected-resource/mcp"` });
      if (!req.id) return new Response(null, { status: 202 });
      if (req.method === 'initialize') return json(200, { jsonrpc: '2.0', id: req.id, result: { protocolVersion: '2025-06-18', capabilities: {} } });
      if (req.method === 'tools/list') return json(200, { jsonrpc: '2.0', id: req.id, result: { tools: [{ name: 'echo', description: 'Echo', inputSchema: { type: 'object' } }] } });
      return json(200, { jsonrpc: '2.0', id: req.id, error: { message: 'unknown' } });
    };
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: any, init: any = {}) => {
      const u = String(url);
      const headers = new Headers(init.headers ?? {});
      if (u === MCP) {
        const tok = headers.get('authorization');
        const current = `Bearer at${issued}`;
        return rpc(JSON.parse(init.body), tok === `Bearer ${rejectToken}` ? 'rejected' : tok, current);
      }
      if (u === 'https://mcp.static.test/mcp') return rpc(JSON.parse(init.body), headers.get('authorization'), 'Bearer static-secret');
      if (u === 'https://mcp.oauth.test/.well-known/oauth-protected-resource/mcp') return json(200, { resource: MCP, authorization_servers: [AS], scopes_supported: ['tools'] });
      if (u === `${AS}/.well-known/oauth-authorization-server`)
        return json(200, { issuer: AS, authorization_endpoint: `${AS}/authorize`, token_endpoint: `${AS}/token`, registration_endpoint: `${AS}/register`, code_challenge_methods_supported: ['S256'] });
      if (u === `${AS}/register`) {
        registrations.push(JSON.parse(init.body));
        return json(201, { client_id: 'aegis-client' });
      }
      if (u === `${AS}/token`) {
        const f = new URLSearchParams(init.body);
        if (f.get('client_id') !== 'aegis-client' || f.get('resource') !== MCP) return json(400, { error: 'invalid_client' });
        if (f.get('grant_type') === 'authorization_code') {
          const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(f.get('code_verifier') ?? '')));
          const { b64urlEncode } = await import('./lib/base64.js');
          lastVerifierOk = b64urlEncode(digest) === challenge && f.get('code') === 'the-code';
          if (!lastVerifierOk) return json(400, { error: 'invalid_grant' });
          issued = 1;
          return json(200, { access_token: 'at1', refresh_token: 'rt1', expires_in: 3600, token_type: 'Bearer' });
        }
        if (f.get('grant_type') === 'refresh_token' && f.get('refresh_token') === 'rt1') {
          issued = 2;
          return json(200, { access_token: 'at2', expires_in: 3600 });
        }
        return json(400, { error: 'invalid_grant' });
      }
      return realFetch(url, init);
    }) as any;
    try {
      const srv = await (await api('/mcp', { method: 'POST', body: JSON.stringify({ name: 'OAuthy', url: MCP, authType: 'oauth' }) })).json();
      expect(srv.authType).toBe('oauth');
      expect(srv.oauthConnected).toBe(false);
      // not connected yet: a clear error, no unauthenticated call
      const before = await api(`/mcp/servers/${srv.id}/tools`);
      expect(before.status).toBe(502);
      expect((await before.json()).error).toMatch(/not connected/);

      // returnTo must be the requesting page's origin
      const wrong = await api(`/mcp/servers/${srv.id}/oauth/start`, { method: 'POST', headers: { origin: 'https://app.test' }, body: JSON.stringify({ returnTo: 'https://evil.test' }) });
      expect(wrong.status).toBe(400);

      const start = await api(`/mcp/servers/${srv.id}/oauth/start`, {
        method: 'POST',
        headers: { origin: 'https://app.test' },
        body: JSON.stringify({ redirectUri: 'https://app.test/api/mcp/oauth/callback', returnTo: 'https://app.test' }),
      });
      expect(start.status).toBe(200);
      const { authorizationUrl, registered } = await start.json();
      expect(registered).toBe(true);
      expect(registrations[0].redirect_uris).toEqual(['https://app.test/api/mcp/oauth/callback']);
      const au = new URL(authorizationUrl);
      expect(au.origin + au.pathname).toBe(`${AS}/authorize`);
      expect(au.searchParams.get('code_challenge_method')).toBe('S256');
      expect(au.searchParams.get('resource')).toBe(MCP);
      expect(au.searchParams.get('scope')).toBe('tools');
      challenge = au.searchParams.get('code_challenge')!;
      const state = au.searchParams.get('state')!;

      // the browser comes back without a session cookie (SameSite=Strict)
      const cb = await m.app.request(`/api/mcp/oauth/callback?code=the-code&state=${encodeURIComponent(state)}`);
      expect(cb.status).toBe(302);
      expect(cb.headers.get('location')).toBe(`https://app.test/mcp?oauth=connected&server=${srv.id}`);
      expect(lastVerifierOk).toBe(true);
      // state is single use
      expect((await m.app.request(`/api/mcp/oauth/callback?code=the-code&state=${encodeURIComponent(state)}`)).status).toBe(400);

      const view = (await (await api('/mcp')).json()).find((x: any) => x.id === srv.id);
      expect(view.oauthConnected).toBe(true);
      const sec = (await (await api('/secrets')).json()).find((x: any) => x.id === view.oauthSecretId);
      expect(sec.kind).toBe('mcp-oauth');
      expect(sec.allowedDomains).toEqual(['mcp.oauth.test']);
      expect(JSON.stringify(sec)).not.toContain('at1');
      const { pool } = await import('./db/client.js');
      const raw = await pool.query('SELECT ciphertext FROM secrets WHERE id = $1', [view.oauthSecretId]);
      expect(raw.rows[0].ciphertext).not.toContain('rt1'); // encrypted at rest

      const tools = await (await api(`/mcp/servers/${srv.id}/tools`)).json();
      expect(tools.map((t: any) => t.name)).toEqual(['echo']);

      // the server starts rejecting at1: the client refreshes with rt1 and retries
      rejectToken = 'at1';
      const { invalidateMcpToolCache } = await import('./mcp/client.js');
      invalidateMcpToolCache();
      const again = await api(`/mcp/servers/${srv.id}/tools`);
      expect(again.status).toBe(200);
      expect(issued).toBe(2);

      // an error from the authorization server comes back to the MCP page
      const start2 = await (await api(`/mcp/servers/${srv.id}/oauth/start`, { method: 'POST', headers: { origin: 'https://app.test' }, body: JSON.stringify({ redirectUri: 'https://app.test/api/mcp/oauth/callback', returnTo: 'https://app.test' }) })).json();
      expect(start2.registered).toBe(false); // the registered client is reused
      const st2 = new URL(start2.authorizationUrl).searchParams.get('state')!;
      const denied = await m.app.request(`/api/mcp/oauth/callback?error=access_denied&state=${encodeURIComponent(st2)}`);
      expect(denied.headers.get('location')).toMatch(/^https:\/\/app\.test\/mcp\?oauth=error&message=.*access_denied/);

      // disconnect removes the vault secret; deleting the server too
      const disc = await (await api(`/mcp/servers/${srv.id}/oauth`, { method: 'DELETE' })).json();
      expect(disc.oauthConnected).toBe(false);
      expect((await (await api('/secrets')).json()).some((x: any) => x.id === view.oauthSecretId)).toBe(false);

      // static header token mode keeps working
      const st = await (await api('/mcp', { method: 'POST', body: JSON.stringify({ name: 'Static', url: 'https://mcp.static.test/mcp', token: 'static-secret' }) })).json();
      expect(st.authType).toBe('token');
      expect(st.hasToken).toBe(true);
      expect((await (await api(`/mcp/servers/${st.id}/tools`)).json()).map((t: any) => t.name)).toEqual(['echo']);
      await api(`/mcp/${st.id}`, { method: 'DELETE' });
      await api(`/mcp/${srv.id}`, { method: 'DELETE' });
    } finally {
      globalThis.fetch = realFetch;
      await api('/settings', { method: 'PUT', body: JSON.stringify({ mcp_allow_private_hosts: null }) });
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
