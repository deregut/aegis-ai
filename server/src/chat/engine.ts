import { db } from '../db/client.js';
import { conversations, messages, projects, usageEvents } from '../db/schema.js';
import { and, asc, desc, eq, isNull } from 'drizzle-orm';
import { openaiAdapter } from '../llm/openai.js';
import { anthropicAdapter } from '../llm/anthropic.js';
import { geminiAdapter } from '../llm/gemini.js';
import type { LlmAdapter, LlmMessage, LlmOptions } from '../llm/types.js';
import { toolDefs, executeTool, type ToolContext } from '../tools/registry.js';
import { recallMemories } from '../tools/memory.js';
import { isPending } from '../permissions/gate.js';
import { logger } from '../lib/logger.js';

/**
 * Default tool-loop step ceiling per permission mode. These are NOT a measure of
 * how much work an agent may do — they are a safety net against runaway loops.
 * Values are high enough that normal autonomous agent work (many tool calls for
 * one task) completes without ever hitting them. maxSteps overrides.
 *  readonly: pure reads, generous but bounded.
 *  smart:    long-running multi-step work allowed.
 *  root:     effectively unlimited (completion is the only natural stop).
 */
const MODE_MAX_STEPS: Record<'readonly' | 'smart' | 'root', number> = {
  readonly: 50,
  smart: 300,
  root: 2000,
};
export { MODE_MAX_STEPS };

export function resolveAdapter(model: string): LlmAdapter {
  const m = model.toLowerCase();
  if (m.startsWith('claude')) return anthropicAdapter;
  if (m.startsWith('gemini')) return geminiAdapter;
  return openaiAdapter;
}

export type ChatStreamEvent =
  | { type: 'user_message'; id: string; content: string }
  | { type: 'assistant_message'; id: string; content: string }
  | { type: 'delta'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'tool_call'; id: string; name: string; arguments: string }
  | { type: 'tool_start'; toolCallId: string; name: string }
  | { type: 'tool_result'; toolCallId: string; name: string; content: string; ok: boolean }
  | { type: 'content'; text: string }
  | { type: 'usage'; promptTokens: number; completionTokens: number }
  | { type: 'done' }
  | { type: 'error'; message: string };

export interface RunTurnInput {
  conversationId: string;
  parentId?: string | null;
  content: string;
  model?: string;
  proposal?: string;
  signal?: AbortSignal;
  /** Permission mode: 'readonly' | 'smart' | 'root'. Defaults to project mode. */
  mode?: 'readonly' | 'smart' | 'root';
  /** Max tool-loop steps. Defaults to per-mode cap. */
  maxSteps?: number;
  /** Context budget in tokens. Defaults to the model's context window (see getContextWindow). */
  maxContextTokens?: number;
}

async function nextOrder(conversationId: string): Promise<number> {
  const rows = await db.select({ n: messages.orderNum }).from(messages).where(eq(messages.conversationId, conversationId)).orderBy(desc(messages.orderNum)).limit(1);
  return (rows[0]?.n ?? 0) + 1;
}

const MAX_CHAIN = 1000; // hard ceiling on messages walked (safety)

/** Rough token estimate: ~4 chars per token. */
function estimateTokens(...parts: string[]): number {
  return parts.reduce((n, p) => n + Math.ceil((p ?? '').length / 4), 0);
}

interface ChainRow {
  id: string;
  parentId: string | null;
  role: string;
  content: string;
  reasoning: string | null;
  toolCallId: string | null;
  toolCalls: unknown;
  orderNum: number;
}

async function summarizeMessages(model: string, rows: { role: string; content: string }[]): Promise<string> {
  const adapter = resolveAdapter(model);
  // Keep the transcript compact: role lines, trimmed.
  const transcript = rows
    .map((r) => `${r.role}: ${(r.content ?? '').slice(0, 400)}`)
    .join('\n');
  const system = 'You are a transcript summarizer. Produce a concise factual summary (max ~200 words) of this conversation excerpt. Keep key decisions, user goals, and important context.';
  try {
    let out = '';
    for await (const ev of adapter.stream(
      [{ role: 'system', content: system }, { role: 'user', content: transcript }],
      { model, maxTokens: 300 },
    )) {
      if (ev.type === 'delta') out += ev.text;
    }
    return out.trim() || '[no summary generated]';
  } catch (e) {
    logger.warn({ err: e }, 'summarize failed, keeping transcript header');
    return `[earlier conversation] ${transcript.slice(0, 1500)}`;
  }
}

