import { registerTool } from './registry.js';
import { assertPublicUrl } from './ssrf.js';

const MAX_FETCH_BYTES = 4_000_000; // 4MB
const MAX_REDIRECTS = 5;

async function fetchWithRedirects(url: URL, redirects = 0): Promise<Response> {
  if (redirects > MAX_REDIRECTS) throw new Error('too many redirects');
  const res = await fetch(url.toString());
  if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
    const next = new URL(res.headers.get('location')!, url);
    await assertPublicUrl(next.toString());
    return fetchWithRedirects(next, redirects + 1);
  }
  return res;
}

function stripHtml(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

registerTool({
  name: 'web_fetch',
  description: 'Fetch a web page and return its visible text. Use for reading pages on the web.',
  schema: {
    type: 'object',
    properties: {
      url: { type: 'string', description: 'http(s) URL to fetch' },
      maxChars: { type: 'integer', description: 'Maximum characters to return (default 8000)' },
    },
    required: ['url'],
  },
  permission: 'readonly',
  readonly: true,
  async run(input) {
    const raw = String(input.url ?? '');
    let url: URL;
    try {
      url = await assertPublicUrl(raw);
    } catch (e) {
      return { ok: false, content: (e as Error).message, isError: true };
    }
    const res = await fetchWithRedirects(url);
    if (!res.ok) return { ok: false, content: `HTTP ${res.status}`, isError: true };
    const ct = res.headers.get('content-type') ?? '';
    let text = '';
    if (ct.includes('json')) {
      text = JSON.stringify(await res.json(), null, 2);
    } else if (ct.includes('text') || ct.includes('html') || ct.includes('xml') || ct.includes('markdown') || ct.includes('md')) {
      const rawText = await res.text();
      text = ct.includes('html') ? stripHtml(rawText) : rawText;
    } else {
      return { ok: false, content: `Unsupported content-type: ${ct}`, isError: true };
    }
    const max = Math.min(Number(input.maxChars) || 8000, 20000);
    const sliced = text.slice(0, max);
    return { ok: true, content: sliced.length < text.length ? sliced + '\n...[truncated]' : sliced };
  },
});

registerTool({
  name: 'web_search',
  description: 'Search the web. Returns title, URL and snippet for each result.',
  schema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'search keywords' },
      maxResults: { type: 'integer', description: 'number of results (1-10)', default: 5 },
    },
    required: ['query'],
  },
  permission: 'readonly',
  readonly: true,
  async run(input) {
    const q = String(input.query ?? '');
    const max = Math.min(Math.max(Number(input.maxResults) || 5, 1), 10);
    // Fallback: no built-in search engine dependency — this is a placeholder
    // that a configured search provider (e.g. a Tavily/Brave/Serper key in
    // the vault) would back. Without a provider, we return a helpful message.
    return {
      ok: true,
      content:
        'Web search requires a search provider API key. Configure one in the vault (kind "search") ' +
        `and it will be used here. Query: "${q}" (max ${max}).`,
    };
  },
});
