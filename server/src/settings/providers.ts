import { db } from '../db/client.js';
import { settings } from '../db/schema.js';
import { eq } from 'drizzle-orm';
import { resolveSecretForHost } from '../vault/vault.js';

export type ProviderKind = 'chat' | 'embedding' | 'rerank';

export interface ChatProvider {
  id: string;
  kind: 'chat';
  provider: 'openai' | 'anthropic' | 'gemini' | 'custom';
  name: string;
  model: string;
  baseUrl?: string;
  /** Optional explicit endpoint for live model listing; defaults to deriving from baseUrl. */
  modelsUrl?: string;
  vaultSecret?: string;
  enabled: boolean;
}

export interface EmbeddingProviderConfig {
  id: string;
  kind: 'embedding';
  provider: 'openai' | 'cohere' | 'voyage' | 'jina';
  name: string;
  model: string;
  dim: number;
  baseUrl?: string;
  vaultSecret?: string;
  enabled: boolean;
}

export interface RerankProviderConfig {
  id: string;
  kind: 'rerank';
  provider: 'cohere' | 'jina' | 'custom';
  name: string;
  model: string;
  baseUrl?: string;
  vaultSecret?: string;
  enabled: boolean;
}

export type ProviderConfig = ChatProvider | EmbeddingProviderConfig | RerankProviderConfig;

const KEY: Record<ProviderKind, string> = {
  chat: 'providers.chat',
  embedding: 'providers.embedding',
  rerank: 'providers.rerank',
};

export async function getProviders(kind: ProviderKind): Promise<ProviderConfig[]> {
  const rows = await db.select().from(settings).where(eq(settings.key, KEY[kind]));
  if (!rows.length) return [];
  const v = rows[0].value;
  if (Array.isArray(v)) return v as ProviderConfig[];
  return [];
}

export async function setProviders(kind: ProviderKind, list: ProviderConfig[]): Promise<void> {
  await db
    .insert(settings)
    .values({ key: KEY[kind], value: list as unknown as object })
    .onConflictDoUpdate({ target: settings.key, set: { value: list as unknown as object, updatedAt: new Date() } });
}

export async function getEnabledProviders(kind: ProviderKind): Promise<ProviderConfig[]> {
  return (await getProviders(kind)).filter((p) => p.enabled);
}

// ── resolution helpers used by the engine ──────────────────────────────────

export async function getChatProvider(model?: string, hintProvider?: string): Promise<{ cfg?: ChatProvider; adapterId: string }> {
  const list = (await getEnabledProviders('chat')) as ChatProvider[];
  if (hintProvider) {
    const hit = list.find((p) => p.id === hintProvider || p.provider === hintProvider);
    if (hit) return { cfg: hit, adapterId: adapterIdFor(hit) };
  }
  if (model) {
    const m = model.toLowerCase();
    // exact provider id or name match (multi custom providers)
    const exact = list.find((p) => p.id.toLowerCase() === m || p.name.toLowerCase() === m || p.model.toLowerCase() === m);
    if (exact) return { cfg: exact, adapterId: adapterIdFor(exact) };
    // model-prefix matching across all configured providers
    const matchingModel = list.find((p) => m.includes(p.model.toLowerCase()));
    if (matchingModel) return { cfg: matchingModel, adapterId: adapterIdFor(matchingModel) };
    if (m.startsWith('claude')) {
      const hit = list.find((p) => p.provider === 'anthropic');
      if (hit) return { cfg: hit, adapterId: 'anthropic' };
    }
    if (m.startsWith('gemini')) {
      const hit = list.find((p) => p.provider === 'gemini');
      if (hit) return { cfg: hit, adapterId: 'gemini' };
    }
    if (m.startsWith('gpt') || m.startsWith('o1') || m.startsWith('o4')) {
      const hit = list.find((p) => p.provider === 'openai');
      if (hit) return { cfg: hit, adapterId: 'openai' };
    }
  }
  const openai = list.find((p) => p.provider === 'openai');
  if (openai) return { cfg: openai, adapterId: 'openai' };
  // first enabled provider (could be any custom/compatible)
  if (list[0]) return { cfg: list[0], adapterId: adapterIdFor(list[0]) };
  return { adapterId: 'openai' };
}

