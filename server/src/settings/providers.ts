import { db } from '../db/client.js';
import { settings } from '../db/schema.js';
import { eq } from 'drizzle-orm';
import { resolveSecretRef } from '../vault/vault.js';

export type ProviderKind = 'chat' | 'embedding' | 'rerank';

export interface ChatProvider {
  id: string;
  kind: 'chat';
  /** API format: openai (Chat Completions) | anthropic (Messages) | gemini (generateContent); other ids are treated as Chat Completions */
  provider: string;
  /** models the owner enabled on this provider; `model` is kept as the first one for older configs */
  models?: string[];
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

const DEFAULT_ENDPOINTS: Record<string, string> = {
  openai: 'https://api.openai.com/v1/chat/completions',
  anthropic: 'https://api.anthropic.com/v1/messages',
  gemini: 'https://generativelanguage.googleapis.com/v1beta',
};

/** Any provider other than the three native APIs speaks the OpenAI Chat Completions protocol. */
export function isCompatibleProvider(provider: string): boolean {
  return provider !== 'openai' && provider !== 'anthropic' && provider !== 'gemini';
}

export function adapterIdFor(cfg: Pick<ChatProvider, 'provider'>): 'openai' | 'anthropic' | 'gemini' {
  if (cfg.provider === 'anthropic') return 'anthropic';
  if (cfg.provider === 'gemini') return 'gemini';
  return 'openai';
}

function familyOf(model: string): ChatProvider['provider'] | null {
  const m = model.toLowerCase();
  if (m.startsWith('claude')) return 'anthropic';
  if (m.startsWith('gemini')) return 'gemini';
  if (/^(gpt|o\d|chatgpt|text-)/.test(m)) return 'openai';
  return null;
}

/**
 * Pick the provider config for a requested model (or provider id/name):
 *   1. exact provider id / name match
 *   2. a provider whose configured model equals the requested model
 *   3. a provider of the model's family (claude → anthropic, gemini → gemini, gpt/o* → openai),
 *      else an OpenAI-compatible relay, else the family's native adapter
 *   4. unknown model family: a relay if configured, else the first enabled provider
 * Providers with an empty model never match by model.
 */
export async function getChatProvider(model?: string, hintProvider?: string): Promise<{ cfg?: ChatProvider; adapterId: 'openai' | 'anthropic' | 'gemini' }> {
  const list = (await getEnabledProviders('chat')) as ChatProvider[];
  if (hintProvider) {
    const hit = list.find((p) => p.id === hintProvider || p.name === hintProvider);
    if (hit) return { cfg: hit, adapterId: adapterIdFor(hit) };
  }
  if (model) {
    const m = model.toLowerCase();
    const exact = list.find((p) => p.id.toLowerCase() === m || p.name.toLowerCase() === m || (p.model && p.model.toLowerCase() === m) || (p.models ?? []).some((x) => x.toLowerCase() === m));
    if (exact) return { cfg: exact, adapterId: adapterIdFor(exact) };
    const fam = familyOf(model);
    if (fam) {
      const hit = list.find((p) => p.provider === fam);
      if (hit) return { cfg: hit, adapterId: adapterIdFor(hit) };
      // No provider of that family: an OpenAI-compatible relay can usually serve it.
      const relay = list.find((p) => isCompatibleProvider(p.provider));
      if (relay) return { cfg: relay, adapterId: 'openai' };
      // Otherwise the family's native adapter with a domain-bound vault key.
      return { adapterId: fam as 'openai' | 'anthropic' | 'gemini' };
    }
  }
  const fallback = (model ? list.find((p) => isCompatibleProvider(p.provider)) : undefined) ?? list[0];
  if (fallback) return { cfg: fallback, adapterId: adapterIdFor(fallback) };
  return { adapterId: 'openai' };
}

/** Default endpoints of embedding / rerank providers (for binding a typed key to its host). */
const DEFAULT_AUX_ENDPOINTS: Record<string, string> = {
  cohere: 'https://api.cohere.com/v2/embed',
  voyage: 'https://api.voyageai.com/v1/embeddings',
  jina: 'https://api.jina.ai/v1/embeddings',
};

/** Hostname a provider's key may be sent to, or null when it can't be determined (custom without base URL). */
export function providerKeyHost(kind: ProviderKind, cfg: { provider: string; baseUrl?: string }): string | null {
  const url =
    cfg.baseUrl ||
    (kind === 'chat' ? DEFAULT_ENDPOINTS[cfg.provider] : DEFAULT_AUX_ENDPOINTS[cfg.provider] ?? (cfg.provider === 'openai' ? 'https://api.openai.com/v1' : undefined));
  if (!url) return null;
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

/** The endpoint a provider config calls (used to bind its key to that host). */
export function providerEndpoint(cfg: Pick<ChatProvider, 'provider' | 'baseUrl'>): string {
  return cfg.baseUrl || DEFAULT_ENDPOINTS[cfg.provider] || DEFAULT_ENDPOINTS.openai;
}

/** Key for an owner-configured provider: by secret id/name, domain-checked against `endpoint`. */
export async function resolveProviderApiKey(vaultSecret: string | undefined, endpoint: string): Promise<string | undefined> {
  if (!vaultSecret) return undefined;
  let host = '';
  try {
    host = new URL(endpoint).hostname;
  } catch {
    return undefined;
  }
  return (await resolveSecretRef(vaultSecret, host)) ?? undefined;
}

export interface ChatRuntime {
  adapterId: 'openai' | 'anthropic' | 'gemini';
  model: string;
  apiKey?: string;
  baseUrl?: string;
  providerKind?: string;
}

/**
 * Everything needed to call a chat model. An explicitly requested model always
 * wins; the provider's configured model is only the default.
 */
export async function resolveChatRuntime(requestedModel?: string | null, fallbackModel?: string | null): Promise<ChatRuntime> {
  const { cfg, adapterId } = await getChatProvider(requestedModel ?? undefined);
  // No built-in chat services: every call goes through a provider the owner configured.
  if (!cfg) throw new Error('No chat model configured. Add one in Settings → Chat models.');
  const model = requestedModel || fallbackModel || cfg.model || cfg.models?.[0] || '';
  if (!model) throw new Error(`Chat provider "${cfg.name || cfg.id}" has no model set. Pick one in Settings → Chat models.`);
  return {
    adapterId,
    model,
    apiKey: await resolveProviderApiKey(cfg.vaultSecret, providerEndpoint(cfg)),
    baseUrl: cfg.baseUrl || undefined,
    providerKind: isCompatibleProvider(cfg.provider) ? 'openai-compatible' : cfg.provider,
  };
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

/**
 * List a chat provider's models. `apiKeyOverride` is a key the owner just typed
 * (not saved yet); otherwise the provider's stored key is used.
 */
export async function listModels(kind: ProviderKind, providerConfig: ProviderConfig, apiKeyOverride?: string): Promise<ModelInfo[]> {
  if (kind !== 'chat') return [];
  const cfg = providerConfig as ChatProvider;
  const key = apiKeyOverride || (await resolveProviderApiKey(cfg.vaultSecret, cfg.modelsUrl || providerEndpoint(cfg)));

  try {
    if (cfg.provider === 'anthropic') {
      const root = cfg.modelsUrl ? (cfg.modelsUrl.replace(/\/$/, '').replace(/\/models$/, '')) : endpointRoot(cfg.baseUrl, 'https://api.anthropic.com/v1/messages');
      const url = `${root}/models`;
      const res = await fetch(url, {
        headers: { 'content-type': 'application/json', 'x-api-key': key ?? '', 'anthropic-version': '2023-06-01' },
      });
      if (!res.ok) throw new Error(`GET ${url} → HTTP ${res.status} ${(await res.text().catch(() => '')).slice(0, 200)}`);
      const data: any = await res.json();
      const arr = Array.isArray(data?.data) ? data.data : [];
      return arr.map((m: any) => ({
        id: m.id,
        displayName: m.display_name,
        contextWindow: typeof m.context_window === 'number' ? m.context_window : undefined,
      }));
    }

    if (cfg.provider === 'gemini') {
      const root = (cfg.baseUrl || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '').replace(/\/models$/, '');
      const url = `${root}/models?pageSize=1000`;
      const res = await fetch(url, { headers: { 'content-type': 'application/json', 'x-goog-api-key': key ?? '' } });
      if (!res.ok) throw new Error(`GET ${url} → HTTP ${res.status} ${(await res.text().catch(() => '')).slice(0, 200)}`);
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
    if (!res.ok) throw new Error(`GET ${url} → HTTP ${res.status} ${(await res.text().catch(() => '')).slice(0, 200)}`);
    const data: any = await res.json();
    const arr = Array.isArray(data?.data) ? data.data : Array.isArray(data) ? data : [];
    return arr.map((m: any) => ({ id: m.id, displayName: m.id }));
  } catch (e) {
    throw new Error((e as Error).message || 'could not list models');
  }
}
