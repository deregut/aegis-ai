import { db } from '../db/client.js';
import { agents, conversations, messages, projects } from '../db/schema.js';
import { eq, sql } from 'drizzle-orm';
import { adapterFor, complete } from '../llm/index.js';
import type { LlmMessage, LlmToolCall } from '../llm/types.js';
import { toolDefs, executeTool, type ToolContext } from '../tools/registry.js';
import { recallMemories } from '../tools/memory.js';
import { skillIndex } from '../tools/skills.js';
import { resolveChatRuntime } from '../settings/providers.js';
import { getSetting } from '../settings/store.js';
import { minMode, normalizeMode, type PermissionMode } from '../permissions/gate.js';
import { assertWithinBudget, recordUsage, estimateCostOrNull } from '../usage/usage.js';
import { embedTexts } from '../llm/embeddings.js';
import { logger } from '../lib/logger.js';
import { extractableKind, extractText, MAX_EXTRACT_INPUT_BYTES } from '../files/extract.js';

/**
 * Tool-loop step ceiling per permission mode: a safety net against runaway
 * loops, not a measure of work. maxSteps from the request is clamped to it.
 */
export interface RunLimits {
  /** tool steps per turn, by permission mode */
  steps?: Partial<Record<PermissionMode, number>>;
  /** default max output tokens per reply (an agent's own setting wins) */
  maxOutputTokens?: number;
}
/** Absolute ceiling for a configured step limit. */
export const STEP_HARD_CAP = 10_000;

export const MODE_MAX_STEPS: Record<PermissionMode, number> = {
  readonly: 50,
  smart: 300,
  root: 2000,
};


/** Tokens and estimated cost of the model call behind one assistant message. */
export interface MessageUsage {
  promptTokens: number;
  completionTokens: number;
  /** USD; null when no price is set for the model */
  costUsd: number | null;
}

export type ChatStreamEvent =
  | { type: 'user_message'; id: string; content: string; parentId: string | null; attachments?: Attachment[] }
  | { type: 'assistant_start'; id: string; parentId: string }
  | { type: 'assistant_message'; id: string; content: string; usage?: MessageUsage | null }
  | { type: 'delta'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'tool_call'; id: string; name: string; arguments: string }
  | { type: 'tool_start'; toolCallId: string; name: string }
  /** parentId: the message the tool result hangs off (the assistant call or the previous result of the same step) */
  | { type: 'tool_result'; toolCallId: string; name: string; content: string; ok: boolean; messageId: string; parentId: string }
  | { type: 'usage'; promptTokens: number; completionTokens: number }
  | { type: 'notice'; message: string }
  | { type: 'done'; leafId: string | null }
  | { type: 'error'; message: string };

export interface RunTurnInput {
  conversationId: string;
  /** Message the new user message replies to (null = start of conversation). */
  parentId?: string | null;
  content: string;
  /** Re-run from an existing user message instead of inserting a new one (regenerate). */
  reuseUserMessageId?: string;
  /** ids of files (in the conversation's file space) attached to the new user message */
  attachments?: string[];
  model?: string;
  signal?: AbortSignal;
  /** Requested mode. Without allowEscalation it can only make the run stricter. */
  mode?: unknown;
  allowEscalation?: boolean;
  /** Hard upper bound (e.g. nested agent calls inherit the caller's mode). */
  modeCap?: PermissionMode;
  /** Run as this agent: its instructions, model and permission mode apply. */
  agentId?: string | null;
  maxSteps?: number;
  maxContextTokens?: number;
  depth?: number;
  callChain?: string[];
  /** 0 = don't wait for approvals (background / external callers). */
  approvalTimeoutMs?: number;
}

/** Model context windows (input tokens); overridable via the `model_context` setting. */
const MODEL_CONTEXT: Record<string, number> = {
  'gpt-5.1': 400_000,
  'gpt-5': 400_000,
  'gpt-4.1': 1_000_000,
  'gpt-4o': 128_000,
  'claude-opus-4': 200_000,
  'claude-sonnet-4': 200_000,
  'claude-haiku-4': 200_000,
  'gemini-3': 1_000_000,
  'gemini-2.5': 1_000_000,
};

