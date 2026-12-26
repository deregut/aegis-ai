import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';
import { db } from '../db/client.js';
import * as schema from '../db/schema.js';
import { eq, and, asc, desc, sql, ne, isNull, isNotNull, like } from 'drizzle-orm';
import { runTurn, ChatStreamEvent } from '../chat/engine.js';
import { presignPut, presignGet, multipartStart, multipartPresignPart, multipartComplete, multipartAbort } from '../storage/storage.js';
import { createSecret, updateSecret, deleteSecret, listSecrets } from '../vault/vault.js';
import { createBackup, listBackups, restoreBackup } from '../backup/backup.js';
import { getUsageSummary, getSpendCaps, setSpendCap, isOverCap } from '../usage/usage.js';
import { listPendingApprovals, decideApproval } from '../permissions/approvals.js';
import { listAgents, createAgent, dispatchTask, claimTasks, completeTask, createGroupChat, addGroupMessage, listGroupMessages, roundRobinNext } from '../console/console.js';
import { listMcpServers, mcpListTools, mcpCallTool } from '../mcp/client.js';
import { startScheduler } from '../scheduler/scheduler.js';
import { computeNextRun, type CronRule } from '../scheduler/cron.js';
import { logger } from '../lib/logger.js';

export const apiRoutes = new Hono();

