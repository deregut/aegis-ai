import { Hono, type Context } from 'hono';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';
import { db, runInTransaction } from '../db/client.js';
import * as schema from '../db/schema.js';
import { eq, and, asc, desc, sql, isNull, inArray } from 'drizzle-orm';
import { runTurn, walkChain, type ChainRow, type RunTurnInput } from '../chat/engine.js';
import { turns, TURN_HEARTBEAT_MS } from '../chat/turns.js';
import {
  presignPut,
  presignGet,
  multipartStart,
  multipartPresignPart,
  multipartComplete,
  multipartAbort,
  isUserObjectKey,
  newObjectKey,
  getObjectStream,
} from '../storage/storage.js';
import { createSecret, updateSecret, deleteSecret, listSecrets, normalizeDomains } from '../vault/vault.js';
import { createBackup, listBackups, restoreBackup } from '../backup/backup.js';
import { getUsageSummary, getSpendCaps, setSpendCap, clearSpendCap, isOverCap, effectivePrices } from '../usage/usage.js';
import { listPendingApprovals, decideApproval } from '../permissions/approvals.js';
import { normalizeMode } from '../permissions/gate.js';
import {
  listAgents,
  createAgent,
  dispatchTask,
  runPendingTasks,
  createGroupChat,
  addGroupMessage,
  listGroupMessages,
  nextSpeaker,
  groupChatStep,
  resolveMentions,
} from '../console/console.js';
import { listMcpServers, getMcpServer, mcpListTools, mcpCallTool, invalidateMcpToolCache } from '../mcp/client.js';
import { dropOAuthSecret, startOAuth, CALLBACK_PATH } from '../mcp/oauth.js';
import { computeNextRun, validateRule, type CronRule } from '../scheduler/cron.js';
import { registerUploadedFile, restoreFileVersion, softDeleteFile, normalizeFolderPath } from '../files/service.js';
import { ingestChunks, chunkText } from '../tools/kb.js';
import { saveMemory } from '../tools/memory.js';
import { upsertSkill, validateSkillName, validateSkillFiles } from '../tools/skills.js';
import { escapeLike, rowsOf } from '../lib/sqlutil.js';
import { randomToken, sha256Hex } from '../lib/crypto.js';
import { VERSION_INFO } from './version.js';

export const apiRoutes = new Hono();

// ── helpers ──────────────────────────────────────────────────────────────────
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

class HttpError extends Error {
  constructor(public status: 400 | 401 | 403 | 404 | 409 | 413 | 422 | 502, message: string) {
    super(message);
  }
}

apiRoutes.onError((err, c) => {
  if (err instanceof HttpError) return c.json({ error: err.message }, err.status);
  if (err instanceof z.ZodError) return c.json({ error: 'invalid request', issues: err.issues.map((i) => `${i.path.join('.')}: ${i.message}`) }, 400);
  throw err; // app-level handler logs and returns 500
});

/** Every `:id` must be a UUID (otherwise Postgres raises and we'd answer 500). */
function idParam(c: Context): string {
  const id = c.req.param('id') ?? '';
  if (!UUID_RE.test(id)) throw new HttpError(404, 'not found');
  return id;
}

async function body<T extends z.ZodTypeAny>(c: Context, schemaDef: T): Promise<z.infer<T>> {
  const raw = await c.req.json().catch(() => ({}));
  return schemaDef.parse(raw ?? {});
}

/**
 * Stream a turn as Server-Sent Events.
 * - Headers and an initial padding comment stop reverse proxies (nginx, ingress,
 *   CDN) from buffering the stream until it ends.
 * - A heartbeat comment every 10 s keeps idle proxies from closing the
 *   connection during long tool calls. The same tick refreshes the turn's
 *   heartbeat in the database (see chat/turns.ts), so `/running` and `/stop`
 *   work from any server instance.
 * - If the browser disconnects (a proxy timeout, a closed tab), the turn keeps
 *   running, keeps its heartbeat and is saved; it only stops on an explicit Stop.
 */
async function sse(c: Context, gen: AsyncGenerator<unknown>, abort: AbortController, conversationId: string) {
  c.header('Cache-Control', 'no-cache, no-transform');
  c.header('X-Accel-Buffering', 'no');
  const turn = await turns.start(conversationId, abort);
  return streamSSE(c, async (stream) => {
    let open = true;
    stream.onAbort(() => {
      open = false;
    });
    const write = async (chunk: string) => {
      if (!open) return;
      try {
        await stream.write(chunk);
      } catch {
        open = false;
      }
    };
    const send = (ev: unknown) => write(`data: ${JSON.stringify(ev)}\n\n`);
    await write(`:${' '.repeat(2048)}\n\n`);
    const beat = setInterval(() => {
      void write(':\n\n');
      void turn.beat();
    }, TURN_HEARTBEAT_MS);
    try {
      for await (const ev of gen) await send(ev);
    } catch (e) {
      await send({ type: 'error', message: (e as Error).message });
    } finally {
      clearInterval(beat);
      await turn.end();
    }
    await send({ type: 'stream_end' });
  });
}

const zUuid = z.string().regex(UUID_RE, 'must be a uuid');
const zUuidOrNull = zUuid.nullable().optional();
const zMode = z.enum(['readonly', 'smart', 'root']);