export async function getContextWindow(model: string): Promise<number> {
  const custom = (await getSetting<Record<string, number>>('model_context').catch(() => undefined)) ?? {};
  const pick = (table: Record<string, number>) =>
    table[model] ?? Object.entries(table).filter(([k]) => model.startsWith(k)).sort((a, b) => b[0].length - a[0].length)[0]?.[1];
  return Number(pick(custom)) || pick(MODEL_CONTEXT) || 128_000;
}

/** Rough token estimate: ~4 chars per token (CJK ~1 char per token). */
export function estimateTokens(...parts: (string | null | undefined)[]): number {
  let n = 0;
  for (const p of parts) {
    if (!p) continue;
    const cjk = (p.match(/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/g) ?? []).length;
    n += cjk + Math.ceil((p.length - cjk) / 4);
  }
  return n;
}

export interface ChainRow {
  id: string;
  parentId: string | null;
  role: string;
  content: string;
  reasoning: string | null;
  toolCallId: string | null;
  toolName?: string | null;
  toolCalls: unknown;
  orderNum: number;
  attachments?: unknown;
}

export interface Attachment {
  fileId: string;
  name: string;
  mime: string;
  size: number;
  path: string;
}

/** Characters of extracted PDF/Word text inlined per attachment. */
const ATTACHMENT_TEXT_CHARS = 200_000;
const IMAGE_MIME = /^image\/(png|jpe?g|gif|webp)$/i;
const TEXTISH = (a: Attachment) =>
  /^text\//i.test(a.mime) || /json|xml|javascript|yaml|csv|markdown/i.test(a.mime) || /\.(md|txt|csv|tsv|json|ya?ml|xml|html?|js|ts|tsx|jsx|py|go|rs|java|c|cpp|h|cs|rb|php|sh|sql|log|toml|ini)$/i.test(a.name);

/**
 * Turn attachments into model input. The latest few user messages get the real
 * content (images as image parts, text files inlined); older ones keep a short
 * note so the history stays small. Every attachment names its path so the model
 * can open it again with file_read.
 */
async function hydrateAttachments(rows: ChainRow[], chain: LlmMessage[]): Promise<void> {
  const { getObject } = await import('../storage/storage.js');
  const withAtt = rows.map((r, i) => ({ r, i })).filter(({ r }) => r.role === 'user' && Array.isArray(r.attachments) && (r.attachments as unknown[]).length);
  const recent = new Set(withAtt.slice(-3).map(({ i }) => i));
  for (const { r, i } of withAtt) {
    const msg = chain[i];
    if (!msg) continue;
    const notes: string[] = [];
    for (const a of r.attachments as Attachment[]) {
      const where = `${a.path ? `${a.path}/` : ''}${a.name}`;
      if (!recent.has(i)) {
        notes.push(`[Attached earlier: ${where} (${a.mime}) — open it with file_read if needed]`);
        continue;
      }
      try {
        if (IMAGE_MIME.test(a.mime) && a.size <= 8_000_000) {
          const { body } = await getObject(await keyOf(a.fileId), 8_000_000);
          let bin = '';
          for (let k = 0; k < body.length; k += 0x8000) bin += String.fromCharCode(...body.subarray(k, k + 0x8000));
          (msg.images ??= []).push({ mime: a.mime.toLowerCase().replace('jpg', 'jpeg'), data: btoa(bin) });
          notes.push(`[Attached image: ${where}]`);
        } else if (extractableKind(a.mime, a.name) && a.size <= MAX_EXTRACT_INPUT_BYTES) {
          // PDF / Word: inline the extracted text like a text file.
          const { body } = await getObject(await keyOf(a.fileId), MAX_EXTRACT_INPUT_BYTES);
          const r = await extractText(body, extractableKind(a.mime, a.name)!, ATTACHMENT_TEXT_CHARS);
          notes.push(
            r.text
              ? `[Attached file: ${where} (text extracted from ${r.kind.toUpperCase()}${r.pages ? `, ${r.pages} pages` : ''})]\n\`\`\`\n${r.text}${r.truncated ? '\n…(truncated, use file_read for the rest)' : ''}\n\`\`\``
              : `[Attached file: ${where} (${a.mime}) — no text could be extracted (scanned or image-only document?)]`,
          );
        } else if (TEXTISH(a)) {
          const { body, truncated } = await getObject(await keyOf(a.fileId), 200_000);
          const text = new TextDecoder().decode(body);
          notes.push(`[Attached file: ${where}]\n\`\`\`\n${text}${truncated ? '\n…(truncated, use file_read for the rest)' : ''}\n\`\`\``);
        } else {
          notes.push(`[Attached file: ${where} (${a.mime}, ${a.size} bytes) — binary; open it with file_read]`);
        }
      } catch (e) {
        notes.push(`[Attached file: ${where} — could not be loaded: ${errMsg(e)}]`);
      }
    }
    msg.content = `${msg.content}\n\n${notes.join('\n\n')}`.trim();
  }
}

