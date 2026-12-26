import { db } from '../db/client.js';
import { knowledgeBases, knowledgeChunks } from '../db/schema.js';
import { eq, sql } from 'drizzle-orm';
import { registerTool } from './registry.js';
import { embedTexts } from '../llm/embeddings.js';
import { logger } from '../lib/logger.js';

/**
 * Hybrid search: pgvector cosine (HNSW) + tsvector full-text, fused with RRF
 * (Reciprocal Rank Fusion). Optional rerank via configured reranker provider.
 */

function cjkBigrams(text: string): string {
  // For CJK, generate app-side bigrams so Neon needs no extra extension and
  // tsvector full-text works for Chinese/Japanese/Korean.
  const cjk = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/;
  if (!cjk.test(text)) return text;
  const out: string[] = [];
  // Keep non-CJK words as-is
  const segments = text.split(/([\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]+)/);
  for (const seg of segments) {
    if (cjk.test(seg)) {
      for (let i = 0; i < seg.length - 1; i++) out.push(seg.slice(i, i + 2));
      if (seg.length === 1) out.push(seg);
    } else if (seg.trim()) {
      out.push(seg);
    }
  }
  return out.join(' ');
}

export function buildSearchText(content: string): string {
  return cjkBigrams(content.toLowerCase());
}

async function hybridSearch(opts: {
  kbId: string;
  query: string;
  topK: number;
}): Promise<{ id: string; content: string; sourceName: string; score: number }[]> {
  const { kbId, query, topK } = opts;
  const searchText = buildSearchText(query);

  // vector candidates
  let vecRows: { id: string; content: string; sourceName: string; rank: number }[] = [];
  try {
    const { vectors } = await embedTexts([query]);
    const v = vectors[0];
    const raw = await db.execute(
      sql`SELECT id, content, source_name
          FROM knowledge_chunks
          WHERE kb_id = ${kbId} AND embedding IS NOT NULL
          ORDER BY embedding <=> ${'[' + v.join(',') + ']'}::vector
          LIMIT ${Math.max(topK * 4, 20)}`,
    );
    vecRows = (raw as unknown as any[]).map((r, i) => ({ id: String(r.id), content: String(r.content), sourceName: String(r.source_name), rank: i + 1 }));
  } catch (e) {
    logger.warn({ e }, 'vector search failed');
  }

  // tsvector candidates
  let tsRows: { id: string; content: string; sourceName: string; rank: number }[] = [];
  try {
    const raw = await db.execute(
      sql`SELECT id, content, source_name
          FROM knowledge_chunks
          WHERE kb_id = ${kbId} AND search_text ILIKE ${'%' + query.toLowerCase() + '%'}
          ORDER BY ts_rank(to_tsvector('simple', search_text), plainto_tsquery('simple', ${searchText})) DESC
          LIMIT ${Math.max(topK * 4, 20)}`,
    );
    tsRows = (raw as unknown as any[]).map((r, i) => ({ id: String(r.id), content: String(r.content), sourceName: String(r.source_name), rank: i + 1 }));
  } catch (e) {
    logger.warn({ e }, 'tsvector search failed');
  }

  // RRF fusion
  const K = 60;
  const scores = new Map<string, { content: string; sourceName: string; score: number }>();
  const add = (rows: { id: string; content: string; sourceName: string; rank: number }[]) => {
    for (const r of rows) {
      const cur = scores.get(r.id);
      const contribution = 1 / (K + r.rank);
      if (cur) cur.score += contribution;
      else scores.set(r.id, { content: r.content, sourceName: r.sourceName, score: contribution });
    }
  };
  add(vecRows);
  add(tsRows);

  const fused = [...scores.entries()]
    .sort((a, b) => b[1].score - a[1].score)
    .map(([id, v]) => ({ id, content: v.content, sourceName: v.sourceName, score: v.score }));

  // optional rerank via configured reranker provider
  try {
    const { getEnabledProviders } = await import('../settings/providers.js');
    const rrs = await getEnabledProviders('rerank');
    if (rrs.length) {
      const cfg: any = rrs[0];
      const { rerankDocuments } = await import('../llm/rerank.js');
      const reranked = await rerankDocuments(
        { query, documents: fused.map((f) => ({ id: f.id, content: f.content })), topN: topK },
        { provider: cfg.provider, model: cfg.model, baseUrl: cfg.baseUrl, vaultSecret: cfg.vaultSecret },
      );
      const byId = new Map(fused.map((f) => [f.id, f]));
      return reranked.map((r) => {
        const orig = byId.get(r.id);
        return { id: r.id, content: r.content, sourceName: orig?.sourceName ?? '', score: r.score };
      });
    }
  } catch (e) {
    logger.warn({ e }, 'rerank step failed');
  }

  return fused.slice(0, topK);
}

registerTool({
  name: 'kb_search',
  description: 'Semantic + full-text search over the knowledge base (RAG). Search a project KB (or the global KB).',
  schema: {
    type: 'object',
    properties: {
      query: { type: 'string' },
      kbId: { type: 'string', description: 'optional knowledge base id; defaults to project KB' },
      topK: { type: 'integer', description: 'default 5' },
    },
    required: ['query'],
  },
  permission: 'readonly',
  readonly: true,
  async run(input, ctx) {
    const query = String(input.query);
    const topK = Math.min(Number(input.topK) || 5, 20);
    let kbId: string | undefined = input.kbId as string | undefined;
    if (!kbId && ctx.projectId) {
      const [kb] = await db.select().from(knowledgeBases).where(eq(knowledgeBases.projectId, ctx.projectId)).limit(1);
      kbId = kb?.id;
    }
    if (!kbId) return { ok: false, content: 'No knowledge base found for this context.', isError: true };
    const results = await hybridSearch({ kbId, query, topK });
    if (!results.length) return { ok: true, content: '(no KB matches)' };
    const out = results.map((r, i) => `[${i + 1}] (${r.sourceName}) ${r.content.slice(0, 500)}`);
    return { ok: true, content: out.join('\n\n'), data: results };
  },
});

export { hybridSearch };