/**
 * Build the conversation chain for the model. Walks parent links from the tail
 * message. If the assembled transcript exceeds maxContextTokens, the oldest
 * messages are compressed into a summary (persisted on the conversation) and
 * replaced in the chain by a single system message.
 */
async function getChain(
  conversationId: string,
  endMessageId: string | null | undefined,
  model: string,
  maxContextTokens: number,
): Promise<LlmMessage[]> {
  const rows: ChainRow[] = [];
  let cursor: string | null | undefined = endMessageId ?? null;
  let guard = 0;
  while (cursor && guard++ < MAX_CHAIN) {
    const [row] = await db.select().from(messages).where(eq(messages.id, cursor));
    if (!row) break;
    rows.push(row as ChainRow);
    cursor = row.parentId as string | null;
  }
  rows.reverse(); // oldest -> newest

  const toLlm = (r: ChainRow): LlmMessage => {
    if (r.role === 'tool') return { role: 'tool', content: r.content, toolCallId: r.toolCallId ?? undefined };
    if (r.role === 'assistant') {
      return {
        role: 'assistant',
        content: r.content ?? '',
        reasoning: r.reasoning ?? undefined,
        toolCalls: (r.toolCalls as any) ?? [],
      };
    }
    return { role: r.role as 'user' | 'system', content: r.content ?? '' };
  };

  const total = rows.reduce((n, r) => n + estimateTokens(r.content, r.reasoning ?? ''), 0);
  if (total <= maxContextTokens) {
    return rows.map(toLlm);
  }

  // Decide how many oldest rows to compress. Walk from the oldest, accumulating
  // size until we have room for the remainder (target: keep ~60% of budget).
  const keepBudget = Math.floor(maxContextTokens * 0.6);
  let acc = 0;
  let cut = 0; // count of rows to compress
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const size = estimateTokens(r.content, r.reasoning ?? '');
    if (acc + size > keepBudget && i > 0) break;
    acc += size;
    cut = i + 1;
  }
  if (cut <= 1) cut = Math.max(1, Math.floor(rows.length * 0.4));

  const compressed = rows.slice(0, cut);
  const rest = rows.slice(cut);

  const [conv] = await db.select().from(conversations).where(eq(conversations.id, conversationId));
  let summary = conv?.summary ?? '';
  const lastCompressed = conv?.compressedBefore ?? 0;
  const newestOrder = compressed[compressed.length - 1]?.orderNum ?? 0;

  // Re-summarize only if there is new content to fold in.
  if (!summary || newestOrder > lastCompressed) {
    const fresh = compressed.filter((r) => r.orderNum > lastCompressed);
    const newSummary = await summarizeMessages(model, fresh.map((r) => ({ role: r.role, content: r.content })));
    summary = summary ? `${summary}\n${newSummary}` : newSummary;
    await db
      .update(conversations)
      .set({ summary, compressedBefore: newestOrder, updatedAt: new Date() })
      .where(eq(conversations.id, conversationId));
  }

  const out: LlmMessage[] = [{ role: 'system', content: `[Summary of earlier conversation]\n${summary}` }];
  out.push(...rest.map(toLlm));
  return out;
}

