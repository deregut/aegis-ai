import { db } from '../db/client.js';
import { memories } from '../db/schema.js';
import { and, eq, isNull, desc } from 'drizzle-orm';
import { sql } from 'drizzle-orm';
import { registerTool } from './registry.js';
import { embedTexts } from '../llm/embeddings.js';

/** Vector search for memories in a scope (used for top-K recall every turn). */
export async function recallMemories(opts: {
  query: string;
  scope: 'global' | 'project' | 'conversation';
  projectId?: string | null;
  conversationId?: string | null;
  topK?: number;
}): Promise<{ id: string; content: string; scope: string }[]> {
  const topK = opts.topK ?? 5;
  try {
    const { vectors } = await embedTexts([opts.query]);
    const v = vectors[0];
    const where: any[] = [eq(memories.scope, opts.scope)];
    if (opts.scope === 'project' && opts.projectId) where.push(eq(memories.projectId, opts.projectId));
    if (opts.scope === 'conversation' && opts.conversationId) where.push(eq(memories.conversationId, opts.conversationId));
    const criterion = and(...where);
    const rows = await db.execute(
      sql`SELECT id, content, scope, 1 - (embedding <=> ${'[' + v.join(',') + ']'}::vector) AS score
          FROM memories
          WHERE ${criterion} AND embedding IS NOT NULL
          ORDER BY embedding <=> ${'[' + v.join(',') + ']'}::vector
          LIMIT ${topK}`,
    );
    return (rows as unknown as any[]).map((r) => ({ id: String(r.id), content: String(r.content), scope: String(r.scope) }));
  } catch (e) {
    return [];
  }
}

registerTool({
  name: 'memory_save',
  description: 'Save a durable memory. Scope: global, project, or conversation. The assistant and the UI use this so facts persist across conversations.',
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
    const scope = (input.scope as string) ?? 'global';
    const content = String(input.content);
    let embedding: number[] | null = null;
    try {
      const { vectors } = await embedTexts([content]);
      embedding = vectors[0];
    } catch { /* embeddings unavailable — store without */ }
    let row;
    if (scope === 'conversation') {
      [row] = await db.insert(memories).values({ scope, conversationId: ctx.conversationId ?? null, content, embedding: embedding as any }).returning();
    } else if (scope === 'project') {
      [row] = await db.insert(memories).values({ scope, projectId: ctx.projectId ?? null, content, embedding: embedding as any }).returning();
    } else {
      [row] = await db.insert(memories).values({ scope, content, embedding: embedding as any }).returning();
    }
    return { ok: true, content: `Memory saved (scope=${scope}, id=${row.id}).` };
  },
});

registerTool({
  name: 'memory_search',
  description: 'Semantic search across memories (global, project, conversation).',
  schema: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'integer' } }, required: ['query'] },
  permission: 'readonly',
  readonly: true,
  async run(input, ctx) {
    const q = String(input.query);
    const limit = Math.min(Number(input.limit) || 5, 20);
    const global = await recallMemories({ query: q, scope: 'global', topK: Math.ceil(limit / 2) });
    let project: Awaited<ReturnType<typeof recallMemories>> = [];
    let conv: Awaited<ReturnType<typeof recallMemories>> = [];
    if (ctx.projectId) project = await recallMemories({ query: q, scope: 'project', projectId: ctx.projectId, topK: Math.ceil(limit / 2) });
    if (ctx.conversationId) conv = await recallMemories({ query: q, scope: 'conversation', conversationId: ctx.conversationId, topK: 3 });
    const all = [...global, ...project, ...conv];
    if (!all.length) return { ok: true, content: '(no memories found)' };
    return { ok: true, content: all.map((m) => `[${m.scope}] ${m.content}`).join('\n'), data: all };
  },
});

registerTool({
  name: 'memory_update',
  description: 'Update a memory by id (id from memory_search).',
  schema: { type: 'object', properties: { id: { type: 'string' }, content: { type: 'string' } }, required: ['id', 'content'] },
  permission: 'safe',
  async run(input) {
    const id = String(input.id);
    const content = String(input.content);
    let embedding: number[] | null = null;
    try { const { vectors } = await embedTexts([content]); embedding = vectors[0]; } catch {}
    await db.update(memories).set({ content, embedding: embedding as any, updatedAt: new Date() }).where(eq(memories.id, id));
    return { ok: true, content: 'Memory updated.' };
  },
});

registerTool({
  name: 'memory_delete',
  description: 'Delete a memory by id.',
  schema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
  permission: 'safe',
  async run(input) {
    await db.delete(memories).where(eq(memories.id, String(input.id)));
    return { ok: true, content: 'Memory deleted.' };
  },
});
