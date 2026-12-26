import { db } from '../db/client.js';
import { memories } from '../db/schema.js';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { registerTool, type ToolContext } from './registry.js';
import { embedTexts } from '../llm/embeddings.js';
import { cosineDistance } from '../lib/vector.js';
import { rowsOf } from '../lib/sqlutil.js';
import { logger } from '../lib/logger.js';

export type MemoryScope = 'global' | 'project' | 'conversation';

export interface RecalledMemory {
  id: string;
  content: string;
  scope: string;
  score: number;
}

function scopeFilter(scope: MemoryScope, projectId?: string | null, conversationId?: string | null) {
  if (scope === 'project') return projectId ? and(eq(memories.scope, 'project'), eq(memories.projectId, projectId)) : null;
  if (scope === 'conversation') return conversationId ? and(eq(memories.scope, 'conversation'), eq(memories.conversationId, conversationId)) : null;
  return eq(memories.scope, 'global');
}

/** Vector search for memories in a scope (top-K recall every turn). Accepts a precomputed query vector. */
export async function recallMemories(opts: {
  query: string;
  scope: MemoryScope;
  projectId?: string | null;
  conversationId?: string | null;
  topK?: number;
  vector?: number[];
}): Promise<RecalledMemory[]> {
  const where = scopeFilter(opts.scope, opts.projectId, opts.conversationId);
  if (!where) return [];
  const topK = Math.min(Math.max(opts.topK ?? 5, 1), 50);
  try {
    const v = opts.vector ?? (await embedTexts([opts.query], 'query')).vectors[0];
    const { distance, filter } = cosineDistance(sql`embedding`, v);
    const rows = rowsOf<{ id: string; content: string; scope: string; score: number }>(
      await db.execute(sql`SELECT id, content, scope, 1 - ${distance} AS score
          FROM memories
          WHERE ${where} AND ${filter}
          ORDER BY ${distance}
          LIMIT ${topK}`),
    );
    if (rows.length) {
      await db.execute(sql`UPDATE memories SET last_recalled_at = now() WHERE id IN (${sql.join(rows.map((r) => sql`${r.id}::uuid`), sql`, `)})`).catch(() => {});
    }
    return rows.map((r) => ({ id: String(r.id), content: String(r.content), scope: String(r.scope), score: Number(r.score) }));
  } catch (e) {
    logger.warn({ err: e, scope: opts.scope }, 'memory recall failed');
    return [];
  }
}

async function embedOrNull(content: string): Promise<number[] | null> {
  try {
    return (await embedTexts([content])).vectors[0];
  } catch (err) {
    logger.warn({ err }, 'embedding unavailable; storing memory without vector');
    return null;
  }
}

/** Memory ids the current context may modify (its own scopes only). */
function ownedBy(ctx: ToolContext) {
  const parts = [eq(memories.scope, 'global')];
  if (ctx.projectId) parts.push(and(eq(memories.scope, 'project'), eq(memories.projectId, ctx.projectId))!);
  if (ctx.conversationId) parts.push(and(eq(memories.scope, 'conversation'), eq(memories.conversationId, ctx.conversationId))!);
  return sql`(${sql.join(parts, sql` OR `)})`;
}

export async function saveMemory(content: string, scope: MemoryScope, ctx: ToolContext) {
  if (scope === 'project' && !ctx.projectId) throw new Error('No project context for a project-scoped memory.');
  if (scope === 'conversation' && !ctx.conversationId) throw new Error('No conversation context for a conversation-scoped memory.');
  const embedding = await embedOrNull(content);
  const [row] = await db
    .insert(memories)
    .values({
      scope,
      content,
      projectId: scope === 'project' ? ctx.projectId! : null,
      conversationId: scope === 'conversation' ? ctx.conversationId! : null,
      embedding: embedding as any,
    })
    .returning();
  return row;
}

