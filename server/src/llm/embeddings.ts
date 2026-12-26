import { resolveSecretForHost } from '../vault/vault.js';
import { logger } from '../lib/logger.js';
import { assertWithinBudget, recordUsage } from '../usage/usage.js';
import { withPathSuffix } from '../lib/url.js';

/**
 * Embeddings through the configured service (Settings → Embeddings): Cohere v2,
 * Voyage, Jina, or any /embeddings-format endpoint. No implicit fallback.
 */

export interface EmbedResult {
  vectors: number[][];
  dim: number;
  model: string;
}

interface EmbedCfg {
  provider: 'openai' | 'cohere' | 'voyage' | 'jina' | 'custom';
  model?: string;
  baseUrl?: string;
  dim?: number;
  vaultSecret?: string;
  /** key typed in Settings and not saved yet (test only) */
  apiKey?: string;
}

const DEFAULTS: Record<string, { url: string; model: string }> = {
  openai: { url: 'https://api.openai.com/v1/embeddings', model: 'text-embedding-3-small' },
  cohere: { url: 'https://api.cohere.com/v2/embed', model: 'embed-multilingual-v3.0' },
  voyage: { url: 'https://api.voyageai.com/v1/embeddings', model: 'voyage-3' },
  jina: { url: 'https://api.jina.ai/v1/embeddings', model: 'jina-embeddings-v3' },
};

const BATCH = 64;

async function callProvider(cfg: EmbedCfg, texts: string[], purpose: 'document' | 'query'): Promise<{ vectors: number[][]; tokens: number; model: string }> {
  const def = DEFAULTS[cfg.provider];
  if (!def && !cfg.baseUrl) throw new Error('Embedding service needs a Base URL');
  if (!def && !cfg.model) throw new Error('Embedding service needs a model id');
  const url = cfg.baseUrl ? withPathSuffix(cfg.baseUrl, cfg.provider === 'cohere' ? '/embed' : '/embeddings') : def!.url;
  const model = cfg.model || def!.model;
  const host = new URL(url).hostname;
  const { resolveProviderApiKey } = await import('../settings/providers.js');
  const key = cfg.apiKey || (await resolveProviderApiKey(cfg.vaultSecret, url)) || (await resolveSecretForHost(cfg.provider, host));
  if (!key) throw new Error(`No API key for embedding provider ${cfg.provider} (bound to ${host})`);
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` };

  if (cfg.provider === 'cohere') {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model, texts, input_type: purpose === 'query' ? 'search_query' : 'search_document', embedding_types: ['float'] }),
    });
    if (!res.ok) throw new Error(`cohere embed failed: ${res.status} ${(await res.text().catch(() => '')).slice(0, 200)}`);
    const json: any = await res.json();
    const vectors = json.embeddings?.float ?? json.embeddings;
    if (!Array.isArray(vectors)) throw new Error('unexpected cohere embed response');
    return { vectors, tokens: json.meta?.billed_units?.input_tokens ?? 0, model };
  }

  const body: Record<string, unknown> = { model, input: texts };
  if (cfg.provider === 'voyage') body.input_type = purpose;
  if (cfg.provider === 'jina') body.task = purpose === 'query' ? 'retrieval.query' : 'retrieval.passage';
  if (cfg.dim) body.dimensions = cfg.dim;
  const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`embedding failed: ${res.status} ${(await res.text().catch(() => '')).slice(0, 200)}`);
  const json: any = await res.json();
  if (!Array.isArray(json.data)) throw new Error('unexpected embedding response shape');
  const vectors = [...json.data].sort((a: any, b: any) => a.index - b.index).map((d: any) => d.embedding);
  return { vectors, tokens: json.usage?.total_tokens ?? json.usage?.prompt_tokens ?? 0, model };
}

export async function embedTexts(texts: string[], purpose: 'document' | 'query' = 'document'): Promise<EmbedResult> {
  if (!texts.length) return { vectors: [], dim: 0, model: '' };
  await assertWithinBudget();
  const { getEnabledProviders } = await import('../settings/providers.js');
  const list = (await getEnabledProviders('embedding')) as unknown as EmbedCfg[];
  const cfg = list[0];
  if (!cfg) throw new Error('No embedding service configured (Settings → Embeddings)');
  const vectors: number[][] = [];
  let tokens = 0;
  let model = '';
  for (let i = 0; i < texts.length; i += BATCH) {
    const r = await callProvider(cfg, texts.slice(i, i + BATCH), purpose);
    vectors.push(...r.vectors);
    tokens += r.tokens;
    model = r.model;
  }
  if (!vectors.length || !Array.isArray(vectors[0])) throw new Error('embedding provider returned no vectors');
  const dim = vectors[0].length;
  if (vectors.some((v) => v.length !== dim)) logger.warn('embedding provider returned mixed dimensions');
  if (tokens) await recordUsage({ model, kind: 'embedding', promptTokens: tokens, completionTokens: 0 });
  return { vectors, dim, model };
}

/** Settings "Test": embed one string with an unsaved config; returns the vector size. */
export async function testEmbedding(cfg: EmbedCfg): Promise<{ dim: number; model: string }> {
  const r = await callProvider(cfg, ['hello world'], 'document');
  if (!Array.isArray(r.vectors?.[0])) throw new Error('embedding provider returned no vectors');
  return { dim: r.vectors[0].length, model: r.model };
}
