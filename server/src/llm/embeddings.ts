import { resolveSecretForHost } from '../vault/vault.js';
import { logger } from '../lib/logger.js';
import { eq } from 'drizzle-orm';

export interface EmbeddingProvider {
  kind: string;
  dim: number;
  embed(texts: string[]): Promise<number[][]>;
}

const providers: Record<string, EmbeddingProvider> = {};

export function registerEmbeddingProvider(p: EmbeddingProvider) {
  providers[p.kind] = p;
}

export async function embedTexts(texts: string[], kind = 'openai'): Promise<{ vectors: number[][]; dim: number }> {
  // Prefer configured embedding provider
  try {
    const { getEnabledProviders, resolveProviderApiKey } = await import('../settings/providers.js');
    const list = await getEnabledProviders('embedding');
    if (list.length) {
      const cfg: any = list[0];
      const apiKey = await resolveProviderApiKey(cfg.vaultSecret);
      const base = cfg.baseUrl || (cfg.provider === 'openai' ? 'https://api.openai.com/v1/embeddings' : `https://api.${cfg.provider === 'jina' ? 'jina.ai' : cfg.provider === 'cohere' ? 'cohere.com' : 'voyageai.com'}/v1/embeddings`);
      if (!apiKey) throw new Error('No API key for embedding provider ' + cfg.provider);
      const res = await fetch(base, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ model: cfg.model || 'text-embedding-3-small', input: texts }),
      });
      if (!res.ok) {
        const t = await res.text().catch(() => '');
        throw new Error(`embedding failed: ${res.status} ${t.slice(0, 200)}`);
      }
      const json: any = await res.json();
      // openai-compatible: json.data[] with .embedding
      if (Array.isArray(json.data)) {
        const vectors = json.data.sort((a: any, b: any) => a.index - b.index).map((d: any) => d.embedding);
        if (vectors.length && Array.isArray(vectors[0])) {
          return { vectors, dim: vectors[0].length };
        }
      }
      // cohere-style: json.embeddings.float or .float
      if (Array.isArray(json.embeddings?.float)) {
        const vectors = json.embeddings.float;
        return { vectors, dim: vectors[0].length };
      }
      if (Array.isArray(json.embeddings)) {
        const vectors = json.embeddings;
        return { vectors, dim: vectors[0].length };
      }
      throw new Error('unexpected embedding response shape');
    }
  } catch (e) {
    logger.warn({ e }, 'configured embedding provider failed, falling back');
  }
  const provider = providers[kind];
  if (!provider) throw new Error(`No embedding provider "${kind}" configured`);
  const vectors = await provider.embed(texts);
  return { vectors, dim: provider.dim };
}

registerEmbeddingProvider({
  kind: 'openai',
  dim: 1536,
  async embed(texts) {
    const key = await resolveSecretForHost('openai', 'api.openai.com');
    if (!key) throw new Error('No OpenAI key for embeddings');
    const res = await fetch('https://api.openai.com/v1/embeddings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({ model: 'text-embedding-3-small', input: texts }),
    });
    if (!res.ok) throw new Error(`embeddings failed: ${res.status}`);
    const json: any = await res.json();
    return json.data.sort((a: any, b: any) => a.index - b.index).map((d: any) => d.embedding);
  },
});

registerEmbeddingProvider({
  kind: 'cohere',
  dim: 1024,
  async embed(texts) {
    const key = await resolveSecretForHost('cohere', 'api.cohere.com');
    if (!key) throw new Error('No Cohere key for embeddings');
    const res = await fetch('https://api.cohere.com/v2/embed', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({ model: 'embed-english-v3.0', texts, input_type: 'search_document', embedding_types: ['float'] }),
    });
    if (!res.ok) throw new Error(`cohere embed failed: ${res.status}`);
    const json: any = await res.json();
    return json.embeddings.float;
  },
});

registerEmbeddingProvider({
  kind: 'voyage',
  dim: 1024,
  async embed(texts) {
    const key = await resolveSecretForHost('voyage', 'api.voyageai.com');
    if (!key) throw new Error('No Voyage key for embeddings');
    const res = await fetch('https://api.voyageai.com/v1/embeddings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({ model: 'voyage-3', input: texts }),
    });
    if (!res.ok) throw new Error(`voyage embed failed: ${res.status}`);
    const json: any = await res.json();
    return json.data.sort((a: any, b: any) => a.index - b.index).map((d: any) => d.embedding);
  },
});

registerEmbeddingProvider({
  kind: 'jina',
  dim: 1024,
  async embed(texts) {
    const key = await resolveSecretForHost('jina', 'api.jina.ai');
    if (!key) throw new Error('No Jina key for embeddings');
    const res = await fetch('https://api.jina.ai/v1/embeddings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({ model: 'jina-embeddings-v3', input: texts }),
    });
    if (!res.ok) throw new Error(`jina embed failed: ${res.status}`);
    const json: any = await res.json();
    return json.data.sort((a: any, b: any) => a.index - b.index).map((d: any) => d.embedding);
  },
});

export async function defaultEmbeddingKind(): Promise<string> {
  try {
    const { getEnabledProviders } = await import('../settings/providers.js');
    const list = await getEnabledProviders('embedding');
    if (list.length) {
      return (list[0] as any).provider ?? 'openai';
    }
    const { db } = await import('../db/client.js');
    const { settings } = await import('../db/schema.js');
    const rows = await db.select().from(settings).where(eq(settings.key, 'embedding_provider'));
    if (rows.length) return (rows[0].value as { kind?: string })?.kind ?? 'openai';
  } catch (e) {
    logger.warn({ e }, 'embedding provider read failed');
  }
  return 'openai';
}