registerTool({
  name: 'memory_save',
  description: 'Save a durable memory. Scope: global (default), project, or conversation. Use for facts that should persist across conversations.',
  schema: {
    type: 'object',
    properties: {
      content: { type: 'string', description: 'The fact/memory text' },
      scope: { type: 'string', enum: ['global', 'project', 'conversation'], description: 'default global' },
    },
    required: ['content'],
  },
  permission: 'safe',
  async run(input, ctx) {
    const scope = (['global', 'project', 'conversation'].includes(String(input.scope)) ? input.scope : 'global') as MemoryScope;
    const content = String(input.content ?? '').trim();
    if (!content) return { ok: false, content: 'content required', isError: true };
    try {
      const row = await saveMemory(content, scope, ctx);
      return { ok: true, content: `Memory saved (scope=${scope}, id=${row.id}).` };
    } catch (e) {
      return { ok: false, content: (e as Error).message, isError: true };
    }
  },
});

registerTool({
  name: 'memory_search',
  description: 'Semantic search across memories (global, project, conversation).',
  schema: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'integer' } }, required: ['query'] },
  permission: 'readonly',
  readonly: true,
  async run(input, ctx) {
    const q = String(input.query ?? '');
    const limit = Math.min(Number(input.limit) || 6, 20);
    let vector: number[] | undefined;
    try {
      vector = (await embedTexts([q], 'query')).vectors[0];
    } catch (e) {
      return { ok: false, content: `memory search unavailable: ${(e as Error).message}`, isError: true };
    }
    const [g, p, c] = await Promise.all([
      recallMemories({ query: q, vector, scope: 'global', topK: limit }),
      recallMemories({ query: q, vector, scope: 'project', projectId: ctx.projectId, topK: limit }),
      recallMemories({ query: q, vector, scope: 'conversation', conversationId: ctx.conversationId, topK: limit }),
    ]);
    const all = [...g, ...p, ...c].sort((a, b) => b.score - a.score).slice(0, limit);
    if (!all.length) return { ok: true, content: '(no memories found)' };
    return { ok: true, content: all.map((m) => `[${m.scope}] (${m.id}) ${m.content}`).join('\n'), data: all };
  },
});

registerTool({
  name: 'memory_update',
  description: 'Update a memory by id (id from memory_search). Only memories in the current global/project/conversation scope can be changed.',
  schema: { type: 'object', properties: { id: { type: 'string' }, content: { type: 'string' } }, required: ['id', 'content'] },
  permission: 'safe',
  async run(input, ctx) {
    const id = String(input.id);
    const content = String(input.content ?? '').trim();
    if (!content) return { ok: false, content: 'content required', isError: true };
    const embedding = await embedOrNull(content);
    const rows = await db
      .update(memories)
      .set({ content, embedding: embedding as any, updatedAt: new Date() })
      .where(and(eq(memories.id, id), ownedBy(ctx)))
      .returning({ id: memories.id });
    return rows.length ? { ok: true, content: 'Memory updated.' } : { ok: false, content: 'Memory not found in this context.', isError: true };
  },
});

registerTool({
  name: 'memory_delete',
  description: 'Delete a memory by id (current global/project/conversation scope only).',
  schema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
  permission: 'safe',
  async run(input, ctx) {
    const rows = await db.delete(memories).where(and(eq(memories.id, String(input.id)), ownedBy(ctx))).returning({ id: memories.id });
    return rows.length ? { ok: true, content: 'Memory deleted.' } : { ok: false, content: 'Memory not found in this context.', isError: true };
  },
});

/** Backfill vectors for memories stored while no embedding provider was available. */
export async function backfillMemoryEmbeddings(limit = 50): Promise<number> {
  const rows = await db.select({ id: memories.id, content: memories.content }).from(memories).where(isNull(memories.embedding)).limit(limit);
  if (!rows.length) return 0;
  const { vectors } = await embedTexts(rows.map((r) => r.content));
  for (let i = 0; i < rows.length; i++) await db.update(memories).set({ embedding: vectors[i] as any }).where(eq(memories.id, rows[i].id));
  return rows.length;
}