// ── conversations ────────────────────────────────────────────────────────────
apiRoutes.get('/conversations', async (c) => {
  const projectId = c.req.query('projectId');
  const limit = Math.min(Number(c.req.query('limit')) || 200, 1000);
  const q = (c.req.query('q') ?? '').trim().slice(0, 200);
  const conds = [];
  if (projectId && UUID_RE.test(projectId)) conds.push(eq(schema.conversations.projectId, projectId));
  if (q) {
    // title or any message text contains the query (case-insensitive)
    const like = `%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
    conds.push(
      sql`(${schema.conversations.title} ILIKE ${like} OR EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = ${schema.conversations.id} AND m.role IN ('user','assistant') AND m.content ILIKE ${like}))`,
    );
  }
  const rows = await db
    .select()
    .from(schema.conversations)
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(desc(schema.conversations.pinned), desc(schema.conversations.updatedAt))
    .limit(limit);
  return c.json(rows);
});

apiRoutes.post('/conversations', async (c) => {
  const b = await body(c, z.object({ projectId: zUuidOrNull, title: z.string().max(200).optional(), systemPrompt: z.string().max(20_000).optional() }));
  const [row] = await db.insert(schema.conversations).values({ projectId: b.projectId ?? null, title: b.title || 'New chat', systemPrompt: b.systemPrompt ?? '' }).returning();
  return c.json(row, 201);
});

apiRoutes.patch('/conversations/:id', async (c) => {
  const b = await body(
    c,
    z.object({
      title: z.string().min(1).max(200).optional(),
      projectId: zUuidOrNull,
      /** this chat's own system prompt ('' clears it) */
      systemPrompt: z.string().max(20_000).optional(),
      pinned: z.boolean().optional(),
    }),
  );
  // Pinning or editing the system prompt doesn't move the chat in the list.
  const touches = !!b.title || b.projectId !== undefined;
  const [row] = await db
    .update(schema.conversations)
    .set({
      ...(b.title ? { title: b.title } : {}),
      ...(b.projectId !== undefined ? { projectId: b.projectId } : {}),
      ...(b.systemPrompt !== undefined ? { systemPrompt: b.systemPrompt } : {}),
      ...(b.pinned !== undefined ? { pinned: b.pinned } : {}),
      ...(touches ? { updatedAt: new Date() } : {}),
    })
    .where(eq(schema.conversations.id, idParam(c)))
    .returning();
  if (!row) throw new HttpError(404, 'not found');
  return c.json(row);
});

/**
 * Import conversations from an export file: the app's own Markdown export or
 * JSON ({ title, systemPrompt?, messages: [{ role, content }] }, a list of
 * those, or a bare message list). Each becomes a new linear conversation.
 */
apiRoutes.post('/conversations/import', async (c) => {
  const b = await body(c, z.object({ content: z.string().min(1).max(25_000_000), filename: z.string().max(255).optional(), projectId: zUuidOrNull }));
  const { parseImport, ImportError } = await import('../chat/import.js');
  let parsed;
  try {
    parsed = parseImport(b.content, b.filename ?? '');
  } catch (e) {
    if (e instanceof ImportError) throw new HttpError(422, e.message);
    throw e;
  }
  if (b.projectId) {
    const [p] = await db.select({ id: schema.projects.id }).from(schema.projects).where(eq(schema.projects.id, b.projectId));
    if (!p) throw new HttpError(404, 'project not found');
  }
  const created: (typeof schema.conversations.$inferSelect)[] = [];
  for (const conv of parsed) {
    const convId = crypto.randomUUID();
    let parentId: string | null = null;
    const rows = conv.messages.map((m, i) => {
      const id = crypto.randomUUID();
      const row = { id, conversationId: convId, parentId, role: m.role, content: m.content, orderNum: i + 1 };
      parentId = id;
      return row;
    });
    // Conversation and its messages are written together (all or nothing).
    const statements: { text: string; params: unknown[] }[] = [
      {
        text: 'INSERT INTO conversations (id, project_id, title, system_prompt) VALUES ($1, $2, $3, $4)',
        params: [convId, b.projectId ?? null, conv.title, conv.systemPrompt],
      },
    ];
    for (let i = 0; i < rows.length; i += 200) {
      const chunk = rows.slice(i, i + 200);
      const values: string[] = [];
      const params: unknown[] = [];
      for (const r of chunk) {
        const k = params.length;
        values.push(`($${k + 1}, $${k + 2}, $${k + 3}, $${k + 4}, $${k + 5}, $${k + 6})`);
        params.push(r.id, r.conversationId, r.parentId, r.role, r.content, r.orderNum);
      }
      statements.push({ text: `INSERT INTO messages (id, conversation_id, parent_id, role, content, order_num) VALUES ${values.join(', ')}`, params });
    }
    await runInTransaction(statements);
    const [row] = await db.select().from(schema.conversations).where(eq(schema.conversations.id, convId));
    created.push(row);
  }
  return c.json({ imported: created.length, messages: parsed.reduce((n, x) => n + x.messages.length, 0), conversations: created }, 201);
});

apiRoutes.delete('/conversations/:id', async (c) => {
  await db.delete(schema.conversations).where(eq(schema.conversations.id, idParam(c)));
  return c.json({ ok: true });
});

/** Messages, oldest first. `?leaf=<id>` returns just that branch; paginate with `limit` + `before` (orderNum). */
apiRoutes.get('/conversations/:id/messages', async (c) => {
  const id = idParam(c);
  const leaf = c.req.query('leaf');
  if (leaf && UUID_RE.test(leaf)) {
    const all = (await db.select().from(schema.messages).where(eq(schema.messages.conversationId, id))) as unknown as ChainRow[];
    return c.json(walkChain(all, leaf));
  }
  const limit = Math.min(Number(c.req.query('limit')) || 1000, 5000);
  const before = Number(c.req.query('before'));
  const where = Number.isFinite(before) && before > 0
    ? and(eq(schema.messages.conversationId, id), sql`${schema.messages.orderNum} < ${before}`)
    : eq(schema.messages.conversationId, id);
  const rows = await db.select().from(schema.messages).where(where).orderBy(desc(schema.messages.orderNum)).limit(limit);
  return c.json(rows.reverse());
});

/** Markdown export of one branch (defaults to the newest message's branch). */
apiRoutes.get('/conversations/:id/export', async (c) => {
  const id = idParam(c);
  const [conv] = await db.select().from(schema.conversations).where(eq(schema.conversations.id, id));
  if (!conv) throw new HttpError(404, 'not found');
  const all = (await db.select().from(schema.messages).where(eq(schema.messages.conversationId, id))) as unknown as ChainRow[];
  const leaf = c.req.query('leaf') ?? [...all].sort((a, b) => b.orderNum - a.orderNum)[0]?.id;
  const chain = walkChain(all, leaf);
  const md = [`# ${conv.title}`, '', ...chain.flatMap((m) => [`## ${m.role}${m.role === 'tool' && m.toolName ? ` (${m.toolName})` : ''}`, '', m.content || (m.toolCalls ? '```json\n' + JSON.stringify(m.toolCalls, null, 2) + '\n```' : ''), ''])].join('\n');
  return c.body(md, 200, {
    'Content-Type': 'text/markdown; charset=utf-8',
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(conv.title.slice(0, 80) || 'conversation')}.md`,
  });
});

// ── chat streaming (SSE) ─────────────────────────────────────────────────────
const chatBody = z.object({
  content: z.string().max(200_000),
  attachments: z.array(zUuid).max(10).optional(),
  parentId: zUuidOrNull,
  model: z.string().max(200).optional(),
  mode: zMode.optional(),
  agentId: zUuidOrNull,
  maxSteps: z.number().int().positive().optional(),
  maxContextTokens: z.number().int().min(2000).max(10_000_000).optional(),
});

apiRoutes.post('/chat/:id', async (c) => {
  const b = await body(c, chatBody);
  if (!b.content.trim() && !b.attachments?.length) throw new HttpError(400, 'message is empty');
  const abort = new AbortController();
  const input: RunTurnInput = {
    conversationId: idParam(c),
    parentId: b.parentId ?? null,
    content: b.content || (b.attachments?.length ? '(see attachments)' : ''),
    attachments: b.attachments,
    model: b.model,
    // The owner's own UI may pick a mode explicitly; API-token clients can only restrict.
    mode: b.mode,
    allowEscalation: c.get('authVia' as never) === 'session',
    agentId: b.agentId ?? null,
    maxSteps: b.maxSteps,
    maxContextTokens: b.maxContextTokens,
    signal: abort.signal,
  };
  return sse(c, runTurn(input), abort, input.conversationId);
});

/**
 * Whether a turn is still running, on any server instance (the UI polls this
 * after a dropped connection and when it opens a conversation).
 */
apiRoutes.get('/chat/:id/running', async (c) => c.json({ running: await turns.isRunning(idParam(c)) }));

/** Stop the turn running in a conversation (the Stop button), on any server instance. */
apiRoutes.post('/chat/:id/stop', async (c) => {
  const stopped = await turns.stop(idParam(c));
  return c.json({ ok: true, stopped });
});

/**
 * Regenerate: re-run from a user message, creating a NEW sibling branch (the
 * old answer is kept). Body: { messageId?: assistant or user message id }.
 * Defaults to the newest user message.
 */
apiRoutes.post('/conversations/:id/regenerate', async (c) => {
  const id = idParam(c);
  const b = await body(c, z.object({ messageId: zUuidOrNull, model: z.string().max(200).optional(), mode: zMode.optional(), agentId: zUuidOrNull }));
  const all = (await db.select().from(schema.messages).where(eq(schema.messages.conversationId, id))) as unknown as ChainRow[];
  if (!all.length) throw new HttpError(404, 'no messages');
  let start = b.messageId ? all.find((m) => m.id === b.messageId) : [...all].sort((a, z2) => z2.orderNum - a.orderNum)[0];
  if (!start) throw new HttpError(404, 'message not found');
  const chain = walkChain(all, start.id);
  const userMsg = [...chain].reverse().find((m) => m.role === 'user');
  if (!userMsg) throw new HttpError(400, 'no user message to regenerate from');
  const abort = new AbortController();
  return sse(
    c,
    runTurn({
      conversationId: id,
      content: userMsg.content,
      reuseUserMessageId: userMsg.id,
      model: b.model,
      mode: b.mode,
      agentId: b.agentId ?? null,
      allowEscalation: c.get('authVia' as never) === 'session',
      signal: abort.signal,
    }),
    abort,
    id,
  );
});

/** Edit a user message: the edited text becomes a new sibling branch and is answered. */
apiRoutes.post('/conversations/:id/edit', async (c) => {
  const id = idParam(c);
  const b = await body(c, z.object({ messageId: zUuid, content: z.string().min(1).max(200_000), model: z.string().optional(), mode: zMode.optional(), agentId: zUuidOrNull }));
  const [m] = await db.select().from(schema.messages).where(eq(schema.messages.id, b.messageId));
  if (!m || m.conversationId !== id || m.role !== 'user') throw new HttpError(404, 'user message not found');
  const abort = new AbortController();
  return sse(
    c,
    runTurn({ conversationId: id, parentId: m.parentId, content: b.content, model: b.model, mode: b.mode, agentId: b.agentId ?? null, allowEscalation: c.get('authVia' as never) === 'session', signal: abort.signal }),
    abort,
    id,
  );
});

// ── prompt library ───────────────────────────────────────────────────────────
const promptFields = z.object({ title: z.string().trim().min(1).max(200), content: z.string().min(1).max(100_000) });
apiRoutes.get('/prompts', async (c) => c.json(await db.select().from(schema.prompts).orderBy(asc(schema.prompts.title))));
apiRoutes.post('/prompts', async (c) => {
  const b = await body(c, promptFields);
  const [row] = await db.insert(schema.prompts).values(b).returning();
  return c.json(row, 201);
});
apiRoutes.patch('/prompts/:id', async (c) => {
  const b = await body(c, promptFields.partial());
  const [row] = await db.update(schema.prompts).set({ ...b, updatedAt: new Date() }).where(eq(schema.prompts.id, idParam(c))).returning();
  if (!row) throw new HttpError(404, 'not found');
  return c.json(row);
});
apiRoutes.delete('/prompts/:id', async (c) => {
  const [row] = await db.delete(schema.prompts).where(eq(schema.prompts.id, idParam(c))).returning({ id: schema.prompts.id });
  if (!row) throw new HttpError(404, 'not found');
  return c.json({ ok: true });
});

// ── projects ─────────────────────────────────────────────────────────────────
const projectFields = z.object({
  name: z.string().min(1).max(200),
  instructions: z.string().max(100_000),
  defaultModel: z.string().max(200).nullable(),
  permissionMode: zMode,
  archived: z.boolean(),
});

apiRoutes.get('/projects', async (c) => {
  const rows = await db.select().from(schema.projects).orderBy(asc(schema.projects.name));
  const count = sql<number>`count(*)::int`;
  const [convs, files, kbs] = await Promise.all([
    db.select({ p: schema.conversations.projectId, n: count }).from(schema.conversations).groupBy(schema.conversations.projectId),
    db.select({ p: schema.files.projectId, n: count }).from(schema.files).where(isNull(schema.files.deletedAt)).groupBy(schema.files.projectId),
    db.select({ p: schema.knowledgeBases.projectId, n: count }).from(schema.knowledgeBases).groupBy(schema.knowledgeBases.projectId),
  ]);
  const of = (list: { p: string | null; n: number }[], id: string) => Number(list.find((x) => x.p === id)?.n ?? 0);
  return c.json(rows.map((r) => ({ ...r, conversationCount: of(convs, r.id), fileCount: of(files, r.id), kbCount: of(kbs, r.id) })));
});

apiRoutes.post('/projects', async (c) => {
  const b = await body(c, projectFields.partial().extend({ name: z.string().min(1).max(200).default('Project') }));
  const [row] = await db
    .insert(schema.projects)
    .values({ name: b.name, instructions: b.instructions ?? '', defaultModel: b.defaultModel ?? null, permissionMode: b.permissionMode ?? 'smart', archived: b.archived ?? false })
    .returning();
  return c.json(row, 201);
});

const updateProject = async (c: Context) => {
  const b = await body(c, projectFields.partial());
  const [row] = await db.update(schema.projects).set({ ...b, updatedAt: new Date() }).where(eq(schema.projects.id, idParam(c))).returning();
  if (!row) throw new HttpError(404, 'not found');
  return c.json(row);
};
apiRoutes.patch('/projects/:id', updateProject);
apiRoutes.put('/projects/:id', updateProject);

apiRoutes.delete('/projects/:id', async (c) => {
  await db.delete(schema.projects).where(eq(schema.projects.id, idParam(c)));
  return c.json({ ok: true });
});

// ── settings (UI-configured, non-secret) ─────────────────────────────────────
/** Keys the engine owns; the settings API never writes them. */
const RESERVED_SETTING = /^(onboarded$|todos:|providers\.)/;

apiRoutes.get('/settings', async (c) => {
  const rows = await db.select().from(schema.settings);
  return c.json(Object.fromEntries(rows.filter((r) => !r.key.startsWith('todos:')).map((r) => [r.key, r.value])));
});

apiRoutes.put('/settings', async (c) => {
  const b = await body(c, z.record(z.string().min(1).max(100), z.unknown()));
  for (const [k, v] of Object.entries(b)) {
    if (RESERVED_SETTING.test(k)) throw new HttpError(400, `setting "${k}" is managed elsewhere`);
    if (JSON.stringify(v ?? null).length > 200_000) throw new HttpError(413, `setting "${k}" is too large`);
  }
  for (const [k, v] of Object.entries(b)) {
    if (v === null) await db.delete(schema.settings).where(eq(schema.settings.key, k));
    else
      await db
        .insert(schema.settings)
        .values({ key: k, value: v as object })
        .onConflictDoUpdate({ target: schema.settings.key, set: { value: v as object, updatedAt: new Date() } });
  }
  return c.json({ ok: true });
});

// ── files (object storage) ───────────────────────────────────────────────────
const uploadReq = z.object({
  filename: z.string().min(1).max(255),
  contentType: z.string().max(200).optional(),
  /** file space the upload goes to (null = General); decides the storage folder */
  projectId: zUuidOrNull,
});

/** Presigned single PUT. The server picks the key; the browser must send the same Content-Type. */
apiRoutes.post('/files/presign', async (c) => {
  const b = await body(c, uploadReq.extend({ filename: z.string().min(1).max(255).default('file') }));
  const contentType = b.contentType || 'application/octet-stream';
  const key = newObjectKey(b.filename, b.projectId ?? null);
  return c.json({ url: await presignPut(key, contentType), key, contentType });
});

apiRoutes.get('/files/upload-url', async (c) => {
  const filename = c.req.query('filename') || 'file';
  const contentType = c.req.query('contentType') || 'application/octet-stream';
  const pid = c.req.query('projectId');
  const key = newObjectKey(filename, pid && UUID_RE.test(pid) ? pid : null);
  return c.json({ url: await presignPut(key, contentType), key, contentType });
});

const completeReq = z.object({
  key: z.string().refine(isUserObjectKey, 'invalid object key'),
  filename: z.string().max(255).optional(),
  name: z.string().max(255).optional(),
  projectId: zUuidOrNull,
  path: z.string().max(1000).optional(),
  mime: z.string().max(200).optional(),
});

const completeUpload = async (c: Context) => {
  const b = await body(c, completeReq);
  // An object uploaded for one project can't be registered in another project's space.
  const { spacePrefix } = await import('../storage/storage.js');
  if (b.key.split('/').length > 3 && !b.key.startsWith(spacePrefix(b.projectId ?? null))) throw new HttpError(400, 'object key belongs to another file space');
  try {
    const row = await registerUploadedFile({ key: b.key, name: b.filename ?? b.name ?? b.key.split('/').pop()!, projectId: b.projectId ?? null, path: b.path, mime: b.mime });
    return c.json(row, 201);
  } catch (e) {
    throw new HttpError(422, (e as Error).message);
  }
};
apiRoutes.post('/files/complete', completeUpload);
apiRoutes.post('/files', completeUpload);

apiRoutes.post('/files/multipart/start', async (c) => {
  const b = await body(c, uploadReq);
  const key = newObjectKey(b.filename, b.projectId ?? null);
  const { uploadId } = await multipartStart(key, b.contentType || 'application/octet-stream');
  return c.json({ uploadId, key });
});
apiRoutes.post('/files/multipart/part', async (c) => {
  const b = await body(c, z.object({ key: z.string().refine(isUserObjectKey, 'invalid object key'), uploadId: z.string().min(1), partNumber: z.number().int().min(1).max(10000) }));
  return c.json({ url: await multipartPresignPart(b.key, b.uploadId, b.partNumber) });
});
apiRoutes.post('/files/multipart/complete', async (c) => {
  const b = await body(
    c,
    completeReq.extend({ uploadId: z.string().min(1), parts: z.array(z.object({ partNumber: z.number().int().min(1).max(10000), etag: z.string().min(1).max(200) })).min(1) }),
  );
  await multipartComplete(b.key, b.uploadId, b.parts);
  const row = await registerUploadedFile({ key: b.key, name: b.filename ?? b.name ?? b.key.split('/').pop()!, projectId: b.projectId ?? null, path: b.path, mime: b.mime });
  return c.json(row, 201);
});
apiRoutes.post('/files/multipart/abort', async (c) => {
  const b = await body(c, z.object({ key: z.string().refine(isUserObjectKey, 'invalid object key'), uploadId: z.string().min(1) }));
  await multipartAbort(b.key, b.uploadId);
  return c.json({ ok: true });
});

apiRoutes.get('/files', async (c) => {
  const projectId = c.req.query('projectId');
  // Each project is its own file space; no projectId means the General space (files outside projects).
  const where = projectId && UUID_RE.test(projectId) ? and(eq(schema.files.projectId, projectId), isNull(schema.files.deletedAt)) : and(isNull(schema.files.projectId), isNull(schema.files.deletedAt));
  return c.json(await db.select().from(schema.files).where(where).orderBy(asc(schema.files.path), asc(schema.files.name)));
});
apiRoutes.get('/files/:id/versions', async (c) => {
  const rows = await db.select().from(schema.fileVersions).where(eq(schema.fileVersions.fileId, idParam(c))).orderBy(desc(schema.fileVersions.version));
  return c.json(rows);
});
apiRoutes.post('/files/:id/restore', async (c) => {
  const b = await body(c, z.object({ version: z.number().int().positive() }));
  const row = await restoreFileVersion(idParam(c), b.version);
  if (!row) throw new HttpError(404, 'version not found');
  return c.json(row);
});
/**
 * File bytes through the app itself (same origin, session cookie), shown inline
 * so the browser can preview images, PDFs, audio, video and text.
 */
apiRoutes.get('/files/:id/content', async (c) => {
  const [f] = await db.select().from(schema.files).where(and(eq(schema.files.id, idParam(c)), isNull(schema.files.deletedAt)));
  if (!f) throw new HttpError(404, 'file not found');
  const { getObjectStream } = await import('../storage/storage.js');
  const res = await getObjectStream(f.key);
  if (!res.ok || !res.body) throw new HttpError(502, `storage answered ${res.status}`);
  // Never render HTML/SVG from storage as a page on this origin.
  const risky = /html|svg|xml|javascript/i.test(f.mime);
  const type = risky ? 'text/plain; charset=utf-8' : f.mime.startsWith('text/') && !/charset/i.test(f.mime) ? `${f.mime}; charset=utf-8` : f.mime;
  return new Response(res.body, {
    headers: {
      'Content-Type': type,
      'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(f.name)}`,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; sandbox",
      'Cache-Control': 'private, max-age=60',
      ...(res.headers.get('content-length') ? { 'Content-Length': res.headers.get('content-length')! } : {}),
    },
  });
});