async function keyOf(fileId: string): Promise<string> {
  const { files } = await import('../db/schema.js');
  const [f] = await db.select({ key: files.key }).from(files).where(eq(files.id, fileId));
  if (!f) throw new Error('file was deleted');
  return f.key;
}

/** Walk parent links from `leafId` to the root (oldest → newest). Cycle-safe. */
export function walkChain(all: ChainRow[], leafId: string | null | undefined): ChainRow[] {
  const byId = new Map(all.map((r) => [r.id, r]));
  const out: ChainRow[] = [];
  const seen = new Set<string>();
  let cur = leafId ? byId.get(leafId) : undefined;
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    out.push(cur);
    cur = cur.parentId ? byId.get(cur.parentId) : undefined;
  }
  return out.reverse();
}

export function rowToLlm(r: ChainRow): LlmMessage {
  if (r.role === 'tool') return { role: 'tool', content: r.content, toolCallId: r.toolCallId ?? undefined, name: r.toolName ?? undefined };
  if (r.role === 'assistant') {
    return { role: 'assistant', content: r.content ?? '', reasoning: r.reasoning ?? undefined, toolCalls: (r.toolCalls as LlmToolCall[] | null) ?? [] };
  }
  return { role: r.role as 'user' | 'system', content: r.content ?? '' };
}

/**
 * Index where the "kept" tail starts so the head fits the compression target.
 * Never starts the tail on a tool result (its assistant tool_call would be
 * cut off), and always keeps at least the last row.
 */
export function compressionCut(rows: ChainRow[], keepBudget: number): number {
  let acc = 0;
  let cut = rows.length;
  for (let i = rows.length - 1; i >= 0; i--) {
    const size = estimateTokens(rows[i].content, rows[i].reasoning, rows[i].toolCalls ? JSON.stringify(rows[i].toolCalls) : '');
    if (acc + size > keepBudget && i < rows.length - 1) break;
    acc += size;
    cut = i;
  }
  while (cut < rows.length - 1 && rows[cut].role === 'tool') cut++;
  return cut;
}

interface StoredSummary {
  upTo: string; // id of the last message folded into the summary
  text: string;
}

function parseSummary(raw: string | null | undefined): StoredSummary | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw);
    if (v && typeof v.upTo === 'string' && typeof v.text === 'string') return v;
  } catch {
    /* legacy plain-text summary: not branch-safe, ignore */
  }
  return null;
}

/**
 * Build the model-facing chain for a branch. When it exceeds the budget the
 * oldest messages are summarised. The stored summary records which message it
 * covers, so it is only reused when that message is an ancestor on THIS
 * branch (no cross-branch contamination).
 */
