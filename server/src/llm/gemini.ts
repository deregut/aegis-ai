import type { LlmAdapter, LlmMessage } from './types.js';
import { resolveSecretForHost } from '../vault/vault.js';
import { readSse, hostOf } from './sse.js';

const OFFICIAL = 'https://generativelanguage.googleapis.com/v1beta';

/** Gemini accepts an OpenAPI subset: drop JSON-Schema keywords it rejects. */
export function sanitizeSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(sanitizeSchema);
  if (!schema || typeof schema !== 'object') return schema;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema as Record<string, unknown>)) {
    if (['default', 'additionalProperties', '$schema', 'examples', '$id', '$ref', 'const'].includes(k)) continue;
    out[k] = sanitizeSchema(v);
  }
  if (out.type === 'object' && out.properties && Object.keys(out.properties as object).length === 0) delete out.properties;
  return out;
}

function parseArgs(s: string): Record<string, unknown> {
  try {
    const v = JSON.parse(s || '{}');
    return v && typeof v === 'object' && !Array.isArray(v) ? v : { value: v };
  } catch {
    return {};
  }
}

/** Contents + system lines; consecutive tool responses are merged into one user turn. */
export function toGemini(messages: LlmMessage[]): { system: string[]; contents: any[] } {
  const system: string[] = [];
  const contents: { role: 'user' | 'model'; parts: any[] }[] = [];
  const nameById = new Map<string, string>();
  const push = (role: 'user' | 'model', parts: any[]) => {
    if (!parts.length) return;
    const last = contents[contents.length - 1];
    if (last && last.role === role) last.parts.push(...parts);
    else contents.push({ role, parts });
  };
  for (const m of messages) {
    if (m.role === 'system') {
      if (m.content) system.push(m.content);
      continue;
    }
    if (m.role === 'tool') {
      const name = m.name ?? (m.toolCallId ? nameById.get(m.toolCallId) : undefined) ?? 'tool';
      push('user', [{ functionResponse: { name, ...(m.toolCallId && !m.toolCallId.includes(':') ? { id: m.toolCallId } : {}), response: { result: m.content } } }]);
      continue;
    }
    const role = m.role === 'assistant' ? 'model' : 'user';
    const parts: any[] = [];
    if (m.content) parts.push({ text: m.content });
    for (const i of m.images ?? []) parts.push({ inlineData: { mimeType: i.mime, data: i.data } });
    for (const tc of m.toolCalls ?? []) {
      nameById.set(tc.id, tc.name);
      parts.push({
        functionCall: { name: tc.name, args: parseArgs(tc.arguments) },
        ...(tc.signature ? { thoughtSignature: tc.signature } : {}),
      });
    }
    push(role, parts);
  }
  return { system, contents };
}

export const geminiAdapter: LlmAdapter = {
  id: 'gemini',
  displayName: 'Google Gemini',
  defaultModels: [],
  async *stream(messages, opts) {
    const base = (opts.baseUrl || OFFICIAL).replace(/\/+$/, '');
    const key = opts.apiKey ?? (await resolveSecretForHost('gemini', hostOf(base))) ?? undefined;
    if (!key) {
      yield { type: 'error', message: `No Gemini API key configured or bound to ${hostOf(base)}.` };
      return;
    }
    // Key goes in a header, never the URL (URLs end up in logs).
    const url = `${base}/models/${encodeURIComponent(opts.model)}:streamGenerateContent?alt=sse`;
    const conv = toGemini(messages);
    const systemText = [opts.system, ...conv.system].filter(Boolean).join('\n\n');
    const generationConfig: Record<string, unknown> = {};
    if (opts.temperature !== undefined) generationConfig.temperature = opts.temperature;
    if (opts.topP !== undefined) generationConfig.topP = opts.topP;
    if (opts.maxTokens) generationConfig.maxOutputTokens = opts.maxTokens;
    const body: Record<string, unknown> = { contents: conv.contents, generationConfig };
    if (systemText) body.systemInstruction = { parts: [{ text: systemText }] };
    if (opts.tools?.length) {
      body.tools = [{ functionDeclarations: opts.tools.map((t) => ({ name: t.name, description: t.description ?? '', parameters: sanitizeSchema(t.parameters) })) }];
      if (opts.toolChoice === 'required') body.toolConfig = { functionCallingConfig: { mode: 'ANY' } };
      else if (opts.toolChoice === 'none') body.toolConfig = { functionCallingConfig: { mode: 'NONE' } };
    }

    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify(body),
        signal: opts.signal,
      });
    } catch (e) {
      yield { type: 'error', message: `Gemini request failed: ${(e as Error).message}` };
      return;
    }
    if (!res.ok || !res.body) {
      const text = await res.text().catch(() => '');
      yield { type: 'error', message: `Gemini HTTP ${res.status}: ${text.slice(0, 400)}` };
      return;
    }
    let usage: { p: number; c: number } | null = null;
    let finish = '';
    for await (const payload of readSse(res.body, opts.signal)) {
      let json: any;
      try {
        json = JSON.parse(payload);
      } catch {
        continue;
      }
      if (json?.error) {
        yield { type: 'error', message: `Gemini stream error: ${json.error.message ?? 'unknown'}` };
        return;
      }
      const cand = json?.candidates?.[0];
      for (const part of cand?.content?.parts ?? []) {
        if (part.functionCall) {
          yield {
            type: 'tool_call',
            id: part.functionCall.id ?? `${part.functionCall.name}:${crypto.randomUUID().slice(0, 8)}`,
            name: part.functionCall.name,
            arguments: JSON.stringify(part.functionCall.args ?? {}),
            ...(part.thoughtSignature ? { signature: part.thoughtSignature } : {}),
          };
        } else if (part.thought === true) {
          if (part.text) yield { type: 'reasoning', text: part.text };
        } else if (typeof part.thought === 'string') {
          yield { type: 'reasoning', text: part.thought };
        } else if (part.text) {
          yield { type: 'delta', text: part.text };
        }
      }
      if (cand?.finishReason) finish = cand.finishReason;
      const u = json?.usageMetadata;
      if (u) usage = { p: u.promptTokenCount ?? 0, c: (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0) };
    }
    if (usage) yield { type: 'usage', promptTokens: usage.p, completionTokens: usage.c };
    if (finish === 'MAX_TOKENS') yield { type: 'stop', reason: 'length' };
    yield { type: 'done' };
  },
};