function adapterIdFor(cfg: ChatProvider): string {
  if (cfg.provider === 'custom' || cfg.provider === 'openai') return 'openai';
  return cfg.provider;
}

export async function resolveProviderApiKey(vaultSecret?: string, fallbackKind = 'openai'): Promise<string | undefined> {
  if (vaultSecret) {
    try {
      const key = await resolveSecretForHost(vaultSecret, '*');
      if (key) return key;
    } catch {
      /* ignore */
    }
  }
  return undefined;
}

export interface ModelInfo {
  id: string;
  displayName?: string;
  contextWindow?: number;
}

/**
 * List models offered by a configured provider by querying its API in real time.
 * - OpenAI / custom OpenAI-compatible: GET {baseUrl}/v1/models
 * - Anthropic: GET https://api.anthropic.com/v1/models
 * - Gemini:    GET https://generativelanguage.googleapis.com/v1beta/models
 * Returns [] when the provider is not configured or the endpoint cannot be reached
 * (the UI then falls back to manual entry).
 */
/**
 * Base URL semantics: a provider's `baseUrl` is the *full* API endpoint the
 * engine calls (e.g. `https://api.openai.com/v1/chat/completions` or
 * `https://api.anthropic.com/v1/messages`). Derive the endpoint root from it
 * so the live model-listing endpoint can be built (e.g. `.../v1/models`).
 */
function endpointRoot(baseUrl: string | undefined, fallback: string): string {
  const b = (baseUrl || fallback).replace(/\/$/, '');
  for (const suffix of ['/chat/completions', '/messages', '/responses', '/generateContent']) {
    if (b.endsWith(suffix)) return b.slice(0, -suffix.length);
  }
  return b;
}

export async function listModels(kind: ProviderKind, providerConfig: ProviderConfig): Promise<ModelInfo[]> {
  if (kind !== 'chat') return [];
  const cfg = providerConfig as ChatProvider;
  const key = await resolveProviderApiKey(cfg.vaultSecret, cfg.provider);

  try {
    if (cfg.provider === 'anthropic') {
      const root = cfg.modelsUrl ? (cfg.modelsUrl.replace(/\/$/, '').replace(/\/models$/, '')) : endpointRoot(cfg.baseUrl, 'https://api.anthropic.com/v1/messages');
      const url = `${root}/models`;
      const res = await fetch(url, {
        headers: { 'content-type': 'application/json', 'x-api-key': key ?? '' },
      });
      if (!res.ok) return [];
      const data: any = await res.json();
      const arr = Array.isArray(data?.data) ? data.data : [];
      return arr.map((m: any) => ({
        id: m.id,
        displayName: m.display_name,
        contextWindow: typeof m.context_window === 'number' ? m.context_window : undefined,
      }));
    }

    if (cfg.provider === 'gemini') {
      const base = 'https://generativelanguage.googleapis.com';
      const url = `${base}/v1beta/models?key=${encodeURIComponent(key ?? '')}`;
      const res = await fetch(url, { headers: { 'content-type': 'application/json' } });
      if (!res.ok) return [];
      const data: any = await res.json();
      const arr = Array.isArray(data?.models) ? data.models : [];
      return arr.map((m: any) => {
        const id = m.name?.replace(/^models\//, '') ?? '';
        // Gemini lists e.g. "models/gemini-3-pro-preview"
        const inputLimit = m.inputTokenLimit;
        return { id, displayName: m.displayName, contextWindow: typeof inputLimit === 'number' ? inputLimit : undefined };
      });
    }

    // OpenAI or custom OpenAI-compatible
    const root = cfg.modelsUrl ? (cfg.modelsUrl.replace(/\/$/, '').replace(/\/models$/, '')) : endpointRoot(cfg.baseUrl, 'https://api.openai.com/v1/chat/completions');
    const url = `${root}/models`;
    const res = await fetch(url, { headers: { authorization: `Bearer ${key ?? ''}` } });
    if (!res.ok) return [];
    const data: any = await res.json();
    const arr = Array.isArray(data?.data) ? data.data : [];
    return arr.map((m: any) => ({ id: m.id, displayName: m.id }));
  } catch {
    return [];
  }
}