/** Parse JSON body; defaults to {} on empty/parse failure. */
async function jsonBody(c: { req: { json(): Promise<unknown> } }): Promise<Record<string, any>> {
  const raw = await c.req.json().catch(() => null);
  return (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
}

// ── conversations ────────────────────────────────────────────────────────────
apiRoutes.get('/conversations', async (c) => {
  const rows = await db.select().from(schema.conversations).orderBy(desc(schema.conversations.updatedAt));
  return c.json(rows);
});

apiRoutes.post('/conversations', async (c) => {
  const body = await jsonBody(c);
  const [row] = await db.insert(schema.conversations).values({ projectId: body.projectId ?? null, title: body.title ?? 'New chat' }).returning();
  return c.json(row, 201);
});

apiRoutes.get('/conversations/:id/messages', async (c) => {
  const id = c.req.param('id');
  const rows = await db.select().from(schema.messages).where(eq(schema.messages.conversationId, id)).orderBy(asc(schema.messages.orderNum));
  return c.json(rows);
});

// ── chat streaming (SSE) ─────────────────────────────────────────────────────
apiRoutes.post('/chat/:id', async (c) => {
  const id = c.req.param('id');
  const body = await jsonBody(c);
  const content = String(body.content ?? '');
  if (!content) { c.status(400); return c.json({ error: 'content required' }); }

  const generator = runTurn({
    conversationId: id,
    parentId: body.parentId ?? null,
    content,
    model: body.model ?? undefined,
    mode: body.mode ?? undefined,
    maxSteps: body.maxSteps ?? undefined,
    maxContextTokens: body.maxContextTokens ?? undefined,
  });

  return streamSSE(c, async (stream) => {
    for await (const ev of generator) {
      await stream.writeSSE({ data: JSON.stringify(ev) });
    }
    await stream.writeSSE({ data: JSON.stringify({ type: 'stream_end' }) });
  });
});

// regenerate: rerun the last assistant turn
apiRoutes.post('/conversations/:id/regenerate', async (c) => {
  const id = c.req.param('id');
  const messages_ = await db.select().from(schema.messages).where(eq(schema.messages.conversationId, id)).orderBy(desc(schema.messages.orderNum)).limit(1);
  if (!messages_.length) { c.status(404); return c.json({ error: 'no messages' }); }
  const last = messages_[0];
  if (last.role !== 'assistant') { c.status(400); return c.json({ error: 'last message is not assistant' }); }
  const parent = last.parentId ? await db.select().from(schema.messages).where(eq(schema.messages.id, last.parentId)) : [];
  if (!parent.length) { c.status(400); return c.json({ error: 'no parent to regenerate' }); }
  // delete the assistant + its tool children
  const downline = await db.select().from(schema.messages).where(and(eq(schema.messages.conversationId, id), isNotNull(schema.messages.parentId)));
  for (const m of downline) {
    if (m.parentId === last.id) await db.delete(schema.messages).where(eq(schema.messages.id, m.id));
  }
  await db.delete(schema.messages).where(eq(schema.messages.id, last.id));
  const generator = runTurn({ conversationId: id, parentId: parent[0].id, content: parent[0].content });
  return streamSSE(c, async (stream) => {
    for await (const ev of generator) await stream.writeSSE({ data: JSON.stringify(ev) });
    await stream.writeSSE({ data: JSON.stringify({ type: 'stream_end' }) });
  });
});

// ── projects ─────────────────────────────────────────────────────────────────
apiRoutes.get('/projects', async (c) => {
  return c.json(await db.select().from(schema.projects));
});

apiRoutes.post('/projects', async (c) => {
  const body = await jsonBody(c);
  const [row] = await db.insert(schema.projects).values({ name: String(body.name ?? 'Project'), instructions: String(body.instructions ?? ''), defaultModel: body.defaultModel ?? null, permissionMode: body.permissionMode ?? 'smart' }).returning();
  return c.json(row, 201);
});

apiRoutes.patch('/projects/:id', async (c) => {
  const id = c.req.param('id');
  const body = await jsonBody(c);
  const [row] = await db.update(schema.projects).set({ ...body, updatedAt: new Date() }).where(eq(schema.projects.id, id)).returning();
  return c.json(row);
});
apiRoutes.put('/projects/:id', async (c) => {
  const id = c.req.param('id');
  const body = await jsonBody(c);
  const [row] = await db.update(schema.projects).set({ ...body, updatedAt: new Date() }).where(eq(schema.projects.id, id)).returning();
  return c.json(row);
});

// ── settings (UI-configured, non-secret) ─────────────────────────────────────
apiRoutes.get('/settings', async (c) => {
  const rows = await db.select().from(schema.settings);
  return c.json(Object.fromEntries(rows.map((r) => [r.key, r.value])));
});

apiRoutes.put('/settings', async (c) => {
  const body = await jsonBody(c);
  for (const [k, v] of Object.entries(body)) {
    await db.insert(schema.settings).values({ key: k, value: v as object }).onConflictDoUpdate({ target: schema.settings.key, set: { value: v as object, updatedAt: new Date() } });
  }
  return c.json({ ok: true });
});

// ── files (object storage) ───────────────────────────────────────────────────
apiRoutes.post('/files/presign', async (c) => {
  const body = await jsonBody(c);
  const key = String(body.key ?? `files/${crypto.randomUUID()}`);
  const contentType = String(body.contentType ?? 'application/octet-stream');
  const url = await presignPut(key, contentType);
  return c.json({ url, key });
});

apiRoutes.post('/files/multipart/start', async (c) => {
  const body = await jsonBody(c);
  const key = String(body.key ?? `files/${crypto.randomUUID()}`);
  const { uploadId } = await multipartStart(key, String(body.contentType ?? 'application/octet-stream'));
  return c.json({ uploadId, key });
});

apiRoutes.post('/files/multipart/part', async (c) => {
  const body = await jsonBody(c);
  const url = await multipartPresignPart(String(body.key), String(body.uploadId), Number(body.partNumber));
  return c.json({ url });
});

apiRoutes.post('/files/multipart/complete', async (c) => {
  const body = await jsonBody(c);
  await multipartComplete(String(body.key), String(body.uploadId), body.parts as { partNumber: number; etag: string }[]);
  const [row] = await db.insert(schema.files).values({
    name: String(body.name ?? body.key),
    key: String(body.key),
    bucket: process.env.S3_BUCKET!,
    size: Number(body.size ?? 0),
    mime: String(body.mime ?? 'application/octet-stream'),
    projectId: body.projectId ?? null,
    version: 1,
  }).returning();
  await db.insert(schema.fileVersions).values({ fileId: row.id, version: 1, key: row.key, size: row.size, mime: row.mime, operation: 'create' });
  return c.json(row, 201);
});

apiRoutes.post('/files', async (c) => {
  // simple upload completion (non-multipart path)
  const body = await jsonBody(c);
  const [row] = await db.insert(schema.files).values({
    name: String(body.name ?? body.key),
    key: String(body.key ?? `files/${crypto.randomUUID()}`),
    bucket: process.env.S3_BUCKET!,
    size: Number(body.size ?? 0),
    mime: String(body.mime ?? 'application/octet-stream'),
    projectId: body.projectId ?? null,
    version: 1,
  }).returning();
  await db.insert(schema.fileVersions).values({ fileId: row.id, version: 1, key: row.key, size: row.size, mime: row.mime, operation: 'create' });
  return c.json(row, 201);
});

apiRoutes.get('/files', async (c) => {
  const projectId = c.req.query('projectId');
  const rows = projectId
    ? await db.select().from(schema.files).where(and(eq(schema.files.projectId, projectId), isNull(schema.files.deletedAt)))
    : await db.select().from(schema.files).where(isNull(schema.files.deletedAt));
  return c.json(rows);
});

apiRoutes.get('/files/:id/versions', async (c) => {
  const id = c.req.param('id');
  const rows = await db.select().from(schema.fileVersions).where(eq(schema.fileVersions.fileId, id)).orderBy(desc(schema.fileVersions.version));
  return c.json(rows);
});

apiRoutes.get('/files/:id/download', async (c) => {
  const id = c.req.param('id');
  const version = c.req.query('version');
  let key: string;
  if (version) {
    const [v] = await db.select().from(schema.fileVersions).where(and(eq(schema.fileVersions.fileId, id), eq(schema.fileVersions.version, Number(version))));
    if (!v) { c.status(404); return c.json({ error: 'version not found' }); }
    key = v.key;
  } else {
    const [f] = await db.select().from(schema.files).where(eq(schema.files.id, id));
    if (!f) { c.status(404); return c.json({ error: 'file not found' }); }
    key = f.key;
  }
  const url = await presignGet(key);
  return c.json({ url });
});

apiRoutes.delete('/files/:id', async (c) => {
  const id = c.req.param('id');
  const [f] = await db.select().from(schema.files).where(eq(schema.files.id, id));
  if (!f) { c.status(404); return c.json({ error: 'not found' }); }
  await db.update(schema.files).set({ deletedAt: new Date() }).where(eq(schema.files.id, id));
  await db.insert(schema.fileVersions).values({ fileId: id, version: f.version + 1, key: f.key, size: f.size, mime: f.mime, operation: 'delete' });
  return c.json({ ok: true });
});

// ── folders (project directory tree) ─────────────────────────────────────────
apiRoutes.post('/folders', async (c) => {
  const body = await jsonBody(c);
  const name = String(body.name ?? '').trim();
  if (!name) { c.status(400); return c.json({ error: 'name required' }); }
  const projectId = body.projectId ?? null;
  const parentId = body.parentId ?? null;
  let path = name;
  if (parentId) {
    const [parent] = await db.select().from(schema.folders).where(eq(schema.folders.id, parentId));
    if (!parent) { c.status(404); return c.json({ error: 'parent not found' }); }
    path = `${parent.path}/${name}`;
  }
  const [row] = await db.insert(schema.folders).values({ name, projectId, parentId, path }).returning();
  return c.json(row);
});
apiRoutes.get('/folders', async (c) => {
  const projectId = c.req.query('projectId') ?? null;
  const rows = projectId
    ? await db.select().from(schema.folders).where(eq(schema.folders.projectId, projectId)).orderBy(asc(schema.folders.path))
    : await db.select().from(schema.folders).orderBy(asc(schema.folders.path));
  return c.json(rows);
});
apiRoutes.get('/folders/tree', async (c) => {
  const projectId = c.req.query('projectId') ?? null;
  const rows = projectId
    ? await db.select().from(schema.folders).where(eq(schema.folders.projectId, projectId)).orderBy(asc(schema.folders.path))
    : await db.select().from(schema.folders).orderBy(asc(schema.folders.path));
  const children = new Map<string | null, any[]>();
  for (const r of rows) {
    const key = r.parentId ?? null;
    if (!children.has(key)) children.set(key, []);
    children.get(key)!.push({ ...r, children: [] });
  }
  const build = (pid: string | null): any[] =>
    (children.get(pid) ?? []).map((n) => ({ ...n, children: build(n.id) }));
  return c.json(build(null));
});
apiRoutes.patch('/folders/:id', async (c) => {
  const id = c.req.param('id');
  const body = await jsonBody(c);
  const [f] = await db.select().from(schema.folders).where(eq(schema.folders.id, id));
  if (!f) { c.status(404); return c.json({ error: 'not found' }); }
  const name = String(body.name ?? f.name).trim() || f.name;
  const newPath = f.parentId
    ? `${f.path.slice(0, f.path.lastIndexOf('/'))}/${name}`
    : name;
  await db.update(schema.folders).set({ name, path: newPath }).where(eq(schema.folders.id, id));
  await db.update(schema.files)
    .set({ path: sql`replace(path, ${f.path}, ${newPath})` })
    .where(like(schema.files.path, `${f.path}/%`));
  return c.json({ ok: true });
});
apiRoutes.delete('/folders/:id', async (c) => {
  const id = c.req.param('id');
  const [f] = await db.select().from(schema.folders).where(eq(schema.folders.id, id));
  if (!f) { c.status(404); return c.json({ error: 'not found' }); }
  await db.execute(sql`DELETE FROM folders WHERE id = ${id} OR path LIKE ${f.path + '/%'} OR path = ${f.path}`);
  return c.json({ ok: true });
});

// ── knowledge bases ──────────────────────────────────────────────────────────
apiRoutes.get('/knowledge-bases', async (c) => {
  const projectId = c.req.query('projectId');
  const rows = projectId ? await db.select().from(schema.knowledgeBases).where(eq(schema.knowledgeBases.projectId, projectId)) : await db.select().from(schema.knowledgeBases);
  return c.json(rows);
});

apiRoutes.post('/knowledge-bases', async (c) => {
  const body = await jsonBody(c);
  const [row] = await db.insert(schema.knowledgeBases).values({ name: String(body.name ?? 'KB'), projectId: body.projectId ?? null, embeddingDim: Number(body.embeddingDim ?? 1536) }).returning();
  return c.json(row, 201);
});

apiRoutes.post('/knowledge-bases/:id/ingest', async (c) => {
  // body: { chunks: [{sourceName, content, chunkIndex, tokens}] }
  const id = c.req.param('id');
  const body = await jsonBody(c);
  const chunks = body.chunks as { sourceName: string; content: string; chunkIndex: number; tokens?: number }[] ?? [];
  let ingested = 0;
  for (const ch of chunks) {
    const { buildSearchText } = await import('../tools/kb.js');
    await db.insert(schema.knowledgeChunks).values({
      kbId: id,
      sourceName: ch.sourceName,
      chunkIndex: ch.chunkIndex,
      content: ch.content,
      searchText: buildSearchText(ch.content),
      tokens: ch.tokens ?? 0,
    });
    ingested++;
  }
  return c.json({ ingested }, 201);
});

// ── memory ───────────────────────────────────────────────────────────────────
apiRoutes.get('/memory', async (c) => {
  const scope = c.req.query('scope') ?? 'global';
  const rows = await db.select().from(schema.memories).where(eq(schema.memories.scope, scope)).orderBy(desc(schema.memories.createdAt)).limit(200);
  return c.json(rows);
});
apiRoutes.get('/memories', async (c) => {
  const scope = c.req.query('scope') ?? 'global';
  const rows = await db.select().from(schema.memories).where(eq(schema.memories.scope, scope)).orderBy(desc(schema.memories.createdAt)).limit(200);
  return c.json(rows);
});

// ── skills ───────────────────────────────────────────────────────────────────
apiRoutes.get('/skills', async (c) => {
  return c.json(await db.select().from(schema.skills));
});

apiRoutes.put('/skills', async (c) => {
  const body = await jsonBody(c);
  const name = String(body.name);
  const skillMd = String(body.skillMd ?? '');
  const descMatch = /^description:\s*(.+)$/m.exec(skillMd);
  const existing = await db.select().from(schema.skills).where(eq(schema.skills.name, name));
  if (existing.length) {
    await db.update(schema.skills).set({ skillMd, description: descMatch?.[1] ?? existing[0].description, files: body.files ?? existing[0].files, updatedAt: new Date() }).where(eq(schema.skills.name, name));
  } else {
    await db.insert(schema.skills).values({ name, description: descMatch?.[1] ?? '', basePath: `skills/${name}`, skillMd, files: body.files ?? {} });
  }
  return c.json({ ok: true });
});

// ── MCP ──────────────────────────────────────────────────────────────────────
apiRoutes.get('/mcp/servers', async (c) => {
  return c.json(await listMcpServers());
});

apiRoutes.post('/mcp/servers', async (c) => {
  const body = await jsonBody(c);
  const [row] = await db.insert(schema.mcpServers).values({ name: String(body.name), transport: body.transport ?? 'http', url: String(body.url), headersSecretId: body.headersSecretId ?? null }).returning();
  return c.json(row, 201);
});

apiRoutes.get('/mcp/servers/:id/tools', async (c) => {
  const id = c.req.param('id');
  const [server] = await db.select().from(schema.mcpServers).where(eq(schema.mcpServers.id, id));
  if (!server) { c.status(404); return c.json({ error: 'not found' }); }
  try {
    const tools = await mcpListTools({ id: server.id, name: server.name, transport: server.transport, url: server.url, headersSecretId: server.headersSecretId });
    return c.json(tools);
  } catch (e) {
    c.status(502);
    return c.json({ error: (e as Error).message });
  }
});

apiRoutes.post('/mcp/call', async (c) => {
  const body = await jsonBody(c);
  const [server] = await db.select().from(schema.mcpServers).where(eq(schema.mcpServers.id, String(body.serverId)));
  if (!server) { c.status(404); return c.json({ error: 'server not found' }); }
  try {
    const result = await mcpCallTool({ id: server.id, name: server.name, transport: server.transport, url: server.url, headersSecretId: server.headersSecretId }, String(body.name), body.arguments ?? {});
    return c.json(result);
  } catch (e) {
    c.status(502);
    return c.json({ error: (e as Error).message });
  }
});

// ── console: agents / tasks / group chats ───────────────────────────────────
apiRoutes.get('/agents', async (c) => {
  const rows = await listAgents();
  return c.json({ items: rows, total: rows.length });
});
apiRoutes.post('/agents', async (c) => {
  const body = await jsonBody(c);
  return c.json(await createAgent({ name: String(body.name), projectId: body.projectId ?? null, instructions: String(body.instructions ?? ''), model: body.model ?? null, permissionMode: body.permissionMode ?? 'smart' }), 201);
});

apiRoutes.post('/tasks', async (c) => {
  const body = await jsonBody(c);
  const id = await dispatchTask({ agentId: String(body.agentId), description: String(body.description ?? ''), priority: Number(body.priority) || 0, dependsOn: body.dependsOn ?? [], concurrencyGroup: body.concurrencyGroup ?? null });
  return c.json({ id }, 201);
});

apiRoutes.get('/tasks', async (c) => {
  const rows = await db.select().from(schema.tasks).orderBy(desc(schema.tasks.createdAt)).limit(100);
  return c.json({ items: rows, total: rows.length });
});
apiRoutes.post('/tasks/claim', async (c) => c.json(await claimTasks(3)));

apiRoutes.post('/group-chats', async (c) => {
  const body = await jsonBody(c);
  return c.json(await createGroupChat({ name: String(body.name), mode: body.mode ?? 'round_robin', agentIds: body.agentIds ?? [] }), 201);
});

apiRoutes.get('/group-chats/:id/messages', async (c) => c.json(await listGroupMessages(c.req.param('id'))));
apiRoutes.post('/group-chats/:id/messages', async (c) => {
  const body = await jsonBody(c);
  const msg = await addGroupMessage(c.req.param('id'), String(body.content), String(body.authorKind ?? 'user'), body.agentId, body.mentions ?? []);
  return c.json(msg, 201);
});
apiRoutes.get('/group-chats/:id/next', async (c) => c.json({ agentId: await roundRobinNext(c.req.param('id')) }));

// ── approvals ────────────────────────────────────────────────────────────────
apiRoutes.get('/approvals/pending', async (c) => c.json(await listPendingApprovals()));
apiRoutes.post('/approvals/:id/decide', async (c) => {
  const body = await jsonBody(c);
  const row = await decideApproval(c.req.param('id'), body.decision === 'deny' ? 'deny' : 'approve');
  if (!row) { c.status(404); return c.json({ error: 'approval not found' }); }
  return c.json(row);
});

// ── schedules ────────────────────────────────────────────────────────────────
apiRoutes.get('/schedules', async (c) => c.json(await db.select().from(schema.schedules)));

apiRoutes.post('/schedules', async (c) => {
  const body = await jsonBody(c);
  const kind = String(body.kind ?? 'once') as CronRule['kind'];
  const cfg: CronRule = {
    kind,
    tz: String(body.tz ?? 'UTC'),
    atTime: body.atTime ? new Date(String(body.atTime)) : undefined,
    intervalMinutes: kind === 'interval' ? Number(body.intervalMinutes) || 60 : undefined,
    hour: kind === 'daily' || kind === 'weekly' ? Number(body.hour) || 0 : undefined,
    minute: kind === 'daily' || kind === 'weekly' ? Number(body.minute) || 0 : 0,
    weekday: kind === 'weekly' ? Number(body.weekday) || 0 : undefined,
    cronExpr: kind === 'cron' ? String(body.cronExpr) : undefined,
  };
  let next: Date;
  try { next = computeNextRun(cfg, new Date()); } catch { next = new Date(Date.now() + 24 * 3600 * 1000); }
  const [row] = await db.insert(schema.schedules).values({
    name: String(body.name ?? 'schedule'),
    kind: cfg.kind,
    tz: cfg.tz,
    atTime: cfg.atTime,
    intervalMinutes: cfg.intervalMinutes,
    hour: cfg.hour,
    minute: cfg.minute,
    weekday: cfg.weekday,
    cronExpr: cfg.cronExpr,
    payload: body.payload ?? {},
    nextRunAt: next,
    enabled: body.enabled !== false,
  }).returning();
  return c.json(row, 201);
});

apiRoutes.delete('/schedules/:id', async (c) => {
  await db.delete(schema.schedules).where(eq(schema.schedules.id, c.req.param('id')));
  return c.json({ ok: true });
});

// ── usage & caps ─────────────────────────────────────────────────────────────
apiRoutes.get('/usage', async (c) => {
  const summary = await getUsageSummary();
  const today = new Date().toISOString().slice(0, 10);
  const month = today.slice(0, 7);
  const rawByDay: any = summary.byDay;
  const byDay: any[] = Array.isArray(rawByDay) ? rawByDay : ((rawByDay as any)?.rows ?? []);
  const todayCost = Number(byDay.filter((r) => String(r.day) === today).reduce((a, r) => a + Number(r.cost_usd || 0), 0));
  const monthCost = Number(byDay.filter((r) => String(r.day).startsWith(month)).reduce((a, r) => a + Number(r.cost_usd || 0), 0));
  return c.json({ ...summary, byDay, today: todayCost, month: monthCost, creditsLeft: 0 });
});
apiRoutes.get('/usage/caps', async (c) => c.json({ caps: await getSpendCaps(), status: await isOverCap() }));
apiRoutes.post('/usage/caps', async (c) => {
  const body = await jsonBody(c);
  return c.json(await setSpendCap(String(body.scope ?? 'daily'), String(body.limitUsd ?? '1'), Number(body.warningPct) || 80));
});

// ── vault ────────────────────────────────────────────────────────────────────
apiRoutes.get('/secrets', async (c) => c.json(await listSecrets()));
apiRoutes.post('/secrets', async (c) => {
  const body = await jsonBody(c);
  try {
    const domains = typeof body.allowedDomains === 'string' ? body.allowedDomains.split(',').map((s: string) => s.trim()).filter(Boolean) : (body.allowedDomains ?? []);
    const secret = await createSecret({ name: String(body.name), kind: String(body.kind ?? 'generic'), value: String(body.value), allowedDomains: domains });
    return c.json(secret, 201);
  } catch (e) {
    c.status(400);
    return c.json({ error: (e as Error).message });
  }
});
apiRoutes.patch('/secrets/:id', async (c) => {
  const body = await jsonBody(c);
  const secret = await updateSecret(c.req.param('id'), body);
  if (!secret) { c.status(404); return c.json({ error: 'not found' }); }
  return c.json(secret);
});
apiRoutes.delete('/secrets/:id', async (c) => {
  await deleteSecret(c.req.param('id'));
  return c.json({ ok: true });
});

// ── backup/restore ───────────────────────────────────────────────────────────
apiRoutes.post('/backup', async (c) => {
  try { return c.json(await createBackup()); }
  catch (e) { c.status(500); return c.json({ error: (e as Error).message }); }
});
apiRoutes.get('/backup', async (c) => c.json(await listBackups()));
apiRoutes.post('/backup/:id/restore', async (c) => {
  const result = await restoreBackup(c.req.param('id'));
  if (!result.ok) { c.status(400); return c.json(result); }
  return c.json(result);
});

// ── management panel status ──────────────────────────────────────────────────
apiRoutes.get('/panel/status', async (c) => {
  const dbOk = await db.execute(sql`select 1 as ok`);
  const counts: Record<string, number> = {};
  for (const t of ['conversations', 'projects', 'files', 'knowledge_chunks', 'memories', 'skills', 'schedules', 'secrets']) {
    try { const r = await db.execute(sql`select count(*)::int as n from ${sql.raw(t)}`); counts[t] = (r as unknown as any[])[0]?.n ?? 0; } catch { counts[t] = 0; }
  }
  return c.json({ ok: true, db: 'ok', counts, uptime: process.uptime(), version: '1.0.0' });
});

// ── compatibility aliases & extra routes (front-end parity) ──────────────────
// projects
apiRoutes.delete('/projects/:id', async (c) => {
  await db.delete(schema.projects).where(eq(schema.projects.id, c.req.param('id')));
  return c.json({ ok: true });
});

// files: front-end simple-upload flow
apiRoutes.get('/files/upload-url', async (c) => {
  const filename = c.req.query('filename') ?? 'file';
  const key = `files/${Date.now()}-${filename}`;
  const url = await presignPut(key, 'application/octet-stream');
  return c.json({ url, key });
});
apiRoutes.post('/files/complete', async (c) => {
  const body = await jsonBody(c);
  const [row] = await db.insert(schema.files).values({
    name: String(body.filename ?? body.name ?? body.key),
    key: String(body.key ?? `files/${crypto.randomUUID()}`),
    bucket: process.env.S3_BUCKET!,
    size: Number(body.size ?? 0),
    mime: String(body.mime ?? 'application/octet-stream'),
    projectId: body.projectId ?? null,
    version: 1,
  }).returning();
  await db.insert(schema.fileVersions).values({ fileId: row.id, version: 1, key: row.key, size: row.size, mime: row.mime, operation: 'create' });
  return c.json(row, 201);
});

// knowledge bases: /kb aliases
apiRoutes.get('/kb', async (c) => {
  const rows = await db.select().from(schema.knowledgeBases);
  return c.json(rows);
});
apiRoutes.post('/kb', async (c) => {
  const body = await jsonBody(c);
  const [row] = await db.insert(schema.knowledgeBases).values({ name: String(body.name ?? 'KB'), projectId: body.projectId ?? null, embeddingDim: Number(body.embeddingDim ?? 1536) }).returning();
  return c.json(row, 201);
});
apiRoutes.delete('/kb/:id', async (c) => {
  await db.delete(schema.knowledgeBases).where(eq(schema.knowledgeBases.id, c.req.param('id')));
  return c.json({ ok: true });
});
apiRoutes.get('/kb/search', async (c) => {
  const query = c.req.query('query') ?? '';
  const kbId = c.req.query('kbId') ?? '';
  if (!query || !kbId) return c.json([]);
  const { hybridSearch } = await import('../tools/kb.js');
  const results = await hybridSearch({ kbId, query, topK: 6 });
  return c.json(results.map((r) => ({ chunk: { content: r.content, score: r.score }, source: r.sourceName })));
});

// memory aliases
apiRoutes.post('/memories', async (c) => {
  const body = await jsonBody(c);
  const scope = String(body.scope ?? 'global');
  let embedding: number[] | null = null;
  try { const { embedTexts } = await import('../llm/embeddings.js'); embedding = (await embedTexts([String(body.content)])).vectors[0]; } catch {}
  const [row] = await db.insert(schema.memories).values({ scope, content: String(body.content), projectId: body.projectId ?? null, conversationId: body.conversationId ?? null, embedding: embedding as any }).returning();
  return c.json(row, 201);
});
apiRoutes.delete('/memories/:id', async (c) => {
  await db.delete(schema.memories).where(eq(schema.memories.id, c.req.param('id')));
  return c.json({ ok: true });
});

// skills aliases
apiRoutes.post('/skills', async (c) => {
  const body = await jsonBody(c);
  const name = String(body.name);
  const description = String(body.description ?? '');
  const existing = await db.select().from(schema.skills).where(eq(schema.skills.name, name));
  if (existing.length) {
    await db.update(schema.skills).set({ description, updatedAt: new Date() }).where(eq(schema.skills.name, name));
  } else {
    await db.insert(schema.skills).values({ name, description, basePath: `skills/${name}`, skillMd: `---\nname: ${name}\ndescription: ${description}\n---\n` });
  }
  return c.json({ ok: true });
});
apiRoutes.delete('/skills/:name', async (c) => {
  await db.delete(schema.skills).where(eq(schema.skills.name, c.req.param('name')));
  return c.json({ ok: true });
});
apiRoutes.get('/skills/:name/SKILL.md', async (c) => {
  const [skill] = await db.select().from(schema.skills).where(eq(schema.skills.name, c.req.param('name')));
  if (!skill) { c.status(404); return c.json({ error: 'skill not found' }); }
  return c.text(skill.skillMd, 200, { 'Content-Type': 'text/markdown' });
});

// MCP aliases
apiRoutes.get('/mcp', async (c) => c.json(await listMcpServers()));
apiRoutes.post('/mcp', async (c) => {
  const body = await jsonBody(c);
  const [row] = await db.insert(schema.mcpServers).values({ name: String(body.name), transport: body.transport ?? 'http', url: String(body.url), headersSecretId: body.headersSecretId ?? null }).returning();
  return c.json(row, 201);
});
apiRoutes.delete('/mcp/servers/:id', async (c) => {
  await db.delete(schema.mcpServers).where(eq(schema.mcpServers.id, c.req.param('id')));
  return c.json({ ok: true });
});

// approvals: { total }
apiRoutes.get('/approvals', async (c) => {
  const rows = await listPendingApprovals();
  return c.json({ items: rows, total: rows.length });
});

// schedules: PUT toggle
apiRoutes.put('/schedules/:id', async (c) => {
  const body = await jsonBody(c);
  const [row] = await db.update(schema.schedules).set({ enabled: body.enabled !== false, ...(body.name ? { name: String(body.name) } : {}), ...(body.kind ? { kind: String(body.kind) } : {}) }).where(eq(schema.schedules.id, c.req.param('id'))).returning();
  if (!row) { c.status(404); return c.json({ error: 'not found' }); }
  return c.json(row);
});

// spend caps aliases
apiRoutes.get('/spend-caps', async (c) => {
  const caps = await getSpendCaps();
  const byScope: Record<string, any> = {};
  for (const cap of caps) byScope[cap.scope] = cap;
  return c.json({ daily: byScope.daily?.limitUsd != null ? Number(byScope.daily.limitUsd) : '', monthly: byScope.monthly?.limitUsd != null ? Number(byScope.monthly.limitUsd) : '', warningPct: byScope.daily?.warningPct ?? 80 });
});
apiRoutes.put('/spend-caps', async (c) => {
  const body = await jsonBody(c);
  if (body.daily !== undefined && body.daily !== null && body.daily !== '') await setSpendCap('daily', String(body.daily), Number(body.warningPct) || 80);
  if (body.monthly !== undefined && body.monthly !== null && body.monthly !== '') await setSpendCap('monthly', String(body.monthly), Number(body.warningPct) || 80);
  return c.json({ ok: true });
});

// status alias
apiRoutes.get('/status', async (c) => {
  const dbOk = await db.execute(sql`select 1 as ok`).then(() => true).catch(() => false);
  const counts: Record<string, number> = {};
  for (const t of ['conversations', 'projects', 'files', 'knowledge_chunks', 'memories', 'skills', 'schedules', 'secrets']) {
    try { const r = await db.execute(sql`select count(*)::int as n from ${sql.raw(t)}`); counts[t] = (r as unknown as any[])[0]?.n ?? 0; } catch { counts[t] = 0; }
  }
  return c.json({ ok: true, db: dbOk ? 'ok' : 'error', counts, uptime: process.uptime(), version: '1.0.0' });
});

// backup aliases (plural) + download
apiRoutes.get('/backups', async (c) => c.json(await listBackups()));
apiRoutes.post('/backups', async (c) => {
  try { return c.json({ ...(await createBackup()), ok: true }); }
  catch (e) { c.status(500); return c.json({ error: (e as Error).message }); }
});
apiRoutes.post('/backups/:id/restore', async (c) => {
  const result = await restoreBackup(c.req.param('id'));
  if (!result.ok) { c.status(400); return c.json(result); }
  return c.json(result);
});
apiRoutes.get('/backups/:id/download', async (c) => {
  const [backup] = await db.select().from(schema.backups).where(eq(schema.backups.id, c.req.param('id')));
  if (!backup) { c.status(404); return c.json({ error: 'not found' }); }
  const { aws, bucket, endpoint } = await import('../storage/storage.js');
  const url = `${endpoint}/${bucket}/${backup.s3Key}`;
  const res = await aws.fetch(url);
  if (!res.ok) { c.status(502); return c.json({ error: 'download failed' }); }
  return c.json(await res.json());
});

// ── provider configuration (chat / embedding / rerank) ───────────────────────
apiRoutes.get('/providers/:kind', async (c) => {
  const kind = c.req.param('kind') as 'chat' | 'embedding' | 'rerank';
  if (!['chat', 'embedding', 'rerank'].includes(kind)) { c.status(400); return c.json({ error: 'invalid kind' }); }
  const { getProviders } = await import('../settings/providers.js');
  return c.json(await getProviders(kind));
});
apiRoutes.put('/providers/:kind', async (c) => {
  const kind = c.req.param('kind') as 'chat' | 'embedding' | 'rerank';
  if (!['chat', 'embedding', 'rerank'].includes(kind)) { c.status(400); return c.json({ error: 'invalid kind' }); }
  const body = await jsonBody(c);
  const { setProviders } = await import('../settings/providers.js');
  if (!Array.isArray(body.list)) { c.status(400); return c.json({ error: 'list required' }); }
  await setProviders(kind, body.list);
  return c.json({ ok: true });
});
apiRoutes.post('/providers/:kind/models', async (c) => {
  const kind = c.req.param('kind') as 'chat' | 'embedding' | 'rerank';
  if (!['chat', 'embedding', 'rerank'].includes(kind)) { c.status(400); return c.json({ error: 'invalid kind' }); }
  const body = await jsonBody(c);
  const { listModels } = await import('../settings/providers.js');
  if (!body.provider || typeof body.provider !== 'object') { c.status(400); return c.json({ error: 'provider config required' }); }
  const models = await listModels(kind, body.provider as any);
  return c.json({ models });
});

// ── MCP server endpoint (Aegis as an MCP server) ─────────────────────────────
// Exposes Aegis's tools over the MCP Streamable HTTP transport (protocol 2025-06-18).
// Session id is passed via the Mcp-Session-Id header and echoed back; for streaming
// responses an SSE body is returned.
apiRoutes.post('/mcp-server', async (c) => {
  const { handleMcpRequest } = await import('../mcp/server.js');
  const body = await jsonBody(c);
  if (!body || typeof body !== 'object' || !('method' in body)) {
    c.status(400);
    return c.json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
  }
  const sessionId = c.req.header('mcp-session-id') ?? crypto.randomUUID();
  // For a streamable response we return JSON (streaming responses are a separate
  // mode; we keep it simple and always return JSON). Set session header.
  const mcpRes = await handleMcpRequest(body as any, { conversationId: null });
  if (!mcpRes) {
    // notification – no response
    return new Response(null, { status: 202, headers: { 'Mcp-Session-Id': sessionId } });
  }
  c.header('Mcp-Session-Id', sessionId);
  return c.json(mcpRes);
});
apiRoutes.get('/mcp-server', async (c) => {
  // MCP streamable HTTP GET is used to open an SSE stream (optional). We support
  // SSE so clients using the streaming transport can connect.
  c.header('Content-Type', 'text/event-stream');
  c.header('Cache-Control', 'no-cache');
  c.header('Connection', 'keep-alive');
  const sessionId = c.req.header('mcp-session-id') ?? crypto.randomUUID();
  c.header('Mcp-Session-Id', sessionId);
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(`event: endpoint\ndata: ${JSON.stringify({ uri: '/api/mcp-server' })}\n\n`));
    },
  });
  return new Response(stream);
});