export async function* runTurn(input: RunTurnInput): AsyncGenerator<ChatStreamEvent> {
  const { conversationId, parentId, content } = input;
  const [conv] = await db.select().from(conversations).where(eq(conversations.id, conversationId));
  if (!conv) {
    yield { type: 'error', message: 'Conversation not found' };
    return;
  }

  // 1. persist user message
  const userOrder = await nextOrder(conversationId);
  const [userMsg] = await db.insert(messages).values({ conversationId, parentId: parentId ?? null, role: 'user', content, orderNum: userOrder }).returning();
  yield { type: 'user_message', id: userMsg.id, content };
  await db.update(conversations).set({ updatedAt: new Date() }).where(eq(conversations.id, conversationId));

  // 2. project + system prompt + model
  let project = null;
  if (conv.projectId) {
    [project] = await db.select().from(projects).where(eq(projects.id, conv.projectId));
  }
  // resolve permission mode: explicit input overrides project default.
  const mode: 'readonly' | 'smart' | 'root' =
    input.mode ?? ((project?.permissionMode as 'readonly' | 'smart' | 'root') || 'smart');
  const maxSteps = input.maxSteps ?? MODE_MAX_STEPS[mode];
  const model = input.model ?? project?.defaultModel ?? 'gpt-5.1';
  // resolve provider from configured providers (chat kind)
  const { getChatProvider, resolveProviderApiKey } = await import('../settings/providers.js');
  const { cfg: chatCfg, adapterId } = await getChatProvider(model);
  const adapter = adapterId === 'anthropic' ? anthropicAdapter : adapterId === 'gemini' ? geminiAdapter : openaiAdapter;
  const apiKey = chatCfg ? await resolveProviderApiKey(chatCfg.vaultSecret) : undefined;
  let baseUrl = chatCfg?.baseUrl;
  let providerKind: string | undefined;
  if (chatCfg) {
    if (chatCfg.provider === 'custom') providerKind = 'openai-compatible';
    else if (chatCfg.provider === 'openai') providerKind = 'openai';
    else providerKind = chatCfg.provider;
  }
  const effectiveModel = chatCfg?.model || model;
  const systemParts: string[] = [];
  if (project?.instructions) systemParts.push(project.instructions);

  // 3. memory recall (global + project)
  try {
    const gm = await recallMemories({ query: content, scope: 'global', topK: 4 });
    if (gm.length) systemParts.push('Relevant global memories:\n' + gm.map((m) => `- ${m.content}`).join('\n'));
    if (conv.projectId) {
      const pm = await recallMemories({ query: content, scope: 'project', projectId: conv.projectId, topK: 4 });
      if (pm.length) systemParts.push('Relevant project memories:\n' + pm.map((m) => `- ${m.content}`).join('\n'));
    }
  } catch (e) {
    logger.warn({ e }, 'memory recall failed');
  }

  // 4. build chain (auto-compress if over the context budget)
  const maxContextTokens = input.maxContextTokens ?? getContextWindow(effectiveModel);
  const chain = await getChain(conversationId, parentId, effectiveModel, maxContextTokens);
  chain.push({ role: 'user', content });

  // 5. tool loop
  let completed = false;
  let iterations = 0;
  let totalPrompt = 0;
  let totalCompletion = 0;
  let assistantContent = '';
  let assistantReasoning = '';

  while (!completed && iterations < maxSteps) {
    iterations++;
    const assistantId = crypto.randomUUID();
    // create assistant row (blank) now so we have an id to stream into
    const aOrder = await nextOrder(conversationId);
    const assistantRow = await db
      .insert(messages)
      .values({ id: assistantId, conversationId, parentId: userMsg.id, role: 'assistant', content: '', reasoning: '', orderNum: aOrder })
      .returning();

    const opts: LlmOptions = {
      model: effectiveModel,
      provider: providerKind,
      apiKey,
      baseUrl,
      system: systemParts.join('\n\n'),
      tools: toolDefs(),
      toolChoice: 'auto',
      signal: input.signal,
    };

    const toolCalls: { id: string; name: string; arguments: string }[] = [];
    let finalContent = '';
    let finalReasoning = '';

    const adapterStream = adapter.stream(chain, opts);
    let usageEvent: { promptTokens: number; completionTokens: number } | null = null;

    for await (const ev of adapterStream) {
      if (ev.type === 'delta') {
        finalContent += ev.text;
        yield { type: 'delta', text: ev.text };
      } else if (ev.type === 'reasoning') {
        finalReasoning += ev.text;
        yield { type: 'reasoning', text: ev.text };
      } else if (ev.type === 'tool_call') {
        const existing = toolCalls.find((t) => t.id === ev.id);
        if (existing) {
          existing.arguments += ev.arguments;
        } else {
          toolCalls.push({ id: ev.id, name: ev.name, arguments: ev.arguments });
          yield { type: 'tool_call', id: ev.id, name: ev.name, arguments: ev.arguments };
        }
      } else if (ev.type === 'usage') {
        usageEvent = { promptTokens: ev.promptTokens, completionTokens: ev.completionTokens };
        yield { type: 'usage', promptTokens: ev.promptTokens, completionTokens: ev.completionTokens };
      } else if (ev.type === 'error') {
        yield { type: 'error', message: ev.message };
        await db.delete(messages).where(eq(messages.id, assistantId));
        return;
      }
    }

    // persist assistant message
    await db
      .update(messages)
      .set({ content: finalContent, reasoning: finalReasoning || null, toolCalls: toolCalls.length ? toolCalls : null })
      .where(eq(messages.id, assistantId));
    assistantContent = finalContent;
    assistantReasoning = finalReasoning;
    yield { type: 'assistant_message', id: assistantId, content: finalContent };
    yield { type: 'content', text: finalContent };

    // record usage
    if (usageEvent) {
      totalPrompt += usageEvent.promptTokens;
      totalCompletion += usageEvent.completionTokens;
      await recordUsage(conversationId, conv.projectId, effectiveModel, usageEvent.promptTokens, usageEvent.completionTokens, 'chat');
    }

    if (!toolCalls.length) {
      completed = true;
      break;
    }

    // execute tools
    for (const tc of toolCalls) {
      yield { type: 'tool_start', toolCallId: tc.id, name: tc.name };
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(tc.arguments || '{}');
      } catch {}
      const toolCtx: ToolContext = {
        projectId: conv.projectId,
        conversationId,
        signal: input.signal,
        approvalCallback: async (approvalId) => {
          // poll approval inbox for up to 5 minutes
          for (let i = 0; i < 300; i++) {
            if (input.signal?.aborted) return false;
            const pending = await isPending(approvalId);
            if (!pending) return true;
            await new Promise((r) => setTimeout(r, 1000));
          }
          return false;
        },
      };
      const result = await executeTool(tc.name, args, toolCtx, mode);
      yield { type: 'tool_result', toolCallId: tc.id, name: tc.name, content: result.content, ok: result.ok };

      // persist tool result message
      const tOrder = await nextOrder(conversationId);
      await db
        .insert(messages)
        .values({ conversationId, parentId: assistantId, role: 'tool', content: result.content, toolCallId: tc.id, orderNum: tOrder })
        .returning();

      chain.push({ role: 'assistant', content: finalContent, toolCalls: toolCalls.map((t) => ({ id: t.id, name: t.name, arguments: t.arguments })) });
      chain.push({ role: 'tool', content: result.content, toolCallId: tc.id });
    }
  }

  if (!completed) {
    yield { type: 'error', message: 'Reached max tool iterations.' };
  }
  yield { type: 'done' };
}

