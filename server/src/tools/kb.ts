import { db } from '../db/client.js';
import { knowledgeBases, knowledgeChunks } from '../db/schema.js';
import { eq, sql } from 'drizzle-orm';
import { registerTool } from './registry.js';
import { embedTexts } from '../llm/embeddings.js';
import { cosineDistance } from '../lib/vector.js';
import { rowsOf } from '../lib/sqlutil.js';
import { logger } from '../lib/logger.js';

/**
 * Hybrid search: pgvector cosine (per-dimension HNSW) + tsvector full-text
 * (GIN index on to_tsvector('simple', search_text)), fused with Reciprocal
 * Rank Fusion. Optional rerank via the configured reranker.
 */

const CJK = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af]/;
const CJK_RUN = /([\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af]+)/;

/** CJK runs become overlapping bigrams (app-side, so Postgres needs no extension). */
function cjkBigrams(text: string): string {
  if (!CJK.test(text)) return text;
  const out: string[] = [];
  for (const seg of text.split(CJK_RUN)) {
    if (!seg) continue;
    if (CJK.test(seg)) {
      if (seg.length === 1) out.push(seg);
      for (let i = 0; i < seg.length - 1; i++) out.push(seg.slice(i, i + 2));
    } else if (seg.trim()) out.push(seg.trim());
  }
  return out.join(' ');
}

export function buildSearchText(content: string): string {
  return cjkBigrams(content.toLowerCase());
}

/**
 * OR-query over the normalised tokens, safe to pass to to_tsquery: every
 * token is reduced to letters/digits/CJK and quoted, so user input can never
 * produce tsquery syntax errors.
 */
export function buildTsQuery(query: string): string {
  const tokens = buildSearchText(query)
    .split(/\s+/)
    .map((t) => t.replace(/[^\p{L}\p{N}]/gu, ''))
    .filter((t) => t.length > 0)
    .slice(0, 64);
  return [...new Set(tokens)].map((t) => `'${t}'`).join(' | ');
}

/** Paragraph-aware chunking (~maxChars with overlap). */
export function chunkText(text: string, maxChars = 1500, overlap = 150): string[] {
  const clean = text.replace(/\r\n/g, '\n').trim();
  if (!clean) return [];
  if (clean.length <= maxChars) return [clean];
  const chunks: string[] = [];
  let start = 0;
  while (start < clean.length) {
    let end = Math.min(start + maxChars, clean.length);
    if (end < clean.length) {
      const para = clean.lastIndexOf('\n\n', end);
      const sentence = Math.max(clean.lastIndexOf('. ', end), clean.lastIndexOf('。', end), clean.lastIndexOf('\n', end));
      const cut = para > start + maxChars / 2 ? para : sentence > start + maxChars / 2 ? sentence + 1 : end;
      end = cut;
    }
    chunks.push(clean.slice(start, end).trim());
    if (end >= clean.length) break;
    start = Math.max(end - overlap, start + 1);
  }
  return chunks.filter(Boolean);
}

/** Insert chunks for a KB, embedding them when a provider is configured. */
export async function ingestChunks(
  kbId: string,
  chunks: { sourceName: string; content: string; chunkIndex?: number; tokens?: number; meta?: unknown }[],
): Promise<{ ingested: number; embedded: boolean; dim?: number; warning?: string }> {
  const items = chunks.filter((c) => c && typeof c.content === 'string' && c.content.trim());
  if (!items.length) return { ingested: 0, embedded: false };
  let vectors: (number[] | null)[] = items.map(() => null);
  let dim: number | undefined;
  let warning: string | undefined;
  try {
    const r = await embedTexts(items.map((c) => c.content));
    vectors = r.vectors;
    dim = r.dim;
    await db.update(knowledgeBases).set({ embeddingDim: r.dim }).where(eq(knowledgeBases.id, kbId));
  } catch (e) {
    warning = `stored without embeddings (full-text search only): ${(e as Error).message}`;
    logger.warn({ err: e, kbId }, 'kb ingest: embedding failed');
  }
  await db.insert(knowledgeChunks).values(
    items.map((c, i) => ({
      kbId,
      sourceName: String(c.sourceName ?? 'untitled'),
      chunkIndex: Number.isInteger(c.chunkIndex) ? Number(c.chunkIndex) : i,
      content: c.content,
      searchText: buildSearchText(c.content),
      tokens: Number(c.tokens) || Math.ceil(c.content.length / 4),
      meta: (c.meta ?? null) as any,
      embedding: vectors[i] as any,
    })),
  );
  return { ingested: items.length, embedded: vectors.every(Boolean), dim, warning };
}

type Hit = { id: string; content: string; sourceName: string; rank: number };

