import type { LlmAdapter, LlmMessage, LlmOptions, LlmEvent } from './types.js';
import { resolveSecretForHost } from '../vault/vault.js';

function toGemini(messages: LlmMessage[]) {
  const out: any[] = [];
  for (const m of messages) {
    if (m.role === 'tool') {
      out.push({ role: 'user', parts: [{ functionResponse: { name: m.name, response: { result: m.content } } }] });
      continue;
    }
    const role = m.role === 'assistant' ? 'model' : 'user';
    const parts: any[] = [];
    if (m.content) parts.push({ text: m.content });
    for (const tc of m.toolCalls ?? []) {
      let args: any = {};
      try {
        args = JSON.parse(tc.arguments);
      } catch {}
      parts.push({
        functionCall: { name: tc.name, args },
        id: tc.id,
      });
    }
    out.push({ role, parts });
  }
  return out;
}

export const geminiAdapter: LlmAdapter = {
  id: 'gemini',
  displayName: 'Google Gemini',
  defaultModels: ['gemini-3-pro-preview', 'gemini-3-flash-preview', 'gemini-2.5-pro', 'gemini-2.5-flash'],

  async *stream(messages, opts) {
    let key: string | undefined = opts.apiKey;
    let base: string | undefined = opts.baseUrl;
    if (!key) key = (await resolveSecretForHost('gemini', 'generativelanguage.googleapis.com')) ?? undefined;
    if (!key) {
      yield { type: 'error', message: 'No Gemini API key configured or bound to generativelanguage.googleapis.com.' };
      return;
    }
    if (!base) base = 'https://generativelanguage.googleapis.com/v1beta';
    const url = `${base.replace(/\/$/, '')}/models/${opts.model}:streamGenerateContent?alt=sse&key=${key}`;
    const body: Record<string, unknown> = {
      contents: toGemini(messages),
      generationConfig: {},
    };
    if (opts.system) body.systemInstruction = { parts: [{ text: opts.system }] };
    if (opts.temperature !== undefined) (body.generationConfig as any).temperature = opts.temperature;
    if (opts.maxTokens) (body.generationConfig as any).maxOutputTokens = opts.maxTokens;
    if (opts.tools?.length) {
      body.tools = [
        {
          functionDeclarations: opts.tools.map((t) => ({
            name: t.name,
            description: t.description ?? '',
            parameters: t.parameters,
          })),
        },
      ];
    }

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: opts.signal,
    });
    if (!res.ok || !res.body) {
      const text = await res.text().catch(() => '');
      yield { type: 'error', message: `Gemini HTTP ${res.status}: ${text.slice(0, 400)}` };
      return;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload) continue;
          let json: any;
          try {
            json = JSON.parse(payload);
          } catch { continue; }
          const cand = json?.candidates?.[0];
          const parts = cand?.content?.parts ?? [];
          for (const part of parts) {
            if (part.text) yield { type: 'delta', text: part.text };
            if (part.functionCall) {
              yield {
                type: 'tool_call',
                id: part.functionCall.name + ':' + Math.random().toString(36).slice(2, 8),
                name: part.functionCall.name,
                arguments: JSON.stringify(part.functionCall.args ?? {}),
              };
            }
            if (part.thought) yield { type: 'reasoning', text: part.thought };
          }
          const usage = json?.usageMetadata;
          if (usage) {
            yield {
              type: 'usage',
              promptTokens: usage.promptTokenCount ?? 0,
              completionTokens: usage.candidatesTokenCount ?? 0,
            };
          }
        }
      }
    } finally {
      reader.releaseLock();
    }
    yield { type: 'done' };
  },
};
