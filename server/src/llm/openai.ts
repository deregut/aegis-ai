import type { LlmAdapter, LlmMessage, LlmToolCall } from './types.js';
import { resolveSecretForHost } from '../vault/vault.js';
import { readSse, hostOf } from './sse.js';

export { readSse };

const OFFICIAL = 'https://api.openai.com/v1/chat/completions';

function toOpenAi(messages: LlmMessage[]) {
  return messages.map((m) => {
    if (m.role === 'assistant' && m.toolCalls?.length) {
      return {
        role: 'assistant',
        content: m.content || null,
        tool_calls: m.toolCalls.map((tc) => ({ id: tc.id, type: 'function', function: { name: tc.name, arguments: tc.arguments || '{}' } })),
      };
    }
    if (m.role === 'tool') return { role: 'tool', tool_call_id: m.toolCallId, content: m.content };
    if (m.role === 'user' && m.images?.length) {
      return {
        role: 'user',
        content: [{ type: 'text', text: m.content || ' ' }, ...m.images.map((i) => ({ type: 'image_url', image_url: { url: `data:${i.mime};base64,${i.data}` } }))],
      };
    }
    return { role: m.role, content: m.content };
  });
}

/** Accept either a full endpoint (…/chat/completions) or an API root (…/v1). */
export function chatCompletionsUrl(baseUrl?: string): string {
  if (!baseUrl) return OFFICIAL;
  const b = baseUrl.replace(/\/+$/, '');
  return b.endsWith('/chat/completions') ? b : `${b}/chat/completions`;
}

export const openaiAdapter: LlmAdapter = {
  id: 'openai',
  displayName: 'OpenAI',
  defaultModels: [],
  async *stream(messages, opts) {
    const url = chatCompletionsUrl(opts.baseUrl);
    const official = hostOf(url) === 'api.openai.com';
    const compatible = !official || opts.provider === 'openai-compatible' || opts.provider === 'custom';
    // Fallback key lookup is domain-bound: a key bound to api.openai.com is
    // never sent to a custom base URL.
    const key = opts.apiKey ?? (await resolveSecretForHost('openai', hostOf(url))) ?? undefined;
    if (!key && official) {
      yield { type: 'error', message: 'No OpenAI API key configured or bound to api.openai.com.' };
      return;
    }

    const body: Record<string, unknown> = {
      model: opts.model,
      stream: true,
      messages: [...(opts.system ? [{ role: 'system', content: opts.system }] : []), ...toOpenAi(messages)],
    };
    if (!compatible) body.stream_options = { include_usage: true };
    if (opts.tools?.length) {
      body.tools = opts.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
      if (opts.toolChoice) body.tool_choice = opts.toolChoice;
    }
    // OpenAI's own reasoning models (o-series, gpt-5) reject sampling parameters; everything else gets them.
    const fixedSampling = official && /^(o\d|gpt-5)/i.test(opts.model);
    if (!fixedSampling) {
      if (opts.temperature !== undefined) body.temperature = opts.temperature;
      if (opts.topP !== undefined) body.top_p = opts.topP;
    }
    if (opts.maxTokens) {
      // Official API: max_tokens is rejected by reasoning models; compatible servers mostly only know max_tokens.
      if (compatible) body.max_tokens = opts.maxTokens;
      else body.max_completion_tokens = opts.maxTokens;
    }

    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
        body: JSON.stringify(body),
        signal: opts.signal,
      });
    } catch (e) {
      yield { type: 'error', message: `OpenAI request failed: ${(e as Error).message}` };
      return;
    }
    if (!res.ok || !res.body) {
      const text = await res.text().catch(() => '');
      yield { type: 'error', message: `OpenAI HTTP ${res.status}: ${text.slice(0, 400)}` };
      return;
    }

    // Streamed tool calls carry `id`/`name` only in their first chunk; later
    // chunks are keyed by `index`. Accumulate by index and emit complete calls.
    const calls = new Map<number, LlmToolCall>();
    let pendingReasoning = '';
    let finish = '';
    for await (const chunk of readSse(res.body, opts.signal)) {
      if (chunk === '[DONE]') break;
      let json: any;
      try {
        json = JSON.parse(chunk);
      } catch {
        continue;
      }
      if (json?.error) {
        yield { type: 'error', message: `OpenAI stream error: ${json.error.message ?? JSON.stringify(json.error).slice(0, 300)}` };
        return;
      }
      const choice = json?.choices?.[0];
      const d = choice?.delta;
      if (d) {
        const r = d.reasoning_content ?? d.reasoning;
        if (typeof r === 'string' && r) {
          pendingReasoning += r;
          if (pendingReasoning.length >= 64) {
            yield { type: 'reasoning', text: pendingReasoning };
            pendingReasoning = '';
          }
        }
        if (d.content) yield { type: 'delta', text: d.content };
        if (Array.isArray(d.tool_calls)) {
          for (const tc of d.tool_calls) {
            const idx = typeof tc.index === 'number' ? tc.index : calls.size;
            const cur = calls.get(idx) ?? { id: '', name: '', arguments: '' };
            if (tc.id) cur.id = tc.id;
            if (tc.function?.name) cur.name += tc.function.name;
            if (tc.function?.arguments) cur.arguments += tc.function.arguments;
            calls.set(idx, cur);
          }
        }
      }
      if (choice?.finish_reason) finish = choice.finish_reason;
      if (json?.usage) {
        yield { type: 'usage', promptTokens: json.usage.prompt_tokens ?? 0, completionTokens: json.usage.completion_tokens ?? 0 };
      }
    }
    if (pendingReasoning) yield { type: 'reasoning', text: pendingReasoning };
    for (const [idx, c] of [...calls.entries()].sort((a, b) => a[0] - b[0])) {
      yield { type: 'tool_call', id: c.id || `call_${idx}_${crypto.randomUUID().slice(0, 8)}`, name: c.name, arguments: c.arguments || '{}' };
    }
    if (finish && finish !== 'stop' && finish !== 'tool_calls') yield { type: 'stop', reason: finish };
    yield { type: 'done' };
  },
};