async function hybridSearch(opts: { kbId: string; query: string; topK: number }): Promise<{ id: string; content: string; sourceName: string; score: number }[]> {
  const { kbId, query, topK } = opts;
  const pool = Math.max(topK * 4, 20);

  let vecRows: Hit[] = [];
  try {
    const v = (await embedTexts([query], 'query')).vectors[0];
    const { distance, filter } = cosineDistance(sql`embedding`, v);
    const raw = rowsOf(
      await db.execute(sql`SELECT id, content, source_name FROM knowledge_chunks
          WHERE kb_id = ${kbId} AND ${filter}
          ORDER BY ${distance} LIMIT ${pool}`),
    );
    vecRows = raw.map((r, i) => ({ id: String(r.id), content: String(r.content), sourceName: String(r.source_name), rank: i + 1 }));
  } catch (e) {
    logger.warn({ err: e }, 'vector search failed');
  }

  let tsRows: Hit[] = [];
  const tsq = buildTsQuery(query);
  if (tsq) {
    try {
      const raw = rowsOf(
        await db.execute(sql`SELECT id, content, source_name,
              ts_rank(to_tsvector('simple', search_text), to_tsquery('simple', ${tsq})) AS rank
            FROM knowledge_chunks
            WHERE kb_id = ${kbId} AND to_tsvector('simple', search_text) @@ to_tsquery('simple', ${tsq})
            ORDER BY rank DESC LIMIT ${pool}`),
      );
      tsRows = raw.map((r, i) => ({ id: String(r.id), content: String(r.content), sourceName: String(r.source_name), rank: i + 1 }));
    } catch (e) {
      logger.warn({ err: e }, 'tsvector search failed');
    }
  }

  const K = 60;
  const scores = new Map<string, { content: string; sourceName: string; score: number }>();
  for (const rows of [vecRows, tsRows]) {
    for (const r of rows) {
      const cur = scores.get(r.id);
      const contribution = 1 / (K + r.rank);
      if (cur) cur.score += contribution;
      else scores.set(r.id, { content: r.content, sourceName: r.sourceName, score: contribution });
    }
  }
  const fused = [...scores.entries()]
    .sort((a, b) => b[1].score - a[1].score)
    .map(([id, v]) => ({ id, content: v.content, sourceName: v.sourceName, score: v.score }));

  if (fused.length > 1) {
    try {
      const { getEnabledProviders } = await import('../settings/providers.js');
      const rrs = await getEnabledProviders('rerank');
      if (rrs.length) {
        const cfg: any = rrs[0];
        const { rerankDocuments } = await import('../llm/rerank.js');
        const candidates = fused.slice(0, pool);
        const reranked = await rerankDocuments(
          { query, documents: candidates.map((f) => ({ id: f.id, content: f.content })), topN: topK },
          { provider: cfg.provider, model: cfg.model, baseUrl: cfg.baseUrl, vaultSecret: cfg.vaultSecret },
        );
        const byId = new Map(candidates.map((f) => [f.id, f]));
        return reranked.slice(0, topK).map((r) => ({ id: r.id, content: r.content, sourceName: byId.get(r.id)?.sourceName ?? '', score: r.score }));
      }
    } catch (e) {
      logger.warn({ err: e }, 'rerank step failed');
    }
  }
  return fused.slice(0, topK);
}

/** Knowledge bases a chat may search: its own project's, plus shared ones that belong to no project. */
async function allowedKbs(projectId: string | null | undefined) {
  const { or, isNull } = await import('drizzle-orm');
  return db
    .select({ id: knowledgeBases.id, name: knowledgeBases.name })
    .from(knowledgeBases)
    .where(projectId ? or(eq(knowledgeBases.projectId, projectId), isNull(knowledgeBases.projectId)) : isNull(knowledgeBases.projectId));
}

registerTool({
  name: 'kb_search',
  description: "Semantic + full-text search over the knowledge bases this chat can use (its project's and the shared ones). Searches all of them unless a name is given.",
  schema: {
    type: 'object',
    properties: {
      query: { type: 'string' },
      kb: { type: 'string', description: 'optional knowledge base name or id to limit the search' },
      topK: { type: 'integer', description: 'default 5, max 20' },
    },
    required: ['query'],
  },
  permission: 'readonly',
  readonly: true,
  async run(input, ctx) {
    const query = String(input.query ?? '');
    const topK = Math.min(Math.max(Number(input.topK) || 5, 1), 20);
    const allowed = await allowedKbs(ctx.projectId);
    if (!allowed.length) return { ok: false, content: 'No knowledge base is available in this chat.', isError: true };
    const want = String(input.kb ?? input.kbId ?? '').trim().toLowerCase();
    const targets = want ? allowed.filter((k) => k.id === want || k.name.toLowerCase() === want) : allowed;
    if (!targets.length) return { ok: false, content: `Unknown knowledge base. Available: ${allowed.map((k) => k.name).join(', ')}`, isError: true };
    const all = (await Promise.all(targets.map(async (k) => (await hybridSearch({ kbId: k.id, query, topK })).map((r) => ({ ...r, kb: k.name }))))).flat();
    const results = all.sort((a, b) => (b.score ?? 0) - (a.score ?? 0)).slice(0, topK);
    if (!results.length) return { ok: true, content: '(no KB matches)' };
    const out = results.map((r, i) => `[${i + 1}] (${r.kb} · ${r.sourceName}) ${r.content.slice(0, 800)}`);
    return { ok: true, content: out.join('\n\n'), data: results };
  },
});

export { hybridSearch };