async function recordUsage(conversationId: string, projectId: string | null, model: string, prompt: number, completion: number, kind: string) {
  const day = new Date().toISOString().slice(0, 10);
  const cost = estimateCost(model, prompt, completion);
  try {
    await db.insert(usageEvents).values({ day, model, conversationId, projectId, kind, promptTokens: prompt, completionTokens: completion, costUsd: cost.toFixed(6) });
  } catch (e) {
    logger.warn({ e }, 'usage record failed');
  }
}

const PRICES: Record<string, { in: number; out: number }> = {
  // Current flagship (2025-2026)
  'gpt-5.1': { in: 1.25e-6, out: 10e-6 },
  'gpt-5': { in: 1.25e-6, out: 10e-6 },
  'claude-opus-4.5': { in: 5e-6, out: 25e-6 },
  'claude-opus-4-20250514': { in: 5e-6, out: 25e-6 },
  'claude-sonnet-4.5': { in: 3e-6, out: 15e-6 },
  'claude-haiku-4.5': { in: 1e-6, out: 5e-6 },
  'gemini-3-pro-preview': { in: 2e-6, out: 12e-6 },
  'gemini-3-flash-preview': { in: 0.3e-6, out: 2.5e-6 },
  'gemini-2.5-pro': { in: 1.25e-6, out: 10e-6 },
  'gemini-2.5-flash': { in: 0.3e-6, out: 2.5e-6 },
  // Legacy models (kept for backward compatibility)
  'gpt-4o': { in: 2.5e-6, out: 10e-6 },
  'gpt-4o-mini': { in: 0.15e-6, out: 0.6e-6 },
  'gpt-4.1': { in: 2e-6, out: 8e-6 },
  'claude-sonnet-4-20250514': { in: 3e-6, out: 15e-6 },
  'claude-haiku-4-20250514': { in: 1e-6, out: 5e-6 },
};

/**
 * Model context window (input tokens) for the known model families.
 * Used to size the default conversation context budget and to decide when to
 * auto-compress. Unknown models fall back to a generous 200k.
 */
const MODEL_CONTEXT: Record<string, number> = {
  'gpt-5.1': 400_000,
  'gpt-5': 400_000,
  'gpt-4o': 128_000,
  'gpt-4o-mini': 128_000,
  'gpt-4.1': 1_000_000,
  'claude-opus-4.5': 200_000,
  'claude-opus-4-20250514': 200_000,
  'claude-sonnet-4.5': 200_000,
  'claude-sonnet-4-20250514': 200_000,
  'claude-haiku-4.5': 200_000,
  'claude-haiku-4-20250514': 200_000,
  'gemini-3-pro-preview': 1_000_000,
  'gemini-3-flash-preview': 1_000_000,
  'gemini-2.5-pro': 1_000_000,
  'gemini-2.5-flash': 1_000_000,
};

export function getContextWindow(model: string): number {
  return MODEL_CONTEXT[model] ?? 200_000;
}

function estimateCost(model: string, prompt: number, completion: number): number {
  const p = PRICES[model];
  if (!p) return 0;
  return prompt * p.in + completion * p.out;
}
