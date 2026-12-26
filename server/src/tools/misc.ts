import { registerTool } from './registry.js';
import { assertPublicUrl } from './ssrf.js';
import { resolveSecretForHost } from '../vault/vault.js';
import { db } from '../db/client.js';
import { settings } from '../db/schema.js';
import { eq } from 'drizzle-orm';

async function getSetting(key: string): Promise<any> {
  const rows = await db.select().from(settings).where(eq(settings.key, key));
  return rows.length ? rows[0].value : undefined;
}

async function setSetting(key: string, value: any) {
  await db.insert(settings).values({ key, value }).onConflictDoUpdate({ target: settings.key, set: { value, updatedAt: new Date() } });
}

// ── http_request (Vault-secret substitution, SSRF-protected) ────────────────
registerTool({
  name: 'http_request',
  description:
    'Send an arbitrary HTTP request. Header values may reference vault secrets with {{secret:<kind>}} placeholders; real values are filled server-side and never shown to you. SSRF-protected.',
  schema: {
    type: 'object',
    properties: {
      url: { type: 'string' },
      method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'] },
      headers: { type: 'object' },
      body: { type: 'string' },
      bodyType: { type: 'string', enum: ['json', 'text'] },
    },
    required: ['url'],
  },
  permission: 'dangerous',
  async run(input) {
    let url: URL;
    try {
      url = await assertPublicUrl(String(input.url));
    } catch (e) {
      return { ok: false, content: (e as Error).message, isError: true };
    }
    const headers: Record<string, string> = {};
    if (input.headers && typeof input.headers === 'object') {
      for (const [k, v] of Object.entries(input.headers as Record<string, string>)) {
        let val = v;
        const match = /\{\{secret:([^}]+)\}\}/.exec(v);
        if (match) {
          const resolved = await resolveSecretForHost(match[1], url.hostname);
          if (!resolved) return { ok: false, content: `No secret kind "${match[1]}" bound to ${url.hostname}.`, isError: true };
          val = v.replace(match[0], resolved);
        }
        headers[k] = val;
      }
    }
    const body = input.body as string | undefined;
    const res = await fetch(url.toString(), {
      method: String(input.method ?? 'GET'),
      headers,
      body: body ? (input.bodyType === 'text' ? body : body) : undefined,
    });
    const text = await res.text();
    return { ok: true, content: `HTTP ${res.status}\n${text.slice(0, 12000)}`, data: { status: res.status, body: text.slice(0, 3000) } };
  },
});

// ── image_generate ───────────────────────────────────────────────────────────
registerTool({
  name: 'image_generate',
  description: 'Generate an image with the configured image provider (OpenAI Images-compatible).',
  schema: { type: 'object', properties: { prompt: { type: 'string' }, size: { type: 'string' } }, required: ['prompt'] },
  permission: 'safe',
  async run(input) {
    const key = await resolveSecretForHost('openai', 'api.openai.com');
    if (!key) return { ok: false, content: 'No image provider key configured.', isError: true };
    const res = await fetch('https://api.openai.com/v1/images/generations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({ model: 'dall-e-3', prompt: String(input.prompt), size: String(input.size ?? '1024x1024'), n: 1 }),
    });
    if (!res.ok) return { ok: false, content: `image generate failed: ${res.status}`, isError: true };
    const json: any = await res.json();
    const url = json.data?.[0]?.url;
    if (!url) return { ok: false, content: 'No image returned.', isError: true };
    return { ok: true, content: `Image generated: ${url}`, data: { url } };
  },
});

// ── subagent ─────────────────────────────────────────────────────────────────
registerTool({
  name: 'subagent',
  description: 'Dispatch a self-contained research/lookup subtask to a sub-agent and return only its final summary.',
  schema: { type: 'object', properties: { task: { type: 'string' }, maxSteps: { type: 'integer' } }, required: ['task'] },
  permission: 'dangerous',
  async run(input) {
    const task = String(input.task);
    // Single-shot delegated LLM call using the configured default model.
    const model = (await getSetting('default_model')) ?? 'gpt-5.1';
    const system = 'You are a sub-agent (Aegis AI). Complete the given task and return ONLY a concise final summary. You do not have tools in this sub-run.';
    const key = await resolveSecretForHost('openai', 'api.openai.com');
    if (!key) return { ok: false, content: 'No LLM key for subagent.', isError: true };
    try {
      const res = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
        body: JSON.stringify({ model, messages: [{ role: 'system', content: system }, { role: 'user', content: task }], max_tokens: 800 }),
      });
      const json: any = await res.json();
      const out = json?.choices?.[0]?.message?.content;
      return { ok: true, content: String(out ?? '(empty subagent response)') };
    } catch (e) {
      return { ok: false, content: `subagent error: ${(e as Error).message}`, isError: true };
    }
  },
});

// ── todo ─────────────────────────────────────────────────────────────────────
registerTool({
  name: 'todo',
  description: 'Read or replace the task plan (todo list). Pass items to replace the whole list; without items, returns the current list.',
  schema: {
    type: 'object',
    properties: {
      items: { type: 'array', items: { type: 'object', properties: { content: { type: 'string' }, status: { type: 'string' } } } },
    },
  },
  permission: 'safe',
  async run(input) {
    const key = '_todos';
    if (input.items) {
      await setSetting(key, { items: input.items, updated: new Date().toISOString() });
      return { ok: true, content: 'Todo list updated.' };
    }
    const cur = (await getSetting(key)) ?? { items: [] };
    const items = cur.items as { content: string; status?: string }[] ?? [];
    if (!items.length) return { ok: true, content: '(no todos)' };
    return { ok: true, content: items.map((i, n) => `${n + 1}. [${i.status ?? 'pending'}] ${i.content}`).join('\n') };
  },
});

// ── ask_user ─────────────────────────────────────────────────────────────────
registerTool({
  name: 'ask_user',
  description: 'Ask the owner a question. Blocks until they answer (approval-required).',
  schema: { type: 'object', properties: { question: { type: 'string' }, choices: { type: 'array', items: { type: 'string' } } }, required: ['question'] },
  permission: 'dangerous',
  async run(input) {
    return { ok: true, content: `QUESTION to owner: ${input.question}\n(Please wait for the owner’s answer before continuing.)` };
  },
});
