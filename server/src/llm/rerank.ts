import { resolveProviderApiKey } from '../settings/providers.js';
import { logger } from '../lib/logger.js';
import { withPathSuffix } from '../lib/url.js';

export interface RerankInput {
  query: string;
  documents: { id: string; content: string }[];
  topN?: number;
}

export interface RerankResult {
  id: string;
  content: string;
  score: number;
}

export interface RerankCfg {
  provider: string;
  model?: string;
  baseUrl?: string;
  vaultSecret?: string;
  /** key typed in Settings and not saved yet (test only) */
  apiKey?: string;
}

/** Settings "Test": rank two documents; throws with the provider's error. */
export async function testRerank(cfg: RerankCfg): Promise<{ top: string }> {
  const r = await rerankDocuments({ query: 'fruit', documents: [{ id: 'car', content: 'a red sports car' }, { id: 'apple', content: 'an apple is a fruit' }] }, cfg, true);
  if (!r.length) throw new Error('rerank returned no results');
  return { top: r[0].id };
}

export async function rerankDocuments(input: RerankInput, cfg?: RerankCfg, throwOnError = false): Promise<RerankResult[]> {
  const { query, documents } = input;
  if (!documents.length) return [];
  const topN = input.topN ?? documents.length;

  if (!cfg) return documents.slice(0, topN).map((d) => ({ id: d.id, content: d.content, score: 1 }));
  if (cfg.provider === 'custom' && !cfg.baseUrl && throwOnError) throw new Error('Rerank service needs a Base URL');

  const endpoint = (cfg.baseUrl && withPathSuffix(cfg.baseUrl, '/rerank')) || (cfg.provider === 'cohere' ? 'https://api.cohere.com/v2/rerank' : cfg.provider === 'jina' ? 'https://api.jina.ai/v1/rerank' : '');
  const key = cfg.apiKey || (endpoint ? await resolveProviderApiKey(cfg.vaultSecret, endpoint) : undefined);
  if (!key) {
    if (throwOnError) throw new Error('No API key');
    logger.warn('rerank: no api key');
    return documents.slice(0, topN).map((d) => ({ id: d.id, content: d.content, score: 1 }));
  }

  try {
    if (cfg.provider === 'cohere') {
      const url = cfg.baseUrl ? withPathSuffix(cfg.baseUrl, '/rerank') : 'https://api.cohere.com/v2/rerank';
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
        body: JSON.stringify({
          model: cfg.model || 'rerank-v3.5',
          query,
          documents: documents.map((d) => d.content),
          top_n: topN,
          return_documents: false,
        }),
      });
      if (!res.ok) throw new Error(`rerank HTTP ${res.status} ${(await res.text().catch(() => '')).slice(0, 200)}`);
      const json: any = await res.json();
      const results = json.results || json.data || [];
      return results
        .sort((a: any, b: any) => b.relevance_score - a.relevance_score)
        .map((r: any) => {
          const doc = documents[r.index] || { id: String(r.index), content: '' };
          return { id: doc.id, content: doc.content, score: r.relevance_score ?? 0 };
        });
    }
    if (cfg.provider === 'jina') {
      const url = cfg.baseUrl ? withPathSuffix(cfg.baseUrl, '/rerank') : 'https://api.jina.ai/v1/rerank';
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
        body: JSON.stringify({
          model: cfg.model || 'jina-reranker-v2-base-multilingual',
          query,
          documents: documents.map((d) => d.content),
          top_n: topN,
        }),
      });
      if (!res.ok) throw new Error(`rerank HTTP ${res.status} ${(await res.text().catch(() => '')).slice(0, 200)}`);
      const json: any = await res.json();
      return (json.results || [])
        .sort((a: any, b: any) => b.relevance_score - a.relevance_score)
        .map((r: any) => {
          const doc = documents[r.index] || { id: String(r.index), content: '' };
          return { id: doc.id, content: doc.content, score: r.relevance_score ?? 0 };
        });
    }
    // custom OpenAI-compatible rerank (e.g. Jina, Cohere hosted locally, or vLLM-style)
    const url = cfg.baseUrl ? withPathSuffix(cfg.baseUrl, '/rerank') : '';
    if (!url) return documents.slice(0, topN).map((d) => ({ id: d.id, content: d.content, score: 1 }));
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model: cfg.model || 'rerank',
        query,
        documents: documents.map((d) => d.content),
        top_n: topN,
      }),
    });
    if (!res.ok) throw new Error(`rerank HTTP ${res.status} ${(await res.text().catch(() => '')).slice(0, 200)}`);
    const json: any = await res.json();
    const results = json.results || json.data || [];
    return results
      .sort((a: any, b: any) => (b.relevance_score ?? b.score ?? 0) - (a.relevance_score ?? a.score ?? 0))
      .map((r: any) => {
        const doc = documents[r.index] || { id: String(r.index), content: '' };
        return { id: doc.id, content: doc.content, score: r.relevance_score ?? r.score ?? 0 };
      });
  } catch (e) {
    if (throwOnError) throw e;
    logger.warn({ e }, 'rerank failed, returning unranked');
    return documents.slice(0, topN).map((d) => ({ id: d.id, content: d.content, score: 1 }));
  }
}