// ── Agent2Agent (A2A) endpoint ───────────────────────────────────────────────
apiRoutes.post('/a2a', async (c) => {
  const { a2aAgentList, a2aDispatchTask, a2aGetTask, a2aMessageSend } = await import('../a2a/server.js');
  const body = await jsonBody(c);
  const method = String(body.method ?? '');
  const params = (body.params ?? {}) as Record<string, unknown>;
  const res: any = { jsonrpc: '2.0', id: body.id ?? null };
  try {
    switch (method) {
      case 'agent/list': {
        const agents = await a2aAgentList();
        res.result = { agents };
        break;
      }
      case 'task/dispatch': {
        const r = await a2aDispatchTask({ agentId: params.agentId as string | undefined, content: String(params.content ?? ''), projectId: params.projectId as string | undefined ?? null });
        if (!r.ok) { res.error = { code: -32000, message: r.error }; break; }
        res.result = r.data;
        break;
      }
      case 'task/get': {
        const r = await a2aGetTask(String(params.taskId ?? ''));
        if (!r.ok) { res.error = { code: -32000, message: r.error }; break; }
        res.result = r.data;
        break;
      }
      case 'message/send': {
        const r = await a2aMessageSend({ agentId: params.agentId as string | undefined, content: String(params.content ?? ''), projectId: params.projectId as string | undefined ?? null });
        if (!r.ok) { res.error = { code: -32000, message: r.error }; break; }
        res.result = r.data;
        break;
      }
      case 'agent/hello':
        res.result = { name: 'aegis', version: '1.0.0' };
        break;
      default:
        res.error = { code: -32601, message: `Method not found: ${method}` };
    }
  } catch (e) {
    res.error = { code: -32603, message: (e as Error).message };
  }
  return c.json(res);
});

export { startScheduler };