async function buildChain(opts: {
  conversationId: string;
  leafId: string | null;
  budget: number;
  runtime: Awaited<ReturnType<typeof resolveChatRuntime>>;
  projectId: string | null;
  signal?: AbortSignal;
}): Promise<LlmMessage[]> {
  const all = (await db
    .select({
      id: messages.id,
      parentId: messages.parentId,
      role: messages.role,
      content: messages.content,
      reasoning: messages.reasoning,
      toolCallId: messages.toolCallId,
      toolName: messages.toolName,
      toolCalls: messages.toolCalls,
      orderNum: messages.orderNum,
      attachments: messages.attachments,
    })
    .from(messages)
    .where(eq(messages.conversationId, opts.conversationId))) as ChainRow[];
  const rows = walkChain(all, opts.leafId);
  const total = rows.reduce((n, r) => n + estimateTokens(r.content, r.reasoning, r.toolCalls ? JSON.stringify(r.toolCalls) : ''), 0);
  if (total <= opts.budget) {
    const chain = rows.map(rowToLlm);
    await hydrateAttachments(rows, chain);
    return chain;
  }

  const cut = compressionCut(rows, Math.floor(opts.budget * 0.6));
  const head = rows.slice(0, cut);
  const tail = rows.slice(cut);
  if (!head.length) {
    const chain = tail.map(rowToLlm);
    await hydrateAttachments(tail, chain);
    return chain;
  }

  const [conv] = await db.select({ summary: conversations.summary }).from(conversations).where(eq(conversations.id, opts.conversationId));
  const stored = parseSummary(conv?.summary);
  const headIds = head.map((r) => r.id);
  let text = '';
  let fresh = head;
  if (stored) {
    const idx = headIds.indexOf(stored.upTo);
    if (idx >= 0) {
      text = stored.text;
      fresh = head.slice(idx + 1);
    }
  }
  if (fresh.length) {
    const transcript = fresh.map((r) => `${r.role}: ${(r.content ?? '').slice(0, 2000)}`).join('\n');
    try {
      text = await complete({
        system: 'You maintain a running summary of a conversation. Merge the previous summary with the new excerpt into one concise factual summary (max ~400 words). Keep user goals, decisions, facts, open questions, file names and IDs.',
        messages: [{ role: 'user', content: `Previous summary:\n${text || '(none)'}\n\nNew excerpt:\n${transcript}` }],
        runtime: opts.runtime,
        maxTokens: 800,
        kind: 'summary',
        conversationId: opts.conversationId,
        projectId: opts.projectId,
        signal: opts.signal,
      });
    } catch (e) {
      logger.warn({ err: e }, 'summarize failed; using truncated transcript');
      text = `${text}\n${transcript}`.slice(-6000);
    }
    await db
      .update(conversations)
      .set({ summary: JSON.stringify({ upTo: head[head.length - 1].id, text } satisfies StoredSummary) })
      .where(eq(conversations.id, opts.conversationId));
  }
  const tailChain = tail.map(rowToLlm);
  await hydrateAttachments(tail, tailChain);
  return [{ role: 'system', content: `[Summary of earlier conversation]\n${text}` }, ...tailChain];
}

/** Insert a message with the next order number computed atomically in SQL. */
async function insertMessage(values: {
  id?: string;
  conversationId: string;
  parentId: string | null;
  role: string;
  content: string;
  reasoning?: string | null;
  toolCallId?: string | null;
  toolName?: string | null;
  toolCalls?: unknown;
  attachments?: Attachment[] | null;
  usage?: MessageUsage | null;
}): Promise<string> {
  const [row] = await db
    .insert(messages)
    .values({
      ...values,
      toolCalls: (values.toolCalls ?? null) as any,
      attachments: (values.attachments?.length ? values.attachments : null) as any,
      usage: (values.usage ?? null) as any,
      orderNum: sql`(SELECT COALESCE(MAX(order_num), 0) + 1 FROM messages WHERE conversation_id = ${values.conversationId})`,
    })
    .returning({ id: messages.id });
  return row.id;
}

function errMsg(e: unknown): string {
  return (e as Error)?.message ?? String(e);
}

