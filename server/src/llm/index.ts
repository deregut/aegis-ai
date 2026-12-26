import type { LlmAdapter, LlmMessage } from './types.js';
import { openaiAdapter } from './openai.js';
import { anthropicAdapter } from './anthropic.js';
import { geminiAdapter } from './gemini.js';
import { resolveChatRuntime, type ChatRuntime } from '../settings/providers.js';
import { assertWithinBudget, recordUsage } from '../usage/usage.js';

export function adapterFor(id: string): LlmAdapter {
  if (id === 'anthropic') return anthropicAdapter;
  if (id === 'gemini') return geminiAdapter;
  return openaiAdapter;
}

/**
 * One-shot, tool-less completion through the configured provider (summaries,
 * sub-agents, moderators). Enforces spend caps and records usage.
 */
export async function complete(opts: {
  messages: LlmMessage[];
  system?: string;
  model?: string | null;
  runtime?: ChatRuntime;
  maxTokens?: number;
  kind: string;
  conversationId?: string | null;
  projectId?: string | null;
  signal?: AbortSignal;
}): Promise<string> {
  await assertWithinBudget();
  const rt = opts.runtime ?? (await resolveChatRuntime(opts.model));
  let out = '';
  let usage: { p: number; c: number } | null = null;
  for await (const ev of adapterFor(rt.adapterId).stream(opts.messages, {
    model: rt.model,
    apiKey: rt.apiKey,
    baseUrl: rt.baseUrl,
    provider: rt.providerKind,
    system: opts.system,
    maxTokens: opts.maxTokens,
    signal: opts.signal,
  })) {
    if (ev.type === 'delta') out += ev.text;
    else if (ev.type === 'usage') usage = { p: ev.promptTokens, c: ev.completionTokens };
    else if (ev.type === 'error') throw new Error(ev.message);
  }
  if (usage) {
    await recordUsage({ model: rt.model, kind: opts.kind, promptTokens: usage.p, completionTokens: usage.c, conversationId: opts.conversationId, projectId: opts.projectId });
  }
  return out.trim();
}
