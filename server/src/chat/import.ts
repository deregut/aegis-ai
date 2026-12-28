/**
 * Conversation import. Accepts:
 *  - the app's own Markdown export (GET /conversations/:id/export):
 *      "# Title" then "## user" / "## assistant" / "## system" / "## tool (name)" sections;
 *  - JSON: { title?, systemPrompt?, messages: [{ role, content }] }, an array of
 *    such conversations, { conversations: [...] }, or a bare array of messages
 *    (the rows GET /conversations/:id/messages returns work too).
 *
 * Imported conversations are linear (one branch). Tool calls and tool results
 * are not imported: without the matching call ids they can't be replayed to a
 * model, so only the user/assistant/system text is kept.
 */

export interface ImportedMessage {
  role: 'user' | 'assistant' | 'system';
  content: string;
}

export interface ImportedConversation {
  title: string;
  systemPrompt: string;
  messages: ImportedMessage[];
}

export const IMPORT_LIMITS = {
  conversations: 200,
  messagesPerConversation: 5000,
  messageChars: 200_000,
  titleChars: 200,
  systemPromptChars: 20_000,
};

export class ImportError extends Error {}

const ROLES = new Set(['user', 'assistant', 'system']);

/** Parse an export file's text (Markdown or JSON) into conversations. */
export function parseImport(text: string, filename = ''): ImportedConversation[] {
  const src = text.replace(/^\uFEFF/, '');
  const trimmed = src.trim();
  if (!trimmed) throw new ImportError('the file is empty');
  const looksJson = /\.json$/i.test(filename) || trimmed.startsWith('{') || trimmed.startsWith('[');
  let out: ImportedConversation[];
  if (looksJson) {
    let data: unknown;
    try {
      data = JSON.parse(trimmed);
    } catch {
      throw new ImportError('the file is not valid JSON');
    }
    out = parseJson(data, filename);
  } else {
    out = [parseMarkdown(src, filename)];
  }
  out = out.filter((c) => c.messages.length > 0);
  if (!out.length) throw new ImportError('no messages found in the file');
  if (out.length > IMPORT_LIMITS.conversations) throw new ImportError(`too many conversations (max ${IMPORT_LIMITS.conversations} per import)`);
  return out;
}

function baseTitle(filename: string): string {
  return filename.replace(/\.(md|markdown|json|txt)$/i, '').trim();
}

function clampTitle(t: string): string {
  return t.replace(/\s+/g, ' ').trim().slice(0, IMPORT_LIMITS.titleChars);
}

function finish(title: string, systemPrompt: string, msgs: ImportedMessage[]): ImportedConversation {
  // Merge neighbours with the same role (left behind when tool steps are dropped).
  const merged: ImportedMessage[] = [];
  for (const m of msgs) {
    const content = m.content.trim();
    if (!content) continue;
    const last = merged[merged.length - 1];
    if (last && last.role === m.role) last.content = `${last.content}\n\n${content}`;
    else merged.push({ role: m.role, content });
  }
  if (merged.length > IMPORT_LIMITS.messagesPerConversation) throw new ImportError(`a conversation has more than ${IMPORT_LIMITS.messagesPerConversation} messages`);
  for (const m of merged) {
    if (m.content.length > IMPORT_LIMITS.messageChars) m.content = m.content.slice(0, IMPORT_LIMITS.messageChars);
  }
  const firstUser = merged.find((m) => m.role === 'user')?.content ?? '';
  return {
    title: clampTitle(title) || clampTitle(firstUser.slice(0, 60)) || 'Imported chat',
    systemPrompt: systemPrompt.slice(0, IMPORT_LIMITS.systemPromptChars),
    messages: merged,
  };
}

// ── Markdown (the app's own export) ─────────────────────────────────────────
const SECTION = /^## (user|assistant|system|tool)(?: \((.*)\))?[ \t]*$/;

/** An assistant section that only holds the tool-call JSON the exporter writes for tool steps. */
function isToolCallDump(body: string): boolean {
  const m = /^```json\n([\s\S]*)\n```$/.exec(body.trim());
  if (!m) return false;
  try {
    const v = JSON.parse(m[1]);
    return Array.isArray(v) && v.length > 0 && v.every((x) => x && typeof x === 'object' && 'name' in x && 'arguments' in x);
  } catch {
    return false;
  }
}