export async function* runTurn(input: RunTurnInput): AsyncGenerator<ChatStreamEvent> {
  const { conversationId } = input;
  const [conv] = await db.select().from(conversations).where(eq(conversations.id, conversationId));
  if (!conv) {
    yield { type: 'error', message: 'Conversation not found' };
    return;
  }

  // ── context: project, agent, permission mode, model ─────────────────────
  const project = conv.projectId ? (await db.select().from(projects).where(eq(projects.id, conv.projectId)))[0] : undefined;
  const agent = input.agentId ? (await db.select().from(agents).where(eq(agents.id, input.agentId)))[0] : undefined;
  if (input.agentId && !agent) {
    yield { type: 'error', message: 'Agent not found' };
    return;
  }
  if (agent && !agent.enabled) {
    yield { type: 'error', message: `Agent ${agent.name} is disabled` };
    return;
  }
  const baseMode = normalizeMode(agent?.permissionMode ?? project?.permissionMode, 'smart');
  let mode: PermissionMode = baseMode;
  if (input.mode !== undefined && input.mode !== null && input.mode !== '') {
    const requested = normalizeMode(input.mode, baseMode);
    mode = input.allowEscalation ? requested : minMode(baseMode, requested);
  }
  if (input.modeCap) mode = minMode(mode, input.modeCap);
  // Run limits from Settings (fall back to the built-in ceilings).
  const limits = (await getSetting<RunLimits>('run_limits').catch(() => undefined)) ?? {};
  const stepCap = Math.min(Math.max(Number(limits.steps?.[mode]) || MODE_MAX_STEPS[mode], 1), STEP_HARD_CAP);
  const maxSteps = Math.min(Math.max(Number(input.maxSteps) || stepCap, 1), stepCap);
  const maxOutputTokens = agent?.maxTokens ?? (Number(limits.maxOutputTokens) || undefined);
  const defaultModel = (await getSetting<string>('default_model').catch(() => undefined)) || null;
  const requestedModel = input.model || agent?.model || project?.defaultModel || null;
  let runtime: Awaited<ReturnType<typeof resolveChatRuntime>>;
  try {
    runtime = await resolveChatRuntime(requestedModel, defaultModel);
  } catch (e) {
    yield { type: 'error', message: (e as Error).message };
    return;
  }
  const adapter = adapterFor(runtime.adapterId);

  // ── 1. user message ──────────────────────────────────────────────────────
  let userMsgId: string;
  let userContent = input.content;
  if (input.reuseUserMessageId) {
    const [u] = await db.select().from(messages).where(eq(messages.id, input.reuseUserMessageId));
    if (!u || u.conversationId !== conversationId || u.role !== 'user') {
      yield { type: 'error', message: 'Message to regenerate from not found' };
      return;
    }
    userMsgId = u.id;
    userContent = u.content;
  } else {
    if (input.parentId) {
      const [p] = await db.select({ c: messages.conversationId }).from(messages).where(eq(messages.id, input.parentId));
      if (!p || p.c !== conversationId) {
        yield { type: 'error', message: 'parentId does not belong to this conversation' };
        return;
      }
    }
    // Attachments must be files in this conversation's own file space.
    let atts: Attachment[] = [];
    if (input.attachments?.length) {
      const { files } = await import('../db/schema.js');
      const { inArray, isNull, and } = await import('drizzle-orm');
      const found = await db.select().from(files).where(and(inArray(files.id, input.attachments.slice(0, 10)), isNull(files.deletedAt)));
      atts = found
        .filter((f) => (f.projectId ?? null) === (conv.projectId ?? null))
        .map((f) => ({ fileId: f.id, name: f.name, mime: f.mime, size: Number(f.size), path: f.path }));
      if (atts.length !== Math.min(input.attachments.length, 10)) {
        yield { type: 'error', message: "An attachment is missing or belongs to another project's files." };
        return;
      }
    }
    userMsgId = await insertMessage({ conversationId, parentId: input.parentId ?? null, role: 'user', content: userContent, attachments: atts });
    yield { type: 'user_message', id: userMsgId, content: userContent, parentId: input.parentId ?? null, attachments: atts };
  }
  // First message names the conversation.
  const title = conv.title === 'New chat' && !input.reuseUserMessageId ? userContent.replace(/\s+/g, ' ').trim().slice(0, 60) || 'New chat' : conv.title;
  await db.update(conversations).set({ updatedAt: new Date(), title }).where(eq(conversations.id, conversationId));

  try {
    await assertWithinBudget();
  } catch (e) {
    yield { type: 'error', message: errMsg(e) };
    yield { type: 'done', leafId: userMsgId };
    return;
  }

  // ── 2. system prompt: instructions, skills, memories ─────────────────────
  const systemParts: string[] = [];
  if (project?.instructions) systemParts.push(project.instructions);
  if (agent?.instructions) systemParts.push(`You are the agent "${agent.name}".\n${agent.instructions}`);
  // This conversation's own system prompt, on top of project and agent instructions.
  if (conv.systemPrompt?.trim()) systemParts.push(conv.systemPrompt.trim());
  systemParts.push(`Current time: ${new Date().toISOString()}. Permission mode: ${mode}.`);
  try {
    const idx = await skillIndex({ agentId: agent?.id ?? null, model: runtime.model });
    if (idx) systemParts.push(idx);
  } catch (e) {
    logger.warn({ err: e }, 'skill index failed');
  }
  try {
    let vector: number[] | undefined;
    try {
      vector = (await embedTexts([userContent], 'query')).vectors[0];
    } catch {
      vector = undefined; // no embedding provider: skip recall
    }
    if (vector) {
      const [gm, pm, cm] = await Promise.all([
        recallMemories({ query: userContent, vector, scope: 'global', topK: 4 }),
        recallMemories({ query: userContent, vector, scope: 'project', projectId: conv.projectId, topK: 4 }),
        recallMemories({ query: userContent, vector, scope: 'conversation', conversationId, topK: 3 }),
      ]);
      const lines = [...gm, ...pm, ...cm].map((m) => `- [${m.scope}] ${m.content}`);
      if (lines.length) systemParts.push('Relevant memories:\n' + lines.join('\n'));
    }
  } catch (e) {
    logger.warn({ err: e }, 'memory recall failed');
  }
  const system = systemParts.join('\n\n');
  const tools = await toolDefs(mode, agent?.tools ?? null);

  // ── 3. history (branch-aware, auto-compressed) ───────────────────────────
  const window = input.maxContextTokens ?? (await getContextWindow(runtime.model));
  const overhead = estimateTokens(system, JSON.stringify(tools)) + (maxOutputTokens ?? 4096); // room for the reply
  let chain: LlmMessage[];
  try {
    chain = await buildChain({
      conversationId,
      leafId: userMsgId,
      budget: Math.max(window - overhead, 2000),
      runtime,
      projectId: conv.projectId,
      signal: input.signal,
    });
  } catch (e) {
    yield { type: 'error', message: `could not build context: ${errMsg(e)}` };
    return;
  }

  // ── 4. tool loop ─────────────────────────────────────────────────────────
  let leafId: string = userMsgId;
  let completed = false;
  let failed = false;
  for (let step = 0; step < maxSteps && !completed; step++) {
    if (input.signal?.aborted) break;
    if (step > 0) {
      try {
        await assertWithinBudget();
      } catch (e) {
        yield { type: 'error', message: errMsg(e) };
        failed = true;
        break;
      }
    }
    const assistantParent = leafId;
    const assistantId = crypto.randomUUID();
    yield { type: 'assistant_start', id: assistantId, parentId: assistantParent };

    const toolCalls: LlmToolCall[] = [];
    let content = '';
    let reasoning = '';
    let usage: { p: number; c: number } | null = null;
    let failure: string | null = null;
    try {
      for await (const ev of adapter.stream(chain, {
        model: runtime.model,
        provider: runtime.providerKind,
        apiKey: runtime.apiKey,
        baseUrl: runtime.baseUrl,
        system,
        tools,
        toolChoice: tools.length ? 'auto' : undefined,
        // The agent's own sampling settings go on every request it makes.
        temperature: agent?.temperature ?? undefined,
        topP: agent?.topP ?? undefined,
        maxTokens: maxOutputTokens,
        signal: input.signal,
      })) {
        if (ev.type === 'delta') {
          content += ev.text;
          yield { type: 'delta', text: ev.text };
        } else if (ev.type === 'reasoning') {
          reasoning += ev.text;
          yield { type: 'reasoning', text: ev.text };
        } else if (ev.type === 'tool_call') {
          toolCalls.push({ id: ev.id, name: ev.name, arguments: ev.arguments, ...(ev.signature ? { signature: ev.signature } : {}) });
          yield { type: 'tool_call', id: ev.id, name: ev.name, arguments: ev.arguments };
        } else if (ev.type === 'usage') {
          usage = { p: ev.promptTokens, c: ev.completionTokens };
          yield { type: 'usage', promptTokens: ev.promptTokens, completionTokens: ev.completionTokens };
        } else if (ev.type === 'stop' && ev.reason === 'length') {
          yield { type: 'notice', message: 'The reply hit the output token limit and may be cut off.' };
        } else if (ev.type === 'error') {
          failure = ev.message;
          break;
        }
      }
    } catch (e) {
      failure = input.signal?.aborted ? null : errMsg(e);
    }

    let usageRow: MessageUsage | null = null;
    if (usage) {
      const costUsd = await estimateCostOrNull(runtime.model, usage.p, usage.c).catch(() => null);
      usageRow = { promptTokens: usage.p, completionTokens: usage.c, costUsd };
      await recordUsage({ model: runtime.model, kind: agent ? 'agent' : 'chat', promptTokens: usage.p, completionTokens: usage.c, conversationId, projectId: conv.projectId, costUsd: costUsd ?? 0 });
    }

    // Persist whatever was produced (partial output survives aborts/errors).
    if (content || reasoning || toolCalls.length) {
      await insertMessage({
        id: assistantId,
        conversationId,
        parentId: assistantParent,
        role: 'assistant',
        content,
        reasoning: reasoning || null,
        toolCalls: toolCalls.length && !failure && !input.signal?.aborted ? toolCalls : null,
        usage: usageRow,
      });
      leafId = assistantId;
      yield { type: 'assistant_message', id: assistantId, content, usage: usageRow };
    }
    if (failure) {
      yield { type: 'error', message: failure };
      failed = true;
      break;
    }
    if (input.signal?.aborted) break;
    if (!toolCalls.length) {
      completed = true;
      break;
    }

    // One assistant message carrying all tool calls, then one result per call.
    chain.push({ role: 'assistant', content, toolCalls });
    for (const tc of toolCalls) {
      yield { type: 'tool_start', toolCallId: tc.id, name: tc.name };
      let args: Record<string, unknown> | null = null;
      try {
        const parsed = JSON.parse(tc.arguments || '{}');
        args = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
      } catch {
        args = null;
      }
      const ctx: ToolContext = {
        projectId: conv.projectId,
        conversationId,
        agentId: agent?.id ?? null,
        model: runtime.model,
        allowedTools: agent?.tools ?? null,
        mode,
        depth: input.depth ?? 0,
        callChain: input.callChain ?? (agent ? [agent.id] : []),
        approvalTimeoutMs: input.approvalTimeoutMs,
        signal: input.signal,
      };
      const result = args
        ? await executeTool(tc.name, args, ctx, mode)
        : { ok: false, content: `Invalid JSON arguments for ${tc.name}: ${tc.arguments.slice(0, 200)}`, isError: true };
      const toolParentId = leafId;
      const toolMsgId = await insertMessage({
        conversationId,
        parentId: toolParentId,
        role: 'tool',
        content: result.content,
        toolCallId: tc.id,
        toolName: tc.name,
      });
      leafId = toolMsgId;
      chain.push({ role: 'tool', content: result.content, toolCallId: tc.id, name: tc.name });
      yield { type: 'tool_result', toolCallId: tc.id, name: tc.name, content: result.content, ok: result.ok, messageId: toolMsgId, parentId: toolParentId };
      if (input.signal?.aborted) break;
    }
  }

  if (!completed && !failed && !input.signal?.aborted) {
    const last = chain[chain.length - 1];
    if (last?.role === 'tool') yield { type: 'error', message: `Stopped after ${maxSteps} tool steps (mode ${mode}).` };
  }
  await db.update(conversations).set({ updatedAt: new Date() }).where(eq(conversations.id, conversationId));
  yield { type: 'done', leafId };
}
