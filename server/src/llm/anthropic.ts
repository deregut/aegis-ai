import type { LlmAdapter, LlmMessage } from './types.js';
import { resolveSecretForHost } from '../vault/vault.js';
import { readSse, hostOf } from './sse.js';
import { withPathSuffix } from '../lib/url.js';

const OFFICIAL = 'https://api.anthropic.com/v1/messages';

function safeJson(s: string): unknown {
  try {
    const v = JSON.parse(s || '{}');
    return v && typeof v === 'object' ? v : { value: v };
  } catch {
    return { raw: s };
  }
}

/**
 * Convert to Anthropic Messages: system messages are lifted into `system`,
 * consecutive same-role messages are merged (all tool_results for one
 * assistant turn go into one user message), and empty text blocks dropped.
 */
export function toAnthropic(messages: LlmMessage[]): { system: string[]; messages: any[] } {
  const system: string[] = [];
  const out: { role: 'user' | 'assistant'; content: any[] }[] = [];
  const push = (role: 'user' | 'assistant', blocks: any[]) => {
    if (!blocks.length) return;
    const last = out[out.length - 1];
    if (last && last.role === role) last.content.push(...blocks);
    else out.push({ role, content: blocks });
  };
  for (const m of messages) {
    if (m.role === 'system') {
      if (m.content) system.push(m.content);
      continue;
    }
    if (m.role === 'tool') {
      push('user', [{ type: 'tool_result', tool_use_id: m.toolCallId, content: m.content || '(empty)' }]);
      continue;
    }
    if (m.role === 'assistant') {
      const blocks: any[] = [];
      if (m.content) blocks.push({ type: 'text', text: m.content });
      for (const tc of m.toolCalls ?? []) blocks.push({ type: 'tool_use', id: tc.id, name: tc.name, input: safeJson(tc.arguments) });
      push('assistant', blocks);
      continue;
    }
    const imgs = (m.images ?? []).map((i) => ({ type: 'image', source: { type: 'base64', media_type: i.mime, data: i.data } }));
    if (m.content || imgs.length) push('user', [...imgs, ...(m.content ? [{ type: 'text', text: m.content }] : [])]);
  }
  // Keep simple text-only messages as plain strings (smaller payload, same meaning).
  const messagesOut = out.map((m) =>
    m.content.length === 1 && m.content[0].type === 'text' ? { role: m.role, content: m.content[0].text } : m,
  );
  return { system, messages: messagesOut };
}

export const anthropicAdapter: LlmAdapter = {
  id: 'anthropic',
  displayName: 'Anthropic',
  defaultModels: [],
  async *stream(messages, opts) {
    const url = opts.baseUrl ? withPathSuffix(opts.baseUrl, '/messages') : OFFICIAL;
    const key = opts.apiKey ?? (await resolveSecretForHost('anthropic', hostOf(url))) ?? undefined;
    if (!key) {
      yield { type: 'error', message: `No Anthropic API key configured or bound to ${hostOf(url)}.` };
      return;
    }
    const conv = toAnthropic(messages);
    const systemText = [opts.system, ...conv.system].filter(Boolean).join('\n\n');
    const body: Record<string, unknown> = {
      model: opts.model,
      max_tokens: opts.maxTokens ?? 8192,
      stream: true,
      messages: conv.messages,
    };
    if (systemText) body.system = systemText;
    if (opts.tools?.length) {
      body.tools = opts.tools.map((t) => ({ name: t.name, description: t.description ?? '', input_schema: t.parameters }));
      if (opts.toolChoice === 'required') body.tool_choice = { type: 'any' };
      else if (opts.toolChoice === 'none') body.tool_choice = { type: 'none' };
    }
    // Messages API: temperature is 0–1, and newer models refuse temperature and top_p together.
    if (opts.temperature !== undefined) body.temperature = Math.min(Math.max(opts.temperature, 0), 1);
    else if (opts.topP !== undefined) body.top_p = opts.topP;

    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify(body),
        signal: opts.signal,
      });
    } catch (e) {
      yield { type: 'error', message: `Anthropic request failed: ${(e as Error).message}` };
      return;
    }
    if (!res.ok || !res.body) {
      const text = await res.text().catch(() => '');
      yield { type: 'error', message: `Anthropic HTTP ${res.status}: ${text.slice(0, 400)}` };
      return;
    }

    // tool_use input arrives as input_json_delta fragments per content block index.
    const blocks = new Map<number, { id: string; name: string; json: string; initial: unknown }>();
    let inputTokens = 0;
    let outputTokens = 0;
    let stop = '';
    for await (const chunk of readSse(res.body, opts.signal)) {
      let json: any;
      try {
        json = JSON.parse(chunk);
      } catch {
        continue;
      }
      switch (json.type) {
        case 'message_start':
          inputTokens = (json.message?.usage?.input_tokens ?? 0) + (json.message?.usage?.cache_read_input_tokens ?? 0) + (json.message?.usage?.cache_creation_input_tokens ?? 0);
          outputTokens = json.message?.usage?.output_tokens ?? 0;
          break;
        case 'content_block_start':
          if (json.content_block?.type === 'tool_use') {
            blocks.set(json.index ?? blocks.size, { id: json.content_block.id, name: json.content_block.name, json: '', initial: json.content_block.input });
          }
          break;
        case 'content_block_delta': {
          const d = json.delta ?? {};
          if (d.type === 'text_delta' && d.text) yield { type: 'delta', text: d.text };
          else if (d.type === 'thinking_delta' && d.thinking) yield { type: 'reasoning', text: d.thinking };
          else if (d.type === 'input_json_delta') {
            const b = blocks.get(json.index ?? -1);
            if (b) b.json += d.partial_json ?? '';
          }
          break;
        }
        case 'content_block_stop': {
          const b = blocks.get(json.index ?? -1);
          if (b) {
            const args = b.json ? b.json : JSON.stringify(b.initial ?? {});
            yield { type: 'tool_call', id: b.id, name: b.name, arguments: args || '{}' };
            blocks.delete(json.index);
          }
          break;
        }
        case 'message_delta':
          if (json.usage) {
            if (typeof json.usage.input_tokens === 'number') inputTokens = json.usage.input_tokens;
            if (typeof json.usage.output_tokens === 'number') outputTokens = json.usage.output_tokens;
          }
          if (json.delta?.stop_reason) stop = json.delta.stop_reason;
          break;
        case 'error':
          yield { type: 'error', message: `Anthropic stream error: ${json.error?.message ?? 'unknown'}` };
          return;
      }
    }
    // Blocks whose stop event never arrived (truncated stream) still surface.
    for (const b of blocks.values()) yield { type: 'tool_call', id: b.id, name: b.name, arguments: b.json || JSON.stringify(b.initial ?? {}) };
    if (inputTokens || outputTokens) yield { type: 'usage', promptTokens: inputTokens, completionTokens: outputTokens };
    if (stop === 'max_tokens') yield { type: 'stop', reason: 'length' };
    yield { type: 'done' };
  },
};