export function parseMarkdown(text: string, filename = ''): ImportedConversation {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  let title = '';
  let i = 0;
  while (i < lines.length && !lines[i].trim()) i++;
  const h1 = /^# (.+)$/.exec(lines[i] ?? '');
  if (h1) {
    title = h1[1];
    i++;
  }
  const sections: { role: string; body: string[] }[] = [];
  const preamble: string[] = [];
  let fence = false;
  for (; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    const sec = !fence ? SECTION.exec(line) : null;
    if (sec) {
      sections.push({ role: sec[1], body: [] });
      continue;
    }
    if (sections.length) sections[sections.length - 1].body.push(line);
    else preamble.push(line);
  }
  if (!sections.length) {
    // Not an Aegis export: import the whole text as one user message.
    const body = preamble.join('\n').trim();
    return finish(title || baseTitle(filename), '', body ? [{ role: 'user', content: body }] : []);
  }
  const msgs: ImportedMessage[] = [];
  for (const s of sections) {
    const body = s.body.join('\n').trim();
    if (s.role === 'tool') continue;
    if (s.role === 'assistant' && isToolCallDump(body)) continue;
    msgs.push({ role: s.role as ImportedMessage['role'], content: body });
  }
  return finish(title || baseTitle(filename), '', msgs);
}

// ── JSON ────────────────────────────────────────────────────────────────────
function str(v: unknown): string {
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) {
    // content parts: [{ type: 'text', text }] or strings
    return v.map((p) => (typeof p === 'string' ? p : p && typeof p === 'object' && typeof (p as { text?: unknown }).text === 'string' ? (p as { text: string }).text : '')).filter(Boolean).join('\n');
  }
  return '';
}

function messagesFrom(list: unknown[]): ImportedMessage[] {
  const rows = list.filter((m): m is Record<string, unknown> => !!m && typeof m === 'object');
  // Rows from the messages API carry orderNum: keep their order.
  if (rows.every((r) => typeof r.orderNum === 'number')) rows.sort((a, b) => (a.orderNum as number) - (b.orderNum as number));
  const out: ImportedMessage[] = [];
  for (const r of rows) {
    const role = String(r.role ?? r.author ?? '').toLowerCase();
    if (!ROLES.has(role)) continue; // tool / function results are skipped
    out.push({ role: role as ImportedMessage['role'], content: str(r.content ?? r.text) });
  }
  return out;
}

function conversationFrom(v: unknown, filename: string, index: number, total: number): ImportedConversation {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new ImportError(`conversation ${index + 1} is not an object`);
  const o = v as Record<string, unknown>;
  if (!Array.isArray(o.messages)) throw new ImportError(`conversation ${index + 1} has no "messages" array`);
  const fallback = total > 1 ? '' : baseTitle(filename);
  return finish(typeof o.title === 'string' ? o.title : fallback, typeof o.systemPrompt === 'string' ? o.systemPrompt : '', messagesFrom(o.messages));
}

export function parseJson(data: unknown, filename = ''): ImportedConversation[] {
  if (Array.isArray(data)) {
    if (!data.length) throw new ImportError('the file holds an empty list');
    const first = data[0] as Record<string, unknown> | null;
    // A bare list of messages, or a list of conversations.
    if (first && typeof first === 'object' && 'role' in first) return [finish(baseTitle(filename), '', messagesFrom(data))];
    return data.map((c, i) => conversationFrom(c, filename, i, data.length));
  }
  if (data && typeof data === 'object') {
    const o = data as Record<string, unknown>;
    if (Array.isArray(o.conversations)) return o.conversations.map((c, i, all) => conversationFrom(c, filename, i, all.length));
    if (Array.isArray(o.messages)) return [conversationFrom(o, filename, 0, 1)];
  }
  throw new ImportError('unrecognised JSON: expected { title, messages: [{ role, content }] } or a list of them');
}