/** Download a whole file space (or one folder in it) as a .zip, keeping the folder structure. */
apiRoutes.get('/files/archive', async (c) => {
  const pid = c.req.query('projectId');
  const projectId = pid && UUID_RE.test(pid) ? pid : null;
  const folder = (c.req.query('path') ?? '').replace(/^\/+|\/+$/g, '');
  const rows = await db
    .select()
    .from(schema.files)
    .where(and(projectId ? eq(schema.files.projectId, projectId) : isNull(schema.files.projectId), isNull(schema.files.deletedAt)));
  const picked = rows.filter((f) => !folder || f.path === folder || f.path.startsWith(`${folder}/`));
  if (!picked.length) throw new HttpError(404, 'no files here');
  const total = picked.reduce((n, f) => n + Number(f.size || 0), 0);
  if (total > 1_000_000_000) throw new HttpError(413, 'more than 1 GB — download a smaller folder');
  let label = 'General';
  if (projectId) {
    const [p] = await db.select({ name: schema.projects.name }).from(schema.projects).where(eq(schema.projects.id, projectId));
    label = p?.name ?? 'project';
  }
  const { getObject } = await import('../storage/storage.js');
  const { zipStream } = await import('../lib/zip.js');
  const seen = new Set<string>();
  const entries = picked.map((f) => {
    const rel = (folder ? f.path.slice(folder.length).replace(/^\//, '') : f.path) || '';
    let name = rel ? `${rel}/${f.name}` : f.name;
    for (let n = 2; seen.has(name); n++) name = rel ? `${rel}/${n}-${f.name}` : `${n}-${f.name}`;
    seen.add(name);
    return { name, modified: new Date(f.createdAt), data: async () => (await getObject(f.key, 200_000_000)).body };
  });
  const zipName = `${label}${folder ? `-${folder.replace(/\//g, '-')}` : ''}.zip`;
  return new Response(zipStream(entries), {
    headers: { 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(zipName)}` },
  });
});

apiRoutes.get('/files/:id/download', async (c) => {
  const id = idParam(c);
  const [f] = await db.select().from(schema.files).where(eq(schema.files.id, id));
  if (!f) throw new HttpError(404, 'file not found');
  let key = f.key;
  const version = c.req.query('version');
  if (version) {
    const [v] = await db.select().from(schema.fileVersions).where(and(eq(schema.fileVersions.fileId, id), eq(schema.fileVersions.version, Number(version))));
    if (!v) throw new HttpError(404, 'version not found');
    key = v.key;
  }
  const url = await presignGet(key, f.name);
  if (c.req.query('redirect') === '1') return c.redirect(url, 302);
  return c.json({ url });
});
apiRoutes.delete('/files/:id', async (c) => {
  const [f] = await db.select().from(schema.files).where(eq(schema.files.id, idParam(c)));
  if (!f || f.deletedAt) throw new HttpError(404, 'not found');
  await softDeleteFile(f);
  return c.json({ ok: true });
});

// ── folders (project directory tree) ─────────────────────────────────────────
function inProject(col: typeof schema.folders.projectId | typeof schema.files.projectId, projectId: string | null) {
  return projectId ? eq(col, projectId) : isNull(col);
}

apiRoutes.post('/folders', async (c) => {
  const b = await body(c, z.object({ name: z.string().min(1).max(200), projectId: zUuidOrNull, parentId: zUuidOrNull }));
  const name = normalizeFolderPath(b.name);
  if (!name || name.includes('/')) throw new HttpError(400, 'folder name must not contain "/"');
  let projectId = b.projectId ?? null;
  let path = name;
  if (b.parentId) {
    const [parent] = await db.select().from(schema.folders).where(eq(schema.folders.id, b.parentId));
    if (!parent) throw new HttpError(404, 'parent not found');
    projectId = parent.projectId;
    path = `${parent.path}/${name}`;
  }
  const [dupe] = await db.select({ id: schema.folders.id }).from(schema.folders).where(and(inProject(schema.folders.projectId, projectId), eq(schema.folders.path, path)));
  if (dupe) throw new HttpError(409, 'folder already exists');
  const [row] = await db.insert(schema.folders).values({ name, projectId, parentId: b.parentId ?? null, path }).returning();
  return c.json(row, 201);
});

async function listFolders(projectId: string | undefined) {
  const where = projectId && UUID_RE.test(projectId) ? eq(schema.folders.projectId, projectId) : isNull(schema.folders.projectId);
  return db.select().from(schema.folders).where(where).orderBy(asc(schema.folders.path));
}
apiRoutes.get('/folders', async (c) => c.json(await listFolders(c.req.query('projectId'))));
apiRoutes.get('/folders/tree', async (c) => {
  const rows = await listFolders(c.req.query('projectId'));
  const children = new Map<string | null, typeof rows>();
  for (const r of rows) {
    const key = r.parentId ?? null;
    if (!children.has(key)) children.set(key, []);
    children.get(key)!.push(r);
  }
  const build = (pid: string | null, depth = 0): unknown[] => (depth > 64 ? [] : (children.get(pid) ?? []).map((n) => ({ ...n, children: build(n.id, depth + 1) })));
  return c.json(build(null));
});

/** Rename: updates this folder, every descendant folder and every file below it — within the same project only. */
apiRoutes.patch('/folders/:id', async (c) => {
  const b = await body(c, z.object({ name: z.string().min(1).max(200) }));
  const [f] = await db.select().from(schema.folders).where(eq(schema.folders.id, idParam(c)));
  if (!f) throw new HttpError(404, 'not found');
  const name = normalizeFolderPath(b.name);
  if (!name || name.includes('/')) throw new HttpError(400, 'folder name must not contain "/"');
  const oldPath = f.path;
  const newPath = f.path.includes('/') ? `${f.path.slice(0, f.path.lastIndexOf('/'))}/${name}` : name;
  if (newPath === oldPath) return c.json(f);
  const prefix = escapeLike(oldPath) + '/%';
  const tail = sql`substr(path, ${oldPath.length + 1})`;
  await db.update(schema.folders).set({ name, path: newPath }).where(eq(schema.folders.id, f.id));
  await db
    .update(schema.folders)
    .set({ path: sql`${newPath} || ${tail}` })
    .where(and(inProject(schema.folders.projectId, f.projectId), sql`path LIKE ${prefix} ESCAPE '\\'`));
  await db
    .update(schema.files)
    .set({ path: sql`CASE WHEN path = ${oldPath} THEN ${newPath} ELSE ${newPath} || ${tail} END` })
    .where(and(inProject(schema.files.projectId, f.projectId), sql`(path = ${oldPath} OR path LIKE ${prefix} ESCAPE '\\')`));
  return c.json({ ...f, name, path: newPath });
});

/** Delete a folder, its sub-folders, and soft-delete the files inside (restorable). */
apiRoutes.delete('/folders/:id', async (c) => {
  const [f] = await db.select().from(schema.folders).where(eq(schema.folders.id, idParam(c)));
  if (!f) throw new HttpError(404, 'not found');
  const prefix = escapeLike(f.path) + '/%';
  const inside = await db
    .select()
    .from(schema.files)
    .where(and(inProject(schema.files.projectId, f.projectId), isNull(schema.files.deletedAt), sql`(path = ${f.path} OR path LIKE ${prefix} ESCAPE '\\')`));
  for (const file of inside) await softDeleteFile(file);
  await db
    .delete(schema.folders)
    .where(and(inProject(schema.folders.projectId, f.projectId), sql`(id = ${f.id} OR path LIKE ${prefix} ESCAPE '\\')`));
  return c.json({ ok: true, filesDeleted: inside.length });
});

// ── knowledge bases ──────────────────────────────────────────────────────────
const kbCreate = z.object({ name: z.string().min(1).max(200).default('KB'), projectId: zUuidOrNull, embeddingDim: z.number().int().positive().max(16000).optional() });
const listKbs = async (c: Context) => {
  const projectId = c.req.query('projectId');
  const where = projectId && UUID_RE.test(projectId) ? eq(schema.knowledgeBases.projectId, projectId) : undefined;
  const rows = await db
    .select({
      id: schema.knowledgeBases.id,
      name: schema.knowledgeBases.name,
      projectId: schema.knowledgeBases.projectId,
      embeddingDim: schema.knowledgeBases.embeddingDim,
      createdAt: schema.knowledgeBases.createdAt,
      chunkCount: sql<number>`(SELECT count(*)::int FROM knowledge_chunks k WHERE k.kb_id = ${schema.knowledgeBases.id})`,
    })
    .from(schema.knowledgeBases)
    .where(where)
    .orderBy(asc(schema.knowledgeBases.name));
  return c.json(rows);
};
const createKb = async (c: Context) => {
  const b = await body(c, kbCreate);
  const [row] = await db.insert(schema.knowledgeBases).values({ name: b.name, projectId: b.projectId ?? null, embeddingDim: b.embeddingDim ?? 1536 }).returning();
  return c.json(row, 201);
};
apiRoutes.get('/knowledge-bases', listKbs);
apiRoutes.get('/kb', listKbs);
apiRoutes.post('/knowledge-bases', createKb);
apiRoutes.post('/kb', createKb);
apiRoutes.delete('/kb/:id', async (c) => {
  await db.delete(schema.knowledgeBases).where(eq(schema.knowledgeBases.id, idParam(c)));
  return c.json({ ok: true });
});
apiRoutes.delete('/knowledge-bases/:id', async (c) => {
  await db.delete(schema.knowledgeBases).where(eq(schema.knowledgeBases.id, idParam(c)));
  return c.json({ ok: true });
});

/** Ingest pre-chunked content ({ chunks }) or raw text ({ sourceName, text }) which is chunked server-side. */
const ingest = async (c: Context) => {
  const kbId = idParam(c);
  const [kb] = await db.select({ id: schema.knowledgeBases.id, projectId: schema.knowledgeBases.projectId }).from(schema.knowledgeBases).where(eq(schema.knowledgeBases.id, kbId));
  if (!kb) throw new HttpError(404, 'knowledge base not found');
  const b = await body(
    c,
    z.object({
      chunks: z.array(z.object({ sourceName: z.string().max(500).default('untitled'), content: z.string().min(1).max(100_000), chunkIndex: z.number().int().optional(), tokens: z.number().int().optional() })).max(5000).optional(),
      sourceName: z.string().max(500).optional(),
      text: z.string().max(20_000_000).optional(),
      /** ingest a text, PDF or Word file from the knowledge base's own file space */
      fileId: zUuidOrNull,
    }),
  );
  if (b.fileId) {
    const [f] = await db.select().from(schema.files).where(and(eq(schema.files.id, b.fileId), isNull(schema.files.deletedAt)));
    if (!f) throw new HttpError(404, 'file not found');
    if ((f.projectId ?? null) !== (kb.projectId ?? null)) throw new HttpError(403, "file is not in this knowledge base's file space");
    const { getObject } = await import('../storage/storage.js');
    const { extractableKind, extractText, MAX_EXTRACT_INPUT_BYTES } = await import('../files/extract.js');
    const kind = extractableKind(f.mime, f.name);
    if (kind) {
      // PDF / Word: index the document's text.
      if (Number(f.size) > MAX_EXTRACT_INPUT_BYTES) throw new HttpError(413, `file is larger than ${Math.round(MAX_EXTRACT_INPUT_BYTES / 1_000_000)} MB`);
      const { body: bytes } = await getObject(f.key, MAX_EXTRACT_INPUT_BYTES);
      let r;
      try {
        r = await extractText(bytes, kind, 20_000_000);
      } catch (e) {
        throw new HttpError(422, `could not read ${f.name}: ${(e as Error).message}`);
      }
      if (!r.text) throw new HttpError(422, `no text found in ${f.name} (scanned or image-only document?)`);
      b.text = r.text;
    } else {
      const { body: bytes } = await getObject(f.key, 20_000_000);
      const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
      if (/\u0000/.test(text.slice(0, 4000))) throw new HttpError(422, 'only text, PDF and Word (.docx) files can be added (txt, md, csv, json, html, code, pdf, docx…)');
      b.text = text;
    }
    b.sourceName = b.sourceName || (f.path ? `${f.path}/${f.name}` : f.name);
  }
  const chunks = b.chunks ?? (b.text ? chunkText(b.text).map((content, i) => ({ sourceName: b.sourceName ?? 'untitled', content, chunkIndex: i })) : []);
  if (!chunks.length) throw new HttpError(400, 'chunks or text required');
  return c.json(await ingestChunks(kbId, chunks), 201);
};
apiRoutes.post('/knowledge-bases/:id/ingest', ingest);
apiRoutes.post('/kb/:id/ingest', ingest);

apiRoutes.get('/kb/search', async (c) => {
  const query = c.req.query('query') ?? '';
  const kbId = c.req.query('kbId') ?? '';
  if (!query || !UUID_RE.test(kbId)) return c.json([]);
  const { hybridSearch } = await import('../tools/kb.js');
  const results = await hybridSearch({ kbId, query, topK: Math.min(Number(c.req.query('topK')) || 6, 20) });
  return c.json(results.map((r) => ({ chunk: { id: r.id, content: r.content, score: r.score }, source: r.sourceName })));
});

// ── memory ───────────────────────────────────────────────────────────────────
const listMemories = async (c: Context) => {
  const scope = c.req.query('scope') ?? 'global';
  const projectId = c.req.query('projectId');
  const conds = [eq(schema.memories.scope, scope)];
  if (projectId && UUID_RE.test(projectId)) conds.push(eq(schema.memories.projectId, projectId));
  const rows = await db
    .select({
      id: schema.memories.id,
      scope: schema.memories.scope,
      projectId: schema.memories.projectId,
      conversationId: schema.memories.conversationId,
      content: schema.memories.content,
      hasEmbedding: sql<boolean>`${schema.memories.embedding} IS NOT NULL`,
      lastRecalledAt: schema.memories.lastRecalledAt,
      createdAt: schema.memories.createdAt,
      updatedAt: schema.memories.updatedAt,
    })
    .from(schema.memories)
    .where(and(...conds))
    .orderBy(desc(schema.memories.createdAt))
    .limit(500);
  return c.json(rows);
};
apiRoutes.get('/memory', listMemories);
apiRoutes.get('/memories', listMemories);
apiRoutes.post('/memories', async (c) => {
  const b = await body(c, z.object({ content: z.string().min(1).max(20_000), scope: z.enum(['global', 'project', 'conversation']).default('global'), projectId: zUuidOrNull, conversationId: zUuidOrNull }));
  try {
    const row = await saveMemory(b.content, b.scope, { projectId: b.projectId ?? null, conversationId: b.conversationId ?? null });
    return c.json({ ...row, embedding: undefined, hasEmbedding: !!row.embedding }, 201);
  } catch (e) {
    throw new HttpError(400, (e as Error).message);
  }
});
apiRoutes.delete('/memories/:id', async (c) => {
  await db.delete(schema.memories).where(eq(schema.memories.id, idParam(c)));
  return c.json({ ok: true });
});

// ── skills ───────────────────────────────────────────────────────────────────
apiRoutes.get('/skills', async (c) =>
  c.json(
    await db
      .select({ id: schema.skills.id, name: schema.skills.name, description: schema.skills.description, agentIds: schema.skills.agentIds, models: schema.skills.models, updatedAt: schema.skills.updatedAt })
      .from(schema.skills)
      .orderBy(asc(schema.skills.name)),
  ),
);
apiRoutes.get('/skills/:name', async (c) => {
  const [skill] = await db.select().from(schema.skills).where(eq(schema.skills.name, c.req.param('name')));
  if (!skill) throw new HttpError(404, 'skill not found');
  return c.json({ name: skill.name, description: skill.description, skillMd: skill.skillMd, agentIds: skill.agentIds, models: skill.models, files: Object.keys((skill.files ?? {}) as object) });
});
const saveSkill = async (c: Context) => {
  const b = await body(
    c,
    z.object({
      name: z.string().min(1).max(64),
      skillMd: z.string().max(500_000).optional(),
      description: z.string().max(2000).optional(),
      files: z.unknown().optional(),
      agentIds: z.array(z.string().uuid()).max(200).optional(),
      models: z.array(z.string().min(1).max(200)).max(200).optional(),
    }),
  );
  try {
    const name = validateSkillName(b.name);
    const md = b.skillMd ?? `---\nname: ${name}\ndescription: ${JSON.stringify(b.description ?? '')}\n---\n`;
    const files = b.files === undefined ? undefined : validateSkillFiles(b.files);
    await upsertSkill(name, md, files, { agentIds: b.agentIds, models: b.models });
    return c.json({ ok: true, name });
  } catch (e) {
    throw new HttpError(400, (e as Error).message);
  }
};
apiRoutes.put('/skills', saveSkill);
apiRoutes.post('/skills', saveSkill);
apiRoutes.delete('/skills/:name', async (c) => {
  await db.delete(schema.skills).where(eq(schema.skills.name, c.req.param('name')));
  return c.json({ ok: true });
});
apiRoutes.get('/skills/:name/SKILL.md', async (c) => {
  const [skill] = await db.select().from(schema.skills).where(eq(schema.skills.name, c.req.param('name')));
  if (!skill) throw new HttpError(404, 'skill not found');
  return c.text(skill.skillMd, 200, { 'Content-Type': 'text/markdown; charset=utf-8' });
});

// ── MCP (client side: remote servers) ────────────────────────────────────────
const mcpCreate = z.object({
  name: z.string().min(1).max(100),
  transport: z.enum(['http']).default('http'),
  url: z.string().url().max(2000),
  headersSecretId: zUuidOrNull,
  /** Token typed in the UI: saved encrypted in the Secrets Vault on the server and attached to this server. */
  token: z.string().max(10_000).optional(),
  /** 'token' = static header token (default) | 'oauth' = OAuth 2.1 sign-in */
  authType: z.enum(['token', 'oauth']).optional(),
  enabled: z.boolean().optional(),
});

/** Save a typed MCP token in the vault (bound to the server's host) and return its id. */
async function saveMcpToken(name: string, url: string, token: string): Promise<string> {
  const host = new URL(url).hostname;
  const sec = await createSecret({ name: `mcp-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40)}-${Date.now().toString(36)}`, kind: 'mcp', value: token, allowedDomains: [host] });
  return sec.id;
}

/** Delete a token Aegis created for an MCP server (kind 'mcp'); tokens the owner made by hand are kept. */
async function dropMcpToken(id: string | null | undefined): Promise<void> {
  if (!id) return;
  const [row] = await db.select({ kind: schema.secrets.kind }).from(schema.secrets).where(eq(schema.secrets.id, id));
  if (row?.kind === 'mcp') await deleteSecret(id);
}

/** A server row for the UI: never the token, only whether one is saved and still in the vault. */
async function mcpView(rows: (typeof schema.mcpServers.$inferSelect)[]) {
  const ids = rows.map((r) => r.headersSecretId).filter(Boolean) as string[];
  const found = ids.length ? new Set((await db.select({ id: schema.secrets.id }).from(schema.secrets).where(inArray(schema.secrets.id, ids))).map((r) => r.id)) : new Set<string>();
  const oauthIds = rows.map((r) => r.oauthSecretId).filter(Boolean) as string[];
  const oauthFound = oauthIds.length ? new Set((await db.select({ id: schema.secrets.id }).from(schema.secrets).where(inArray(schema.secrets.id, oauthIds))).map((r) => r.id)) : new Set<string>();
  return rows.map((r) => ({
    ...r,
    hasToken: !!r.headersSecretId && found.has(r.headersSecretId),
    tokenMissing: !!r.headersSecretId && !found.has(r.headersSecretId),
    /** OAuth: signed in (tokens saved in the vault) */
    oauthConnected: !!r.oauthSecretId && oauthFound.has(r.oauthSecretId),
  }));
}

const createMcp = async (c: Context) => {
  const b = await body(c, mcpCreate);
  const token = b.token?.trim();
  const headersSecretId = token ? await saveMcpToken(b.name, b.url, token) : (b.headersSecretId ?? null);
  const [row] = await db
    .insert(schema.mcpServers)
    .values({ name: b.name, transport: b.transport, url: b.url, headersSecretId, authType: b.authType ?? 'token', enabled: b.enabled ?? true })
    .returning();
  invalidateMcpToolCache();
  return c.json((await mcpView([row]))[0], 201);
};
const deleteMcp = async (c: Context) => {
  const [row] = await db.delete(schema.mcpServers).where(eq(schema.mcpServers.id, idParam(c))).returning();
  await dropMcpToken(row?.headersSecretId);
  await dropOAuthSecret(row?.oauthSecretId);
  invalidateMcpToolCache();
  return c.json({ ok: true });
};
apiRoutes.get('/mcp', async (c) => c.json(await mcpView(await db.select().from(schema.mcpServers).orderBy(asc(schema.mcpServers.name)))));
apiRoutes.get('/mcp/servers', async (c) => c.json(await listMcpServers()));
apiRoutes.post('/mcp', createMcp);
apiRoutes.post('/mcp/servers', createMcp);
apiRoutes.delete('/mcp/:id', deleteMcp);
apiRoutes.delete('/mcp/servers/:id', deleteMcp);
apiRoutes.patch('/mcp/servers/:id', async (c) => {
  const { token: rawToken, ...b } = await body(c, mcpCreate.partial());
  const [cur] = await db.select().from(schema.mcpServers).where(eq(schema.mcpServers.id, idParam(c)));
  if (!cur) throw new HttpError(404, 'not found');
  const url = b.url ?? cur.url;
  if (rawToken !== undefined) {
    // New token typed (or '' to remove it): replace the saved one.
    const token = rawToken.trim();
    await dropMcpToken(cur.headersSecretId);
    b.headersSecretId = token ? await saveMcpToken(b.name ?? cur.name, url, token) : null;
    // Saving a token switches the server to header-token mode.
    if (token && b.authType === undefined) b.authType = 'token';
  } else if (b.url && b.headersSecretId === undefined && new URL(cur.url).host !== new URL(b.url).host) {
    // A token is attached to the server's host: moving the server to another host drops it.
    await dropMcpToken(cur.headersSecretId);
    b.headersSecretId = null;
  }
  // OAuth tokens are issued for one resource (the server URL): a new URL needs a new sign-in.
  const urlChanged = !!b.url && b.url !== cur.url;
  if (urlChanged && cur.oauthSecretId) await dropOAuthSecret(cur.oauthSecretId);
  const [row] = await db
    .update(schema.mcpServers)
    .set({ ...b, ...(urlChanged && cur.oauthSecretId ? { oauthSecretId: null } : {}) })
    .where(eq(schema.mcpServers.id, idParam(c)))
    .returning();
  invalidateMcpToolCache();
  return c.json((await mcpView([row]))[0]);
});
/**
 * Start an OAuth 2.1 sign-in for a remote MCP server (owner session only).
 * Body: { redirectUri?, returnTo?, clientId?, clientSecret? }. redirectUri is
 * this API's /api/mcp/oauth/callback as the browser reaches it; returnTo is the
 * web app's origin (must be the request's Origin). Answers { authorizationUrl }
 * for the browser to open.
 */
apiRoutes.post('/mcp/servers/:id/oauth/start', async (c) => {
  if (c.get('authVia' as never) !== 'session') throw new HttpError(403, 'only available from the web UI');
  const b = await body(
    c,
    z.object({
      redirectUri: z.string().url().max(2000).optional(),
      returnTo: z.string().url().max(2000).optional(),
      clientId: z.string().trim().min(1).max(500).optional(),
      clientSecret: z.string().max(2000).optional(),
    }),
  );
  const [server] = await db.select().from(schema.mcpServers).where(eq(schema.mcpServers.id, idParam(c)));
  if (!server) throw new HttpError(404, 'not found');
  const reqUrl = new URL(c.req.url);
  const proto = c.req.header('x-forwarded-proto')?.split(',')[0]?.trim() || reqUrl.protocol.replace(':', '');
  const host = c.req.header('x-forwarded-host')?.split(',')[0]?.trim() || c.req.header('host') || reqUrl.host;
  const redirectUri = b.redirectUri ?? `${proto}://${host}${CALLBACK_PATH}`;
  const ru = new URL(redirectUri);
  if (!/^https?:$/.test(ru.protocol) || !ru.pathname.endsWith(CALLBACK_PATH) || ru.search || ru.hash) throw new HttpError(400, `redirectUri must be this server's ${CALLBACK_PATH}`);
  const origin = c.req.header('origin');
  const returnTo = b.returnTo ? new URL(b.returnTo).origin : (origin ?? ru.origin);
  if (b.returnTo && returnTo !== origin) throw new HttpError(400, 'returnTo must be the origin of the web app making the request');
  try {
    const r = await startOAuth(server, { redirectUri: ru.toString(), returnTo, clientId: b.clientId, clientSecret: b.clientSecret || undefined });
    if (server.authType !== 'oauth') await db.update(schema.mcpServers).set({ authType: 'oauth' }).where(eq(schema.mcpServers.id, server.id));
    return c.json({ ...r, redirectUri: ru.toString() });
  } catch (e) {
    throw new HttpError(502, (e as Error).message);
  }
});

/** Sign out of an OAuth MCP server: forget its client and tokens. */
apiRoutes.delete('/mcp/servers/:id/oauth', async (c) => {
  const [server] = await db.select().from(schema.mcpServers).where(eq(schema.mcpServers.id, idParam(c)));
  if (!server) throw new HttpError(404, 'not found');
  await dropOAuthSecret(server.oauthSecretId);
  const [row] = await db.update(schema.mcpServers).set({ oauthSecretId: null }).where(eq(schema.mcpServers.id, server.id)).returning();
  invalidateMcpToolCache();
  return c.json((await mcpView([row]))[0]);
});

apiRoutes.get('/mcp/servers/:id/tools', async (c) => {
  const server = await getMcpServer(idParam(c));
  if (!server) throw new HttpError(404, 'not found');
  try {
    return c.json(await mcpListTools(server));
  } catch (e) {
    throw new HttpError(502, (e as Error).message);
  }
});
/** Manual tool call from the UI (owner session only: a direct human action, not a model action). */
apiRoutes.post('/mcp/call', async (c) => {
  if (c.get('authVia' as never) !== 'session') throw new HttpError(403, 'only available from the web UI');
  const b = await body(c, z.object({ serverId: zUuid, name: z.string().min(1).max(200), arguments: z.record(z.string(), z.unknown()).default({}) }));
  const server = await getMcpServer(b.serverId);
  if (!server) throw new HttpError(404, 'server not found');
  try {
    return c.json(await mcpCallTool(server, b.name, b.arguments));
  } catch (e) {
    throw new HttpError(502, (e as Error).message);
  }
});

// ── console: agents / tasks / group chats ───────────────────────────────────
const agentFields = z.object({
  name: z.string().min(1).max(100),
  projectId: zUuidOrNull,
  instructions: z.string().max(100_000).default(''),
  model: z.string().max(200).nullable().optional(),
  permissionMode: zMode.default('smart'),
  enabled: z.boolean().optional(),
  temperature: z.number().min(0).max(2).nullable().optional(),
  topP: z.number().gt(0).max(1).nullable().optional(),
  maxTokens: z.number().int().min(1).max(1_000_000).nullable().optional(),
  tools: z.array(z.string().min(1).max(100)).max(500).optional(),
});
/** Every tool the assistant can use, with how smart mode treats it and the owner's override. */
apiRoutes.get('/tools', async (c) => {
  const { allTools, toolPolicies, defaultSmartBehaviour, isReadonlyTool } = await import('../tools/registry.js');
  const policy = await toolPolicies();
  const list = (await allTools()).map((t) => ({
    name: t.name,
    description: t.description,
    source: t.name.startsWith('mcp__') ? 'mcp' : 'builtin',
    readonly: isReadonlyTool(t),
    smart: defaultSmartBehaviour(t),
    policy: policy[t.name] ?? 'default',
  }));
  return c.json(list.sort((a, b) => a.source.localeCompare(b.source) || a.name.localeCompare(b.name)));
});
apiRoutes.put('/tools/policy', async (c) => {
  const b = await body(c, z.record(z.string().min(1).max(100), z.enum(['default', 'auto', 'ask', 'off'])));
  const { getSetting, setSetting } = await import('../settings/store.js');
  const cur = ((await getSetting<Record<string, string>>('tool_policy').catch(() => undefined)) ?? {}) as Record<string, string>;
  for (const [k, v] of Object.entries(b)) {
    if (v === 'default') delete cur[k];
    else cur[k] = v;
  }
  await setSetting('tool_policy', cur);
  const { clearToolPolicyCache } = await import('../tools/registry.js');
  clearToolPolicyCache();
  return c.json(cur);
});

apiRoutes.post('/agents/restore-builtins', async (c) => {
  const { restoreBuiltinAgents } = await import('../console/presets.js');
  return c.json({ added: await restoreBuiltinAgents() });
});
apiRoutes.get('/agents', async (c) => {
  const { ensureBuiltinAgents } = await import('../console/presets.js');
  await ensureBuiltinAgents();
  const rows = await listAgents();
  return c.json({ items: rows, total: rows.length });
});
apiRoutes.post('/agents', async (c) => {
  const b = await body(c, agentFields);
  return c.json(await createAgent({ ...b, projectId: b.projectId ?? null, model: b.model ?? null }), 201);
});
apiRoutes.patch('/agents/:id', async (c) => {
  const b = await body(c, agentFields.partial());
  const [row] = await db.update(schema.agents).set(b).where(eq(schema.agents.id, idParam(c))).returning();
  if (!row) throw new HttpError(404, 'not found');
  return c.json(row);
});
apiRoutes.delete('/agents/:id', async (c) => {
  await db.delete(schema.agents).where(eq(schema.agents.id, idParam(c)));
  return c.json({ ok: true });
});

apiRoutes.post('/tasks', async (c) => {
  const b = await body(
    c,
    z.object({
      agentId: zUuid,
      description: z.string().min(1).max(100_000),
      projectId: zUuidOrNull,
      priority: z.number().int().min(-1000).max(1000).optional(),
      dependsOn: z.array(zUuid).max(100).optional(),
      concurrencyGroup: z.string().max(100).optional(),
    }),
  );
  const [agent] = await db.select({ id: schema.agents.id }).from(schema.agents).where(eq(schema.agents.id, b.agentId));
  if (!agent) throw new HttpError(404, 'agent not found');
  const id = await dispatchTask(b);
  return c.json({ id }, 201);
});
apiRoutes.get('/tasks', async (c) => {
  const limit = Math.min(Number(c.req.query('limit')) || 100, 500);
  const rows = await db.select().from(schema.tasks).orderBy(desc(schema.tasks.createdAt)).limit(limit);
  const [{ n }] = rowsOf<{ n: number }>(await db.execute(sql`SELECT count(*)::int AS n FROM tasks`));
  return c.json({ items: rows, total: n });
});
/** Run queued tasks now (otherwise the scheduler tick / cron picks them up). */
apiRoutes.post('/tasks/run', async (c) => c.json({ ran: await runPendingTasks(3) }));
apiRoutes.post('/tasks/:id/cancel', async (c) => {
  const [row] = await db
    .update(schema.tasks)
    .set({ status: 'cancelled', finishedAt: new Date(), leaseToken: null })
    .where(and(eq(schema.tasks.id, idParam(c)), inArray(schema.tasks.status, ['pending', 'running'])))
    .returning();
  if (!row) throw new HttpError(404, 'no pending task with that id');
  return c.json(row);
});

apiRoutes.get('/group-chats', async (c) => c.json(await db.select().from(schema.groupChats).orderBy(desc(schema.groupChats.createdAt))));
apiRoutes.post('/group-chats', async (c) => {
  const b = await body(c, z.object({ name: z.string().min(1).max(200), mode: z.enum(['round_robin', 'moderator', 'mention']).default('round_robin'), agentIds: z.array(zUuid).max(50).default([]), moderatedBy: zUuidOrNull }));
  return c.json(await createGroupChat(b), 201);
});
apiRoutes.get('/group-chats/:id/messages', async (c) => c.json(await listGroupMessages(idParam(c))));
apiRoutes.post('/group-chats/:id/messages', async (c) => {
  const b = await body(c, z.object({ content: z.string().min(1).max(100_000) }));
  const mentions = await resolveMentions(idParam(c), b.content);
  return c.json(await addGroupMessage(idParam(c), b.content, 'user', undefined, mentions), 201);
});
apiRoutes.get('/group-chats/:id/next', async (c) => c.json({ agentId: await nextSpeaker(idParam(c)) }));
/** Let the next agent speak (round robin / moderator / @mention). */
apiRoutes.post('/group-chats/:id/step', async (c) => c.json(await groupChatStep(idParam(c))));

// ── approvals (tool approvals + ask_user questions) ──────────────────────────
apiRoutes.get('/approvals', async (c) => {
  const rows = await listPendingApprovals();
  return c.json({ items: rows, total: rows.length });
});
apiRoutes.get('/approvals/pending', async (c) => c.json(await listPendingApprovals()));
apiRoutes.post('/approvals/:id/decide', async (c) => {
  const b = await body(c, z.object({ decision: z.enum(['approve', 'deny']), answer: z.string().max(20_000).optional() }));
  const row = await decideApproval(idParam(c), b.decision, b.answer);
  if (!row) throw new HttpError(404, 'approval not found or already decided');
  return c.json(row);
});

// ── schedules ────────────────────────────────────────────────────────────────
const scheduleBody = z.object({
  name: z.string().min(1).max(200).default('schedule'),
  kind: z.enum(['once', 'interval', 'daily', 'weekly', 'cron']).default('once'),
  tz: z.string().max(100).default('UTC'),
  atTime: z.string().datetime({ offset: true }).optional(),
  intervalMinutes: z.number().int().min(1).max(527_040).optional(),
  hour: z.number().int().min(0).max(23).optional(),
  minute: z.number().int().min(0).max(59).optional(),
  weekday: z.number().int().min(0).max(6).optional(),
  cronExpr: z.string().max(200).optional(),
  payload: z.object({ prompt: z.string().max(100_000).optional(), agentId: zUuidOrNull, projectId: zUuidOrNull, conversationId: zUuidOrNull }).passthrough().default({}),
  enabled: z.boolean().default(true),
});

function toRule(b: z.infer<typeof scheduleBody>): CronRule {
  return {
    kind: b.kind,
    tz: b.tz,
    atTime: b.atTime ? new Date(b.atTime) : undefined,
    intervalMinutes: b.kind === 'interval' ? (b.intervalMinutes ?? 60) : undefined,
    hour: b.kind === 'daily' || b.kind === 'weekly' ? (b.hour ?? 0) : undefined,
    minute: b.minute ?? 0,
    weekday: b.kind === 'weekly' ? (b.weekday ?? 0) : undefined,
    cronExpr: b.kind === 'cron' ? b.cronExpr : undefined,
  };
}

function nextOrThrow(rule: CronRule): Date | null {
  try {
    validateRule(rule);
    return computeNextRun(rule, new Date());
  } catch (e) {
    throw new HttpError(400, `invalid schedule: ${(e as Error).message}`);
  }
}

apiRoutes.get('/schedules', async (c) => c.json(await db.select().from(schema.schedules).orderBy(asc(schema.schedules.nextRunAt))));
apiRoutes.post('/schedules', async (c) => {
  const b = await body(c, scheduleBody);
  const rule = toRule(b);
  const next = nextOrThrow(rule);
  if (!next && b.kind === 'once') throw new HttpError(400, 'atTime is in the past');
  const [row] = await db
    .insert(schema.schedules)
    .values({ name: b.name, kind: rule.kind, tz: rule.tz, atTime: rule.atTime, intervalMinutes: rule.intervalMinutes, hour: rule.hour, minute: rule.minute ?? 0, weekday: rule.weekday, cronExpr: rule.cronExpr, payload: b.payload, nextRunAt: next, enabled: b.enabled })
    .returning();
  return c.json(row, 201);
});
apiRoutes.put('/schedules/:id', async (c) => {
  const id = idParam(c);
  const [cur] = await db.select().from(schema.schedules).where(eq(schema.schedules.id, id));
  if (!cur) throw new HttpError(404, 'not found');
  const raw = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  const merged = scheduleBody.parse({
    name: cur.name,
    kind: cur.kind,
    tz: cur.tz,
    atTime: cur.atTime?.toISOString(),
    intervalMinutes: cur.intervalMinutes ?? undefined,
    hour: cur.hour ?? undefined,
    minute: cur.minute,
    weekday: cur.weekday ?? undefined,
    cronExpr: cur.cronExpr ?? undefined,
    payload: cur.payload ?? {},
    enabled: cur.enabled,
    ...raw,
  });
  const rule = toRule(merged);
  const next = merged.enabled ? nextOrThrow(rule) : cur.nextRunAt;
  const [row] = await db
    .update(schema.schedules)
    .set({ name: merged.name, kind: rule.kind, tz: rule.tz, atTime: rule.atTime ?? null, intervalMinutes: rule.intervalMinutes ?? null, hour: rule.hour ?? null, minute: rule.minute ?? 0, weekday: rule.weekday ?? null, cronExpr: rule.cronExpr ?? null, payload: merged.payload, enabled: merged.enabled && next !== null, nextRunAt: next })
    .where(eq(schema.schedules.id, id))
    .returning();
  return c.json(row);
});
apiRoutes.delete('/schedules/:id', async (c) => {
  await db.delete(schema.schedules).where(eq(schema.schedules.id, idParam(c)));
  return c.json({ ok: true });
});
apiRoutes.get('/schedules/:id/runs', async (c) =>
  c.json(await db.select().from(schema.jobRuns).where(eq(schema.jobRuns.scheduleId, idParam(c))).orderBy(desc(schema.jobRuns.startedAt)).limit(50)),
);

// ── usage & caps ─────────────────────────────────────────────────────────────
apiRoutes.get('/usage', async (c) => {
  const summary = await getUsageSummary();
  const status = await isOverCap();
  return c.json({ ...summary, today: status.spent.daily, month: status.spent.monthly, warnings: status.warnings, overCap: status.over });
});
/** Price in effect (USD per 1M tokens) for each model the owner enabled, and whether it was set by the owner. */
apiRoutes.get('/usage/prices', async (c) => {
  const { getProviders } = await import('../settings/providers.js');
  const list = ((await getProviders('chat')) as any[]).filter((p) => p.enabled);
  const models = [...new Set(list.flatMap((p) => (p.models?.length ? p.models : p.model ? [p.model] : [])))] as string[];
  return c.json(await effectivePrices(models));
});
apiRoutes.get('/usage/caps', async (c) => c.json({ caps: await getSpendCaps(), status: await isOverCap() }));
apiRoutes.post('/usage/caps', async (c) => {
  const b = await body(c, z.object({ scope: z.enum(['daily', 'monthly']), limitUsd: z.union([z.string(), z.number()]), warningPct: z.number().int().min(1).max(100).optional() }));
  try {
    return c.json(await setSpendCap(b.scope, String(b.limitUsd), b.warningPct ?? 80));
  } catch (e) {
    throw new HttpError(400, (e as Error).message);
  }
});
apiRoutes.get('/spend-caps', async (c) => {
  const caps = await getSpendCaps();
  const by = Object.fromEntries(caps.map((cap) => [cap.scope, cap]));
  return c.json({
    daily: by.daily ? Number(by.daily.limitUsd) : '',
    monthly: by.monthly ? Number(by.monthly.limitUsd) : '',
    warningPct: by.daily?.warningPct ?? by.monthly?.warningPct ?? 80,
  });
});
apiRoutes.put('/spend-caps', async (c) => {
  const b = await body(c, z.object({ daily: z.union([z.string(), z.number()]).nullable().optional(), monthly: z.union([z.string(), z.number()]).nullable().optional(), warningPct: z.number().int().min(1).max(100).optional() }));
  for (const scope of ['daily', 'monthly'] as const) {
    const v = b[scope];
    if (v === undefined) continue;
    if (v === null || v === '') await clearSpendCap(scope);
    else {
      try {
        await setSpendCap(scope, String(v), b.warningPct ?? 80);
      } catch (e) {
        throw new HttpError(400, (e as Error).message);
      }
    }
  }
  return c.json({ ok: true });
});

// ── vault ────────────────────────────────────────────────────────────────────
const secretBody = z.object({
  name: z.string().min(1).max(200),
  kind: z.string().max(100).optional(),
  value: z.string().min(1).max(100_000),
  allowedDomains: z.union([z.string(), z.array(z.string())]).optional(),
});
apiRoutes.get('/secrets', async (c) => c.json(await listSecrets()));
apiRoutes.post('/secrets', async (c) => {
  const b = await body(c, secretBody);
  try {
    return c.json(await createSecret({ ...b, allowedDomains: normalizeDomains(b.allowedDomains ?? []) }), 201);
  } catch (e) {
    throw new HttpError(/unique|duplicate/i.test((e as Error).message) ? 409 : 400, (e as Error).message);
  }
});
apiRoutes.patch('/secrets/:id', async (c) => {
  const b = await body(c, secretBody.partial());
  const secret = await updateSecret(idParam(c), { ...b, allowedDomains: b.allowedDomains === undefined ? undefined : normalizeDomains(b.allowedDomains) });
  if (!secret) throw new HttpError(404, 'not found');
  return c.json(secret);
});
apiRoutes.delete('/secrets/:id', async (c) => {
  if (!(await deleteSecret(idParam(c)))) throw new HttpError(404, 'not found');
  return c.json({ ok: true });
});

// ── API tokens (Bearer auth for MCP / A2A / scripts) ─────────────────────────
apiRoutes.get('/tokens', async (c) =>
  c.json(await db.select({ id: schema.apiTokens.id, name: schema.apiTokens.name, prefix: schema.apiTokens.prefix, lastUsedAt: schema.apiTokens.lastUsedAt, createdAt: schema.apiTokens.createdAt }).from(schema.apiTokens).orderBy(desc(schema.apiTokens.createdAt))),
);
apiRoutes.post('/tokens', async (c) => {
  if (c.get('authVia' as never) !== 'session') throw new HttpError(403, 'tokens can only be created from the web UI');
  const b = await body(c, z.object({ name: z.string().min(1).max(100) }));
  const token = `aeg_${randomToken(32)}`;
  const [row] = await db.insert(schema.apiTokens).values({ name: b.name, tokenHash: await sha256Hex(token), prefix: token.slice(0, 10) }).returning();
  // The plaintext token is shown exactly once.
  return c.json({ id: row.id, name: row.name, prefix: row.prefix, token }, 201);
});
apiRoutes.delete('/tokens/:id', async (c) => {
  await db.delete(schema.apiTokens).where(eq(schema.apiTokens.id, idParam(c)));
  return c.json({ ok: true });
});

// ── backup/restore ───────────────────────────────────────────────────────────
const doBackup = async (c: Context) => c.json({ ...(await createBackup()), ok: true });
const doRestore = async (c: Context) => {
  const b = await body(c, z.object({ confirm: z.literal(true, { error: 'pass {"confirm": true}: restore replaces all current data' }) }));
  void b;
  try {
    return c.json({ ok: true, ...(await restoreBackup(idParam(c))) });
  } catch (e) {
    throw new HttpError(422, (e as Error).message);
  }
};
apiRoutes.get('/backup', async (c) => c.json(await listBackups()));
apiRoutes.get('/backups', async (c) => c.json(await listBackups()));
apiRoutes.post('/backup', doBackup);
apiRoutes.post('/backups', doBackup);
apiRoutes.post('/backup/:id/restore', doRestore);
apiRoutes.post('/backups/:id/restore', doRestore);
/** Streams the backup file (owner session only; it contains all data, secrets stay encrypted). */
apiRoutes.get('/backups/:id/download', async (c) => {
  if (c.get('authVia' as never) !== 'session') throw new HttpError(403, 'only available from the web UI');
  const [backup] = await db.select().from(schema.backups).where(eq(schema.backups.id, idParam(c)));
  if (!backup) throw new HttpError(404, 'not found');
  const res = await getObjectStream(backup.s3Key);
  if (!res.ok || !res.body) throw new HttpError(502, 'download failed');
  return new Response(res.body, {
    headers: { 'Content-Type': 'application/json', 'Content-Disposition': `attachment; filename="${backup.s3Key.split('/').pop()}"` },
  });
});

// ── status ───────────────────────────────────────────────────────────────────
const COUNT_TABLES = ['conversations', 'projects', 'files', 'knowledge_chunks', 'memories', 'skills', 'schedules', 'secrets', 'agents', 'tasks'] as const;
const status = async (c: Context) => {
  let dbOk = true;
  const counts: Record<string, number> = {};
  try {
    const [row] = rowsOf<Record<string, number>>(
      await db.execute(sql.raw(`SELECT ${COUNT_TABLES.map((t) => `(SELECT count(*)::int FROM ${t}) AS ${t}`).join(', ')}`)),
    );
    for (const t of COUNT_TABLES) counts[t] = Number(row?.[t] ?? 0);
  } catch {
    dbOk = false;
  }
  const [pending] = dbOk ? rowsOf<{ n: number }>(await db.execute(sql`SELECT count(*)::int AS n FROM approvals WHERE status = 'pending'`)) : [{ n: 0 }];
  return c.json({ ok: dbOk, db: dbOk ? 'ok' : 'error', counts, pendingApprovals: pending?.n ?? 0, ...VERSION_INFO() });
};
apiRoutes.get('/status', status);
apiRoutes.get('/panel/status', status);

// ── provider configuration (chat / embedding / rerank) ───────────────────────
const providerItem = z
  .object({
    id: z.string().min(1).max(100),
    kind: z.enum(['chat', 'embedding', 'rerank']).optional(),
    provider: z.string().min(1).max(50),
    name: z.string().max(100).default(''),
    model: z.string().max(200).default(''),
    baseUrl: z.string().url().max(2000).optional().or(z.literal('')),
    modelsUrl: z.string().url().max(2000).optional().or(z.literal('')),
    dim: z.number().int().positive().max(16000).optional(),
    vaultSecret: z.string().max(200).optional(),
    enabled: z.boolean().default(true),
    /** A key typed in Settings: stored encrypted in the vault, never saved in settings. */
    apiKey: z.string().max(10_000).optional(),
    models: z.array(z.string().min(1).max(200)).max(500).optional(),
  })
  .passthrough();

/** Vault secret name holding a provider's typed key. */
const providerSecretName = (kind: string, id: string) => `provider-${kind}-${id}`;

apiRoutes.get('/providers/:kind', async (c) => {
  const kind = c.req.param('kind');
  if (!['chat', 'embedding', 'rerank'].includes(kind)) throw new HttpError(400, 'invalid kind');
  const { getProviders } = await import('../settings/providers.js');
  const list = (await getProviders(kind as 'chat')) as any[];
  // Never return key material; just whether one is set.
  return c.json(list.map(({ apiKey: _drop, ...p }) => ({ ...p, hasKey: Boolean(p.vaultSecret) })));
});
apiRoutes.put('/providers/:kind', async (c) => {
  const kind = c.req.param('kind');
  if (!['chat', 'embedding', 'rerank'].includes(kind)) throw new HttpError(400, 'invalid kind');
  const b = await body(c, z.object({ list: z.array(providerItem).max(50) }));
  const ids = new Set<string>();
  for (const p of b.list) {
    if (ids.has(p.id)) throw new HttpError(400, `duplicate provider id ${p.id}`);
    ids.add(p.id);
  }
  const { setProviders, providerKeyHost } = await import('../settings/providers.js');
  const { listSecrets, createSecret, updateSecret } = await import('../vault/vault.js');
  const existing = await listSecrets();
  const saved = [];
  for (const { apiKey, hasKey: _h, ...p } of b.list as any[]) {
    const item = { ...p, kind, baseUrl: p.baseUrl || undefined, modelsUrl: p.modelsUrl || undefined };
    const key = typeof apiKey === 'string' ? apiKey.trim() : '';
    if (key) {
      const host = providerKeyHost(kind as 'chat', item);
      if (!host) throw new HttpError(400, `provider "${p.name || p.id}": set a Base URL so the key can be bound to its host`);
      const name = providerSecretName(kind, p.id);
      const found = existing.find((s) => s.name === name);
      if (found) await updateSecret(found.id, { value: key, allowedDomains: [host], kind: p.provider });
      else await createSecret({ name, value: key, kind: p.provider, allowedDomains: [host] });
      item.vaultSecret = name;
    } else if (item.vaultSecret === providerSecretName(kind, p.id)) {
      // Base URL may have changed: keep the stored key bound to the current host.
      const host = providerKeyHost(kind as 'chat', item);
      const found = existing.find((s) => s.name === item.vaultSecret);
      if (host && found && !(found.allowedDomains ?? []).includes(host)) await updateSecret(found.id, { allowedDomains: [host] });
    }
    saved.push(item);
  }
  await setProviders(kind as 'chat', saved as any);
  return c.json({ ok: true });
});
apiRoutes.post('/providers/:kind/models', async (c) => {
  const kind = c.req.param('kind');
  if (!['chat', 'embedding', 'rerank'].includes(kind)) throw new HttpError(400, 'invalid kind');
  const b = await body(c, z.object({ provider: providerItem }));
  const { listModels } = await import('../settings/providers.js');
  const { apiKey, ...cfg } = b.provider as any;
  try {
    return c.json({ models: await listModels(kind as 'chat', cfg, typeof apiKey === 'string' ? apiKey.trim() || undefined : undefined) });
  } catch (e) {
    return c.json({ models: [], error: (e as Error).message });
  }
});
/** Settings "Test": one real call with the unsaved config (typed key or the saved one). */
apiRoutes.post('/providers/:kind/test', async (c) => {
  const kind = c.req.param('kind');
  if (!['chat', 'embedding', 'rerank'].includes(kind)) throw new HttpError(400, 'invalid kind');
  const b = await body(c, z.object({ provider: providerItem, model: z.string().max(200).optional() }));
  const { providerKeyHost, resolveProviderApiKey, providerEndpoint, adapterIdFor, isCompatibleProvider } = await import('../settings/providers.js');
  const p = b.provider as any;
  const typed = typeof p.apiKey === 'string' ? p.apiKey.trim() : '';
  const host = providerKeyHost(kind as 'chat', p);
  const apiKey = typed || (p.vaultSecret && host ? await resolveProviderApiKey(p.vaultSecret, `https://${host}/`) : undefined) || undefined;
  const t0 = Date.now();
  try {
    if (kind === 'chat') {
      const model = b.model || p.models?.[0] || p.model;
      if (!p.baseUrl) throw new Error('Base URL is required');
      if (!model) throw new Error('Pick a model to test');
      const { complete } = await import('../llm/index.js');
      const reply = await complete({
        messages: [{ role: 'user', content: 'Reply with the single word OK.' }],
        maxTokens: 16,
        kind: 'test',
        runtime: { adapterId: adapterIdFor(p), model, apiKey, baseUrl: p.baseUrl, providerKind: isCompatibleProvider(p.provider) ? 'openai-compatible' : p.provider },
      });
      return c.json({ ok: true, ms: Date.now() - t0, detail: `${model} replied: ${reply.slice(0, 60) || '(empty)'}` });
    }
    if (kind === 'embedding') {
      const { testEmbedding } = await import('../llm/embeddings.js');
      const r = await testEmbedding({ ...p, apiKey });
      return c.json({ ok: true, ms: Date.now() - t0, detail: `${r.model}: ${r.dim} dimensions`, dim: r.dim });
    }
    const { testRerank } = await import('../llm/rerank.js');
    await testRerank({ ...p, apiKey });
    return c.json({ ok: true, ms: Date.now() - t0, detail: 'ranking works' });
  } catch (e) {
    void providerEndpoint;
    return c.json({ ok: false, ms: Date.now() - t0, error: (e as Error).message });
  }
});

// ── MCP server endpoint (Aegis as an MCP server, Streamable HTTP) ────────────
apiRoutes.post('/mcp-server', async (c) => {
  const { handleMcpRequest } = await import('../mcp/server.js');
  const { externalModeCap } = await import('../a2a/server.js');
  const raw = await c.req.json().catch(() => null);
  if (!raw || typeof raw !== 'object') return c.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400);
  const mode = c.get('authVia' as never) === 'session' ? normalizeMode((await import('../settings/store.js').then((m) => m.getSetting('mcp_server_mode'))) ?? 'smart') : await externalModeCap();
  const sessionId = c.req.header('mcp-session-id') ?? crypto.randomUUID();
  const ctx = { mode, signal: c.req.raw.signal, projectId: c.req.query('projectId') && UUID_RE.test(c.req.query('projectId')!) ? c.req.query('projectId')! : null };
  const batch = Array.isArray(raw) ? raw : [raw];
  const responses = [];
  for (const msg of batch) {
    if (!msg || typeof msg !== 'object' || typeof (msg as any).method !== 'string') {
      responses.push({ jsonrpc: '2.0', id: (msg as any)?.id ?? null, error: { code: -32600, message: 'Invalid Request' } });
      continue;
    }
    const r = await handleMcpRequest(msg as any, ctx);
    if (r) responses.push(r);
  }
  c.header('Mcp-Session-Id', sessionId);
  if (!responses.length) return c.body(null, 202);
  return c.json(Array.isArray(raw) ? responses : responses[0]);
});
/** No server-initiated stream is offered (allowed by the Streamable HTTP spec). */
apiRoutes.get('/mcp-server', (c) => c.body(null, 405, { Allow: 'POST' }));
apiRoutes.delete('/mcp-server', (c) => c.body(null, 204));

// ── Agent2Agent (A2A) endpoint ───────────────────────────────────────────────
apiRoutes.post('/a2a', async (c) => {
  const { handleA2A, externalModeCap } = await import('../a2a/server.js');
  const raw = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!raw || typeof raw !== 'object') return c.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400);
  const modeCap = c.get('authVia' as never) === 'session' ? undefined : await externalModeCap();
  try {
    return c.json(await handleA2A(raw as any, { modeCap, signal: c.req.raw.signal }));
  } catch (e) {
    return c.json({ jsonrpc: '2.0', id: raw.id ?? null, error: { code: -32603, message: (e as Error).message } });
  }
});
apiRoutes.get('/a2a/agent-card', async (c) => {
  const { a2aAgentList } = await import('../a2a/server.js');
  const url = new URL(c.req.url);
  return c.json({
    name: 'Aegis AI',
    description: 'Self-hosted agent workspace',
    url: `${url.origin}/api/a2a`,
    version: VERSION_INFO().version,
    capabilities: { streaming: false },
    authentication: { schemes: ['bearer'] },
    skills: (await a2aAgentList()).map((a) => ({ id: a.id, name: a.name, description: a.description })),
  });
});
