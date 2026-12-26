import type { LlmAdapter, LlmMessage, LlmOptions, LlmEvent } from './types.js';
import { resolveSecretForHost } from '../vault/vault.js';

function toOpenAi(messages: LlmMessage[]) {
  return messages.map((m) => {
    if (m.role === 'assistant' && m.toolCalls?.length) {
      return {
        role: 'assistant',
        content: m.content || null,
        tool_calls: m.toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: { name: tc.name, arguments: tc.arguments },
        })),
      };
    }
    if (m.role === 'tool') {
      return { role: 'tool', tool_call_id: m.toolCallId, content: m.content };
    }
    return { role: m.role, content: m.content };
  });
}

export const openaiAdapter: LlmAdapter = {
  id: 'openai',
  displayName: 'OpenAI',
  defaultModels: ['gpt-5.1', 'gpt-5', 'gpt-4o', 'gpt-4o-mini'],

  async *stream(messages, opts) {
    let key: string | undefined = opts.apiKey;
    let base: string | undefined = opts.baseUrl;
    if (!base) {
      base = opts.provider === 'openai-responses'
        ? 'https://api.openai.com/v1/responses'
        : 'https://api.openai.com/v1/chat/completions';
    }
    if (!key) {
      key = (await resolveSecretForHost('openai', 'api.openai.com')) ?? undefined;
    }
    // Only require a key when calling the official OpenAI endpoint; self-hosted /
    // OpenAI-compatible endpoints may not need one.
    if (!key && base.includes('api.openai.com')) {
      yield { type: 'error', message: 'No OpenAI API key configured or bound to api.openai.com.' };
      return;
    }

    const compatible = opts.provider === 'openai-compatible' || opts.provider === 'custom';
    const body: Record<string, unknown> = {
      model: opts.model,
      stream: true,
    };
    if (!compatible) {
      body.stream_options = { include_usage: true };
    }
    if (!compatible) {
      if (opts.system) body.instructions = opts.system;
    } else {
      if (opts.system) body.messages = [{ role: 'system', content: opts.system }, ...toOpenAi(messages)];
    }
    if (!body.messages) body.messages = toOpenAi(messages);
    if (opts.tools?.length) {
      body.tools = opts.tools.map((t) => ({
        type: 'function',
        function: { name: t.name, description: t.description, parameters: t.parameters },
      }));
    }
    if (opts.temperature !== undefined) body.temperature = opts.temperature;
    if (opts.maxTokens) body.max_tokens = opts.maxTokens;
    if (opts.maxTokens && !compatible) body.max_completion_tokens = opts.maxTokens;

    const res = await fetch(base, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify(body),
      signal: opts.signal,
    });
    if (!res.ok || !res.body) {
      const text = await res.text().catch(() => '');
      yield { type: 'error', message: `OpenAI HTTP ${res.status}: ${text.slice(0, 400)}` };
      return;
    }

    let pendingReasoning = '';
    for await (const chunk of readSse(res.body)) {
      if (chunk === '[DONE]') break;
      let json: any;
      try {
        json = JSON.parse(chunk);
      } catch {
        continue;
      }
      const choice = json?.choices?.[0];
      if (choice?.delta) {
        const d = choice.delta;
        if (d.reasoning_content || d.reasoning) {
          const r = d.reasoning_content ?? d.reasoning;
          pendingReasoning += r;
          if (pendingReasoning.length >= 64) {
            yield { type: 'reasoning', text: pendingReasoning };
            pendingReasoning = '';
          }
        }
        if (d.content) yield { type: 'delta', text: d.content };
        if (d.tool_calls) {
          for (const tc of d.tool_calls) {
            yield {
              type: 'tool_call',
              id: tc.id,
              name: tc.function?.name ?? '',
              arguments: tc.function?.arguments ?? '',
            };
          }
        }
      }
      if (json?.usage) {
        yield { type: 'usage', promptTokens: json.usage.prompt_tokens ?? 0, completionTokens: json.usage.completion_tokens ?? 0 };
      }
    }
    if (pendingReasoning) yield { type: 'reasoning', text: pendingReasoning };
    yield { type: 'done' };
  },
};

export async function* readSse(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).replace(/\r$/, '');
        buffer = buffer.slice(idx + 1);
        if (line.startsWith('data:')) yield line.slice(5).trim();
      }
    }
    if (buffer.trim()) {
      const line = buffer.trim();
      if (line.startsWith('data:')) yield line.slice(5).trim();
    }
  } finally {
    reader.releaseLock();
  }
}
