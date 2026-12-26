import type { LlmAdapter, LlmMessage, LlmOptions, LlmEvent } from './types.js';
import { resolveSecretForHost } from '../vault/vault.js';
import { readSse } from './openai.js';

function toAnthropic(messages: LlmMessage[]) {
  const out: any[] = [];
  for (const m of messages) {
    if (m.role === 'system') continue;
    if (m.role === 'assistant' && m.toolCalls?.length) {
      out.push({
        role: 'assistant',
        content: [
          ...(m.content ? [{ type: 'text', text: m.content }] : []),
          ...m.toolCalls.map((tc) => ({
            type: 'tool_use',
            id: tc.id,
            name: tc.name,
            input: safeJson(tc.arguments),
          })),
        ],
      });
      continue;
    }
    if (m.role === 'tool') {
      out.push({
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: m.toolCallId, content: m.content }],
      });
      continue;
    }
    out.push({ role: m.role, content: m.content });
  }
  return out;
}

function safeJson(s: string) {
  try {
    return JSON.parse(s);
  } catch {
    return { raw: s };
  }
}

export const anthropicAdapter: LlmAdapter = {
  id: 'anthropic',
  displayName: 'Anthropic',
  defaultModels: ['claude-opus-4.5', 'claude-sonnet-4.5', 'claude-haiku-4.5'],

  async *stream(messages, opts) {
    let key: string | undefined = opts.apiKey;
    let base: string | undefined = opts.baseUrl;
    if (!key) key = (await resolveSecretForHost('anthropic', 'api.anthropic.com')) ?? undefined;
    if (!key) {
      yield { type: 'error', message: 'No Anthropic API key configured or bound to api.anthropic.com.' };
      return;
    }
    if (!base) base = 'https://api.anthropic.com/v1/messages';
    const body: Record<string, unknown> = {
      model: opts.model,
      max_tokens: opts.maxTokens ?? 4096,
      stream: true,
      messages: toAnthropic(messages),
    };
    if (opts.system) body.system = opts.system;
    if (opts.tools?.length) {
      body.tools = opts.tools.map((t) => ({
        name: t.name,
        description: t.description ?? '',
        input_schema: t.parameters,
      }));
    }
    if (opts.temperature !== undefined) body.temperature = opts.temperature;

    const res = await fetch(base, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': key,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify(body),
      signal: opts.signal,
    });
    if (!res.ok || !res.body) {
      const text = await res.text().catch(() => '');
      yield { type: 'error', message: `Anthropic HTTP ${res.status}: ${text.slice(0, 400)}` };
      return;
    }

    for await (const chunk of readSse(res.body)) {
      let json: any;
      try {
        json = JSON.parse(chunk);
      } catch {
        continue;
      }
      if (json.type === 'content_block_delta' && json.delta) {
        const d = json.delta;
        if (d.type === 'text_delta') yield { type: 'delta', text: d.text };
        if (d.type === 'thinking_delta') yield { type: 'reasoning', text: d.thinking };
        if (d.type === 'signature_delta') yield { type: 'reasoning', text: d.signature };
      }
      if (json.type === 'content_block_start' && json.content_block?.type === 'tool_use') {
        yield {
          type: 'tool_call',
          id: json.content_block.id,
          name: json.content_block.name,
          arguments: JSON.stringify(json.content_block.input ?? {}),
        };
      }
      if (json.type === 'message_delta' && json.usage) {
        const u = json.usage;
        yield { type: 'usage', promptTokens: u.input_tokens ?? 0, completionTokens: u.output_tokens ?? 0 };
      }
    }
    yield { type: 'done' };
  },
};
