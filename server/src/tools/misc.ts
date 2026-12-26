import { registerTool } from './registry.js';
import { safeFetch, assertPublicUrl } from './ssrf.js';
import { resolveSecretForHost, redactSecrets } from '../vault/vault.js';
import { getSetting, setSetting } from '../settings/store.js';
import { createApproval, waitForDecision } from '../permissions/approvals.js';
import { complete } from '../llm/index.js';
import { assertWithinBudget, recordUsage } from '../usage/usage.js';
import { withPathSuffix } from '../lib/url.js';

const SECRET_RE = /\{\{secret:([^}]+)\}\}/g;
const HAS_SECRET = /\{\{secret:/;
const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']);

// ── http_request (vault-secret substitution, SSRF-protected) ────────────────
registerTool({
  name: 'http_request',
  description:
    'Send an HTTP request to a public URL. Header values may reference vault secrets with {{secret:<name or kind>}}; the value is filled server-side, only for hosts the secret is bound to, and is never shown to you.',
  schema: {
    type: 'object',
    properties: {
      url: { type: 'string' },
      method: { type: 'string', enum: [...METHODS] },
      headers: { type: 'object', description: 'string header values' },
      body: { type: 'string' },
      bodyType: { type: 'string', enum: ['json', 'text'] },
    },
    required: ['url'],
  },
  permission: 'dangerous',
  // Reading a public page is harmless; anything that sends data or uses a vault secret asks first.
  askWhen: (input) => {
    const method = String(input.method ?? 'GET').toUpperCase();
    return !(method === 'GET' || method === 'HEAD') || /\{\{\s*secret:/i.test(JSON.stringify(input.headers ?? {}));
  },
  async run(input, ctx) {
    const method = String(input.method ?? 'GET').toUpperCase();
    if (!METHODS.has(method)) return { ok: false, content: `Unsupported method ${method}`, isError: true };
    let url: URL;
    try {
      url = await assertPublicUrl(String(input.url));
    } catch (e) {
      return { ok: false, content: (e as Error).message, isError: true };
    }
    const used: string[] = [];
    const headers: Record<string, string> = {};
    if (input.headers && typeof input.headers === 'object') {
      for (const [k, v] of Object.entries(input.headers as Record<string, unknown>)) {
        let val = String(v ?? '');
        for (const m of [...val.matchAll(SECRET_RE)]) {
          const ref = m[1].trim();
          const resolved = await resolveSecretForHost(ref, url.hostname);
          if (!resolved) return { ok: false, content: `No vault secret "${ref}" is bound to ${url.hostname}.`, isError: true };
          used.push(resolved);
          val = val.split(m[0]).join(resolved);
        }
        headers[k] = val;
      }
    }
    if (HAS_SECRET.test(String(input.body ?? '')) || HAS_SECRET.test(url.toString()) || /%7B%7Bsecret:/i.test(url.toString())) {
      return { ok: false, content: 'Secret placeholders are only allowed in header values.', isError: true };
    }
    const body = typeof input.body === 'string' ? input.body : undefined;
    if (body && input.bodyType !== 'text' && !Object.keys(headers).some((h) => h.toLowerCase() === 'content-type')) {
      headers['Content-Type'] = 'application/json';
    }
    try {
      // Redirects are re-checked per hop and never carry credentials to another origin.
      const res = await safeFetch(url.toString(), { method, headers, body, maxBytes: 1_000_000, signal: ctx.signal });
      const text = redactSecrets(new TextDecoder().decode(res.body), used);
      return {
        ok: res.status < 400,
        content: `HTTP ${res.status}\n${text.slice(0, 12000)}${text.length > 12000 || res.truncated ? '\n...[truncated]' : ''}`,
        data: { status: res.status, body: text.slice(0, 3000) },
        isError: res.status >= 400,
      };
    } catch (e) {
      return { ok: false, content: `request failed: ${(e as Error).message}`, isError: true };
    }
  },
});

// ── image_generate ───────────────────────────────────────────────────────────
/** settings key `image_provider`: { baseUrl?, model?, vaultSecret? } (OpenAI Images-compatible). */
registerTool({
  name: 'image_generate',
  description: 'Generate an image with the configured image provider (OpenAI Images-compatible). Returns an image URL.',
  schema: {
    type: 'object',
    properties: { prompt: { type: 'string' }, size: { type: 'string', enum: ['1024x1024', '1024x1536', '1536x1024'] } },
    required: ['prompt'],
  },
  permission: 'safe', // costs money; bounded by the spend caps in Usage
  async run(input, ctx) {
    await assertWithinBudget();
    const cfg = (await getSetting<{ baseUrl?: string; model?: string; vaultSecret?: string }>('image_provider')) ?? {};
    const url = cfg.baseUrl ? withPathSuffix(cfg.baseUrl, '/images/generations') : 'https://api.openai.com/v1/images/generations';
    const host = new URL(url).hostname;
    const { resolveProviderApiKey } = await import('../settings/providers.js');
    const key = (await resolveProviderApiKey(cfg.vaultSecret, url)) ?? (await resolveSecretForHost('openai', host));
    if (!key) return { ok: false, content: `No image provider key bound to ${host}.`, isError: true };
    const model = cfg.model || 'gpt-image-1';
    const size = ['1024x1024', '1024x1536', '1536x1024'].includes(String(input.size)) ? String(input.size) : '1024x1024';
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({ model, prompt: String(input.prompt), size, n: 1 }),
      signal: ctx.signal,
    });
    if (!res.ok) return { ok: false, content: `image generation failed: HTTP ${res.status} ${(await res.text().catch(() => '')).slice(0, 300)}`, isError: true };
    const json: any = await res.json();
    const item = json.data?.[0];
    const out = item?.url ?? (item?.b64_json ? `data:image/png;base64,${item.b64_json}` : null);
    if (!out) return { ok: false, content: 'No image returned.', isError: true };
    await recordUsage({
      model,
      kind: 'image',
      promptTokens: json.usage?.input_tokens ?? 0,
      completionTokens: json.usage?.output_tokens ?? 0,
      conversationId: ctx.conversationId,
      projectId: ctx.projectId,
    });
    return { ok: true, content: item?.url ? `Image generated: ${item.url}` : 'Image generated (inline data).', data: { url: out } };
  },
});

// ── subagent ─────────────────────────────────────────────────────────────────
registerTool({
  name: 'subagent',
  description: 'Delegate a self-contained research/writing subtask to a sub-agent (no tools) and return only its final summary.',
  schema: {
    type: 'object',
    properties: { task: { type: 'string' }, model: { type: 'string', description: 'optional model id; defaults to the configured default' } },
    required: ['task'],
  },
  permission: 'safe', // costs money; bounded by the spend caps in Usage
  async run(input, ctx) {
    const task = String(input.task ?? '').trim();
    if (!task) return { ok: false, content: 'task required', isError: true };
    if ((ctx.depth ?? 0) >= 3) return { ok: false, content: 'Delegation depth limit reached.', isError: true };
    try {
      const model = (typeof input.model === 'string' && input.model) || (await getSetting<string>('default_model')) || null;
      const out = await complete({
        system: 'You are a sub-agent (Aegis AI). Complete the given task and return ONLY a concise final answer. You have no tools in this sub-run.',
        messages: [{ role: 'user', content: task }],
        model,
        maxTokens: 2000,
        kind: 'subagent',
        conversationId: ctx.conversationId,
        projectId: ctx.projectId,
        signal: ctx.signal,
      });
      return { ok: true, content: out || '(empty subagent response)' };
    } catch (e) {
      return { ok: false, content: `subagent error: ${(e as Error).message}`, isError: true };
    }
  },
});

// ── todo (per conversation) ──────────────────────────────────────────────────
registerTool({
  name: 'todo',
  description: 'Read or replace the task plan (todo list) for this conversation. Pass items to replace the whole list; without items, returns the current list.',
  schema: {
    type: 'object',
    properties: {
      items: {
        type: 'array',
        items: { type: 'object', properties: { content: { type: 'string' }, status: { type: 'string', enum: ['pending', 'in_progress', 'done'] } } },
      },
    },
  },
  permission: 'safe',
  async run(input, ctx) {
    const key = `todos:${ctx.conversationId ?? ctx.agentId ?? 'global'}`;
    if (Array.isArray(input.items)) {
      const items = (input.items as { content?: unknown; status?: unknown }[])
        .map((i) => ({ content: String(i?.content ?? '').slice(0, 500), status: ['pending', 'in_progress', 'done'].includes(String(i?.status)) ? String(i?.status) : 'pending' }))
        .filter((i) => i.content)
        .slice(0, 100);
      await setSetting(key, { items, updated: new Date().toISOString() });
      return { ok: true, content: `Todo list updated (${items.length} items).` };
    }
    const cur = (await getSetting<{ items?: { content: string; status?: string }[] }>(key)) ?? {};
    const items = cur.items ?? [];
    if (!items.length) return { ok: true, content: '(no todos)' };
    return { ok: true, content: items.map((i, n) => `${n + 1}. [${i.status ?? 'pending'}] ${i.content}`).join('\n') };
  },
});

// ── ask_user ─────────────────────────────────────────────────────────────────
registerTool({
  name: 'ask_user',
  description: 'Ask the owner a question and wait for the answer (shown in the approvals inbox). Use sparingly, only when you cannot proceed without input.',
  schema: {
    type: 'object',
    properties: { question: { type: 'string' }, choices: { type: 'array', items: { type: 'string' } } },
    required: ['question'],
  },
  permission: 'safe',
  async run(input, ctx) {
    const question = String(input.question ?? '').trim();
    if (!question) return { ok: false, content: 'question required', isError: true };
    const choices = Array.isArray(input.choices) ? input.choices.map(String).slice(0, 10) : [];
    const id = await createApproval({
      kind: 'question',
      tool: 'ask_user',
      input: { question, choices },
      agentId: ctx.agentId,
      projectId: ctx.projectId,
      conversationId: ctx.conversationId,
    });
    if (ctx.approvalTimeoutMs === 0) return { ok: false, content: `Question queued (${id}); no interactive owner is attached to this run.`, isError: true };
    const decision = await waitForDecision(id, { signal: ctx.signal, timeoutMs: ctx.approvalTimeoutMs });
    if (!decision) return { ok: false, content: 'The owner did not answer in time.', isError: true };
    if (decision.status !== 'approved') return { ok: false, content: 'The owner declined to answer.', isError: true };
    return { ok: true, content: `Owner answered: ${decision.answer ?? '(no text)'}` };
  },
});
