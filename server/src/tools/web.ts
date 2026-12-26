import { registerTool } from './registry.js';
import { safeFetch } from './ssrf.js';
import { getSetting } from '../settings/store.js';
import { resolveSecretRef } from '../vault/vault.js';

const MAX_FETCH_BYTES = 4_000_000; // 4MB

function decodeEntities(s: string): string {
  return s
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_m, n) => String.fromCodePoint(Number(n)));
}

export function stripHtml(html: string): string {
  return decodeEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr)[^>]*>/gi, '\n')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/[ \t\f\v\r]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n\n')
    .trim();
}

registerTool({
  name: 'web_fetch',
  description: 'Fetch a public web page and return its visible text. Use for reading pages on the web.',
  schema: {
    type: 'object',
    properties: {
      url: { type: 'string', description: 'http(s) URL to fetch' },
      maxChars: { type: 'integer', description: 'Maximum characters to return (default 8000, max 20000)' },
    },
    required: ['url'],
  },
  permission: 'readonly',
  readonly: true,
  async run(input, ctx) {
    let res;
    try {
      res = await safeFetch(String(input.url ?? ''), {
        maxBytes: MAX_FETCH_BYTES,
        signal: ctx.signal,
        headers: { 'user-agent': 'AegisAI/1.1 (+web_fetch)', accept: 'text/html,application/xhtml+xml,application/json,text/plain;q=0.9,*/*;q=0.5' },
      });
    } catch (e) {
      return { ok: false, content: (e as Error).message, isError: true };
    }
    if (res.status < 200 || res.status >= 300) return { ok: false, content: `HTTP ${res.status}`, isError: true };
    const ct = res.headers.get('content-type') ?? '';
    const raw = new TextDecoder().decode(res.body);
    let text: string;
    if (ct.includes('json')) {
      try {
        text = JSON.stringify(JSON.parse(raw), null, 2);
      } catch {
        text = raw;
      }
    } else if (/text|html|xml|markdown/.test(ct) || !ct) {
      text = ct.includes('html') || /^\s*</.test(raw) ? stripHtml(raw) : raw;
    } else {
      return { ok: false, content: `Unsupported content-type: ${ct}`, isError: true };
    }
    const max = Math.min(Math.max(Number(input.maxChars) || 8000, 100), 20000);
    const sliced = text.slice(0, max);
    const cut = sliced.length < text.length || res.truncated;
    return { ok: true, content: cut ? sliced + '\n...[truncated]' : sliced, data: { url: res.url, status: res.status } };
  },
});

/** settings key `search_provider`: { provider: 'tavily' | 'serper' | 'jina' | 'searxng', vaultSecret?: '<secret name or id>', baseUrl?: '<SearXNG instance>' } */
interface SearchConfig {
  provider: 'tavily' | 'serper' | 'jina' | 'searxng';
  /** API key secret; optional for SearXNG */
  vaultSecret?: string;
  /** SearXNG instance URL (required for searxng) */
  baseUrl?: string;
}

interface SearchHit {
  title: string;
  url: string;
  snippet: string;
}

async function search(cfg: SearchConfig, q: string, max: number, signal?: AbortSignal): Promise<SearchHit[]> {
  if (cfg.provider === 'jina') {
    const key = await resolveSecretRef(cfg.vaultSecret, 's.jina.ai');
    if (!key) throw new Error('search key not found or not bound to s.jina.ai');
    const res = await fetch(`https://s.jina.ai/?q=${encodeURIComponent(q)}`, {
      headers: { accept: 'application/json', authorization: `Bearer ${key}`, 'x-respond-with': 'no-content' },
      signal,
    });
    if (!res.ok) throw new Error(`jina HTTP ${res.status}`);
    const j: any = await res.json();
    return (Array.isArray(j.data) ? j.data : []).slice(0, max).map((r: any) => ({ title: r.title ?? '', url: r.url ?? '', snippet: r.description ?? r.content ?? '' }));
  }
  if (cfg.provider === 'searxng') {
    if (!cfg.baseUrl) throw new Error('SearXNG URL not set');
    const base = cfg.baseUrl.trim().replace(/\/+$/, '').replace(/\/search$/, '');
    const host = new URL(base).hostname;
    const key = cfg.vaultSecret ? await resolveSecretRef(cfg.vaultSecret, host) : null;
    const res = await fetch(`${base}/search?q=${encodeURIComponent(q)}&format=json`, {
      headers: { accept: 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
      signal,
    });
    if (res.status === 403) throw new Error('SearXNG HTTP 403: enable the json format under search.formats in its settings.yml');
    if (!res.ok) throw new Error(`searxng HTTP ${res.status}`);
    const j: any = await res.json();
    return (j.results ?? []).slice(0, max).map((r: any) => ({ title: r.title ?? '', url: r.url ?? '', snippet: r.content ?? '' }));
  }
  if (cfg.provider === 'tavily') {
    const key = await resolveSecretRef(cfg.vaultSecret, 'api.tavily.com');
    if (!key) throw new Error('search key not found or not bound to api.tavily.com');
    const res = await fetch('https://api.tavily.com/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({ query: q, max_results: max }),
      signal,
    });
    if (!res.ok) throw new Error(`tavily HTTP ${res.status}`);
    const j: any = await res.json();
    return (j.results ?? []).map((r: any) => ({ title: r.title, url: r.url, snippet: r.content ?? '' }));
  }
  if (cfg.provider === 'serper') {
    const key = await resolveSecretRef(cfg.vaultSecret, 'google.serper.dev');
    if (!key) throw new Error('search key not found or not bound to google.serper.dev');
    const res = await fetch('https://google.serper.dev/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': key },
      body: JSON.stringify({ q, num: max }),
      signal,
    });
    if (!res.ok) throw new Error(`serper HTTP ${res.status}`);
    const j: any = await res.json();
    return (j.organic ?? []).map((r: any) => ({ title: r.title, url: r.link, snippet: r.snippet ?? '' }));
  }
  throw new Error(`unknown search provider ${(cfg as any).provider}`);
}

registerTool({
  name: 'web_search',
  description: 'Search the web. Returns title, URL and snippet for each result.',
  schema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'search keywords' },
      maxResults: { type: 'integer', description: 'number of results (1-10, default 5)' },
    },
    required: ['query'],
  },
  permission: 'readonly',
  readonly: true,
  async run(input, ctx) {
    const q = String(input.query ?? '').trim();
    if (!q) return { ok: false, content: 'query required', isError: true };
    const max = Math.min(Math.max(Number(input.maxResults) || 5, 1), 10);
    const cfg = await getSetting<SearchConfig>('search_provider');
    if (!cfg?.provider || (cfg.provider === 'searxng' ? !cfg.baseUrl : !cfg.vaultSecret)) {
      return {
        ok: false,
        isError: true,
        content: 'Web search is not configured. In Settings choose a search provider (Tavily, Serper, Jina or SearXNG) and enter its API key or URL.',
      };
    }
    try {
      const hits = (await search(cfg, q, max, ctx.signal)).slice(0, max);
      if (!hits.length) return { ok: true, content: '(no results)', data: [] };
      return { ok: true, content: hits.map((h, i) => `[${i + 1}] ${h.title}\n${h.url}\n${h.snippet}`).join('\n\n'), data: hits };
    } catch (e) {
      return { ok: false, content: `web_search failed: ${(e as Error).message}`, isError: true };
    }
  },
});
