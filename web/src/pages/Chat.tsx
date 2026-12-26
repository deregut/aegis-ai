import { useEffect, useMemo, useRef, useState, useCallback } from 'react';
import { useParams, useNavigate, useSearchParams, Link } from 'react-router-dom';
import { api, apiDownload, apiUrl, readEvents } from '../api/client';
import { t } from '../i18n';
import { Button, Select, Textarea } from '../components/ui';
import { useMobile, usePersistedFlag } from '../components/useMobile';
import { iconBtn } from '../components/Layout';
import MdInner from '../components/MdInner';
import { ToolCard, type ToolCallState } from '../components/ToolCard';
import { ApprovalItem, type Approval } from '../components/Approvals';

interface Conv { id: string; title: string; projectId?: string | null }
interface Msg {
  id: string;
  parentId: string | null;
  role: string;
  content: string;
  reasoning?: string | null;
  toolCalls?: { id: string; name: string; arguments: string }[] | null;
  toolCallId?: string | null;
  toolName?: string | null;
  orderNum: number;
}
interface Project { id: string; name: string }
interface Agent { id: string; name: string; enabled?: boolean }

/** children by parent, newest last */
function childrenOf(all: Msg[]) {
  const map = new Map<string | null, Msg[]>();
  for (const m of all) {
    const k = m.parentId ?? null;
    if (!map.has(k)) map.set(k, []);
    map.get(k)!.push(m);
  }
  for (const list of map.values()) list.sort((a, b) => a.orderNum - b.orderNum);
  return map;
}

/** Follow the newest child until a leaf. */
function newestLeaf(id: string, kids: Map<string | null, Msg[]>): string {
  let cur = id;
  const seen = new Set<string>();
  for (;;) {
    if (seen.has(cur)) return cur;
    seen.add(cur);
    const next = kids.get(cur);
    if (!next?.length) return cur;
    cur = next[next.length - 1].id;
  }
}

function chainTo(leaf: string | null, all: Msg[]): Msg[] {
  const byId = new Map(all.map((m) => [m.id, m]));
  const out: Msg[] = [];
  const seen = new Set<string>();
  let cur = leaf ? byId.get(leaf) : undefined;
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    out.push(cur);
    cur = cur.parentId ? byId.get(cur.parentId) : undefined;
  }
  return out.reverse();
}

export default function ChatPage() {
  const { conversationId: routeId } = useParams();
  const nav = useNavigate();
  const mobile = useMobile();
  const [deskList, setDeskList] = usePersistedFlag('aegis.chats.open', true);
  const [mobileList, setMobileList] = useState(false);
  const listOpen = mobile ? mobileList : deskList;
  const setListOpen = (v: boolean) => (mobile ? setMobileList(v) : setDeskList(v));
  const [optsOpen, setOptsOpen] = useState(false);
  const sel: React.CSSProperties = mobile ? { flex: '1 1 100%' } : { width: 190 };
  const [search] = useSearchParams();
  const [convos, setConvos] = useState<Conv[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [modelOptions, setModelOptions] = useState<string[]>([]);
  const [all, setAll] = useState<Msg[]>([]);
  const [leaf, setLeaf] = useState<string | null>(null);
  const [input, setInput] = useState('');
  const [streaming, setStreaming] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [model, setModel] = useState('');
  const [mode, setMode] = useState('');
  const [agentId, setAgentId] = useState('');
  const [newProjectId, setNewProjectId] = useState('');
  const [approvals, setApprovals] = useState<Approval[]>([]);
  const [toolState, setToolState] = useState<Record<string, ToolCallState['status']>>({});
  const abortRef = useRef<AbortController | null>(null);
  /** Conversation we just created and are streaming into: don't reload it on route change. */
  const freshConvRef = useRef<string | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);

  const refreshConvos = useCallback(() => api<Conv[]>('/conversations').then(setConvos).catch(() => {}), []);

  const loadConv = useCallback(async (id: string, preferLeaf?: string | null) => {
    const rows = await api<Msg[]>(`/conversations/${id}/messages`);
    setAll(rows);
    if (preferLeaf && rows.some((r) => r.id === preferLeaf)) setLeaf(preferLeaf);
    else {
      const newest = [...rows].sort((a, b) => b.orderNum - a.orderNum)[0];
      setLeaf(newest?.id ?? null);
    }
  }, []);

  useEffect(() => {
    refreshConvos();
    api<Project[]>('/projects').then(setProjects).catch(() => {});
    api<{ items: Agent[] }>('/agents').then((r) => setAgents(r.items)).catch(() => {});
    api<{ model: string; models?: string[]; enabled: boolean }[]>('/providers/chat')
      .then((list) => setModelOptions([...new Set(list.filter((p) => p.enabled).flatMap((p) => (p.models?.length ? p.models : p.model ? [p.model] : [])))]))
      .catch(() => {});
  }, [refreshConvos]);

  // Deep links from Projects / Agents: /chat?project=… or /chat?agent=…
  useEffect(() => {
    const p = search.get('project');
    const a = search.get('agent');
    if (p) setNewProjectId(p);
    if (a) setAgentId(a);
  }, [search]);

  useEffect(() => {
    if (routeId && routeId === freshConvRef.current) return;
    setError('');
    setNotice('');
    if (routeId) loadConv(routeId).catch((e) => setError(String(e.message ?? e)));
    else {
      setAll([]);
      setLeaf(null);
    }
  }, [routeId, loadConv]);

  // Pending approvals / questions for this conversation (polled while a turn runs).
  useEffect(() => {
    if (!streaming || !routeId) {
      setApprovals([]);
      return;
    }
    const tick = () =>
      api<{ items: Approval[] }>('/approvals')
        .then((r) => setApprovals(r.items.filter((a) => a.conversationId === routeId)))
        .catch(() => {});
    tick();
    const iv = setInterval(tick, 2000);
    return () => clearInterval(iv);
  }, [streaming, routeId]);

  const kids = useMemo(() => childrenOf(all), [all]);
  const chain = useMemo(() => chainTo(leaf, all), [leaf, all]);
  const toolResults = useMemo(() => {
    const m = new Map<string, Msg>();
    for (const r of all) if (r.role === 'tool' && r.toolCallId) m.set(r.toolCallId, r);
    return m;
  }, [all]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ block: 'end' });
  }, [chain.length, streaming]);

  const ensureConversation = async (): Promise<string> => {
    if (routeId) return routeId;
    const c = await api<Conv>('/conversations', { method: 'POST', body: JSON.stringify({ projectId: newProjectId || null }) });
    setConvos((p) => [c, ...p]);
    freshConvRef.current = c.id;
    nav(`/chat/${c.id}`, { replace: true });
    return c.id; // use the id directly: the route param updates asynchronously
  };

  /** Stream a turn from any chat endpoint, applying events to local state. */
  const stream = async (convId: string, path: string, body: Record<string, unknown>) => {
    setStreaming(true);
    setError('');
    setNotice('');
    setToolState({});
    const abort = new AbortController();
    abortRef.current = abort;
    let current: string | null = null;
    let finalLeaf: string | null = null;
    const patch = (id: string, f: (m: Msg) => Msg) => setAll((p) => p.map((m) => (m.id === id ? f(m) : m)));
    try {
      const res = await fetch(apiUrl(path), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify(body),
        signal: abort.signal,
      });
      if (!res.ok || !res.body) {
        const b = await res.json().catch(() => ({}));
        throw new Error(b.error ?? `HTTP ${res.status}`);
      }
      await readEvents(res, (ev) => {
        switch (ev.type) {
          case 'user_message':
            setAll((p) => [...p.filter((m) => !m.id.startsWith('tmp-')), { id: ev.id, parentId: ev.parentId ?? null, role: 'user', content: ev.content, orderNum: Number.MAX_SAFE_INTEGER - 3 }]);
            setLeaf(ev.id);
            break;
          case 'assistant_start':
            current = ev.id;
            setAll((p) => [...p, { id: ev.id, parentId: ev.parentId, role: 'assistant', content: '', reasoning: '', toolCalls: [], orderNum: Number.MAX_SAFE_INTEGER - 2 }]);
            setLeaf(ev.id);
            break;
          case 'delta':
            if (current) patch(current, (m) => ({ ...m, content: m.content + ev.text }));
            break;
          case 'reasoning':
            if (current) patch(current, (m) => ({ ...m, reasoning: (m.reasoning ?? '') + ev.text }));
            break;
          case 'tool_call':
            if (current) patch(current, (m) => ({ ...m, toolCalls: [...(m.toolCalls ?? []), { id: ev.id, name: ev.name, arguments: ev.arguments }] }));
            setToolState((s) => ({ ...s, [ev.id]: 'pending' }));
            break;
          case 'tool_start':
            setToolState((s) => ({ ...s, [ev.toolCallId]: 'running' }));
            break;
          case 'tool_result':
            setToolState((s) => ({ ...s, [ev.toolCallId]: ev.ok ? 'done' : 'error' }));
            setAll((p) => [...p, { id: ev.messageId, parentId: null, role: 'tool', content: ev.content, toolCallId: ev.toolCallId, toolName: ev.name, orderNum: Number.MAX_SAFE_INTEGER - 1 }]);
            break;
          case 'notice':
            setNotice(ev.message);
            break;
          case 'error':
            setError(ev.message);
            break;
          case 'done':
            finalLeaf = ev.leafId;
            break;
        }
      });
    } catch (e: any) {
      if (e?.name !== 'AbortError') setError(String(e?.message ?? e));
    } finally {
      setStreaming(false);
      abortRef.current = null;
      await loadConv(convId, finalLeaf ?? current).catch(() => {});
      refreshConvos();
    }
  };

  const options = () => ({
    ...(model ? { model } : {}),
    ...(mode ? { mode } : {}),
    ...(agentId ? { agentId } : {}),
  });

  const send = async () => {
    const text = input.trim();
    if (!text || streaming) return;
    try {
      const convId = await ensureConversation();
      setInput('');
      const parentId = leaf && !leaf.startsWith('tmp-') ? leaf : null;
      setAll((p) => [...p, { id: `tmp-${Date.now()}`, parentId, role: 'user', content: text, orderNum: Number.MAX_SAFE_INTEGER - 4 }]);
      await stream(convId, `/chat/${convId}`, { content: text, parentId, ...options() });
    } catch (e: any) {
      setError(String(e?.message ?? e));
    }
  };

  const regenerate = (messageId: string) => routeId && stream(routeId, `/conversations/${routeId}/regenerate`, { messageId, ...options() });
  const edit = (messageId: string, content: string) => routeId && stream(routeId, `/conversations/${routeId}/edit`, { messageId, content, ...options() });

  const switchSibling = (m: Msg, dir: -1 | 1) => {
    const sibs = (kids.get(m.parentId ?? null) ?? []).filter((s) => s.role === m.role);
    const i = sibs.findIndex((s) => s.id === m.id);
    const next = sibs[i + dir];
    if (next) setLeaf(newestLeaf(next.id, kids));
  };

  const removeConv = async (id: string) => {
    if (!confirm('Delete this conversation?')) return;
    await api(`/conversations/${id}`, { method: 'DELETE' });
    if (id === routeId) nav('/chat');
    refreshConvos();
  };

  const visible = chain.filter((m) => m.role !== 'tool');
  const lastAssistant = [...visible].reverse().find((m) => m.role === 'assistant');

  const pick = (path: string) => {
    nav(path);
    if (mobile) setListOpen(false);
  };

  return (
    <div style={{ display: 'flex', height: '100%', gap: mobile ? 0 : 16, position: 'relative' }}>
      {listOpen && mobile && <div onClick={() => setListOpen(false)} style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.5)', zIndex: 30 }} />}
      {listOpen && (
      <aside
        style={{
          width: 260,
          borderRight: '1px solid #1f2937',
          paddingRight: 16,
          overflowY: 'auto',
          flexShrink: 0,
          ...(mobile ? { position: 'fixed', top: 0, bottom: 0, left: 0, zIndex: 40, width: '82vw', maxWidth: 320, background: '#0b1220', padding: 12, boxShadow: '0 0 40px rgba(0,0,0,0.6)' } : {}),
        }}
      >
        <div style={{ display: 'flex', gap: 8, marginBottom: 10 }}>
          <Button variant="ghost" onClick={() => pick('/chat')} style={{ flex: 1 }}>
            {t('chat.newConversation')}
          </Button>
          <button onClick={() => setListOpen(false)} style={iconBtn} title="Hide chats" aria-label="Hide chats">{mobile ? '✕' : '«'}</button>
        </div>
        {!convos.length && <div style={{ fontSize: 13, color: '#6b7280', padding: '4px 10px' }}>No chats yet.</div>}
        {convos.map((c) => (
          <div
            key={c.id}
            onClick={() => pick(`/chat/${c.id}`)}
            style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '8px 10px', borderRadius: 8, cursor: 'pointer', background: c.id === routeId ? '#1f2937' : 'transparent', marginBottom: 4, fontSize: 13, color: '#d1d5db' }}
          >
            <span style={{ flex: 1, minWidth: 0 }}>
              <span style={{ display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{c.title}</span>
              {c.projectId && <span style={{ display: 'block', fontSize: 11, color: '#6b7280', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{projects.find((p) => p.id === c.projectId)?.name ?? 'project'}</span>}
            </span>
            <button title="Delete" onClick={(e) => { e.stopPropagation(); removeConv(c.id); }} style={{ background: 'none', border: 'none', color: '#6b7280', cursor: 'pointer' }}>×</button>
          </div>
        ))}
      </aside>
      )}
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', minWidth: 0 }}>
        <div style={{ display: 'flex', gap: 8, marginBottom: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          {!listOpen && (
            <button onClick={() => setListOpen(true)} style={iconBtn} title="Show chats" aria-label="Show chats">Chats</button>
          )}
          {mobile && (
            <button onClick={() => setOptsOpen(!optsOpen)} style={iconBtn} title="Chat options">{optsOpen ? 'Hide options' : 'Options'}</button>
          )}
          {(!mobile || optsOpen) && (<>
          {!routeId ? (
            <Select value={newProjectId} onChange={(e) => setNewProjectId(e.target.value)} style={{ ...sel }} title="Project for the new chat">
              <option value="">No project</option>
              {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </Select>
          ) : (
            (() => {
              const pid = convos.find((c) => c.id === routeId)?.projectId;
              const pname = pid ? projects.find((p) => p.id === pid)?.name : null;
              return pname ? <span style={{ fontSize: 13, color: '#9ca3af' }}>Project: {pname}</span> : null;
            })()
          )}
          <Select value={model} onChange={(e) => setModel(e.target.value)} style={{ ...sel }} title="Model">
            <option value="">{modelOptions.length ? 'default model' : 'no model configured'}</option>
            {modelOptions.map((m) => <option key={m} value={m}>{m}</option>)}
          </Select>
          <Select value={mode} onChange={(e) => setMode(e.target.value)} style={{ ...sel }} title="Permissions for this turn">
            <option value="">permissions: default</option>
            <option value="readonly">read-only</option>
            <option value="smart">smart (approve risky tools)</option>
            <option value="root">full access (no approvals)</option>
          </Select>
          {agents.length > 0 && (
            <Select value={agentId} onChange={(e) => setAgentId(e.target.value)} style={{ ...sel }} title="Agent">
              <option value="">default assistant</option>
              {agents.filter((a) => a.enabled !== false).map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </Select>
          )}
          {routeId && (
            <Button variant="ghost" onClick={() => apiDownload(`/conversations/${routeId}/export${leaf ? `?leaf=${leaf}` : ''}`)} style={{ marginLeft: mobile ? 0 : 'auto' }}>
              {t('chat.exportMarkdown')}
            </Button>
          )}
          </>)}
        </div>
        <div style={{ flex: 1, overflowY: 'auto', padding: '8px 4px' }}>
          {!routeId && !visible.length && (
            <div style={{ color: '#6b7280', textAlign: 'center', marginTop: 60, lineHeight: 1.7 }}>
              {modelOptions.length ? (
                t('chat.noConversation')
              ) : (
                <>
                  No chat model is set up yet. <Link to="/settings" style={{ color: '#a5b4fc' }}>Add a provider in Settings</Link> with your endpoint, API key and models, then come back.
                </>
              )}
            </div>
          )}
          {visible.map((m) => {
            const sibs = (kids.get(m.parentId ?? null) ?? []).filter((s) => s.role === m.role && !s.id.startsWith('tmp-'));
            return (
              <MessageRow
                key={m.id}
                m={m}
                toolResults={toolResults}
                toolState={toolState}
                siblings={{ index: sibs.findIndex((s) => s.id === m.id), count: sibs.length }}
                onPrev={() => switchSibling(m, -1)}
                onNext={() => switchSibling(m, 1)}
                onRegenerate={!streaming && m.id === lastAssistant?.id ? () => regenerate(m.id) : undefined}
                onEdit={!streaming && m.role === 'user' && !m.id.startsWith('tmp-') ? (c) => edit(m.id, c) : undefined}
              />
            );
          })}
          {streaming && <div style={{ color: '#6b7280', fontSize: 13 }}>{t('chat.thinking')}</div>}
          {approvals.map((a) => (
            <ApprovalItem key={a.id} a={a} onDone={() => setApprovals((p) => p.filter((x) => x.id !== a.id))} />
          ))}
          <div ref={bottomRef} />
        </div>
        {notice && <div style={{ color: '#fbbf24', fontSize: 13, marginBottom: 8 }}>{notice}</div>}
        {error && <div style={{ color: '#f87171', fontSize: 13, marginBottom: 8 }}>{error}</div>}
        <div style={{ display: 'flex', gap: 8, borderTop: '1px solid #1f2937', paddingTop: 12, alignItems: 'flex-end' }}>
          <Textarea
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder={t('chat.placeholder')}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                send();
              }
            }}
            disabled={streaming}
            style={{ minHeight: 44, maxHeight: 200 }}
          />
          {streaming ? (
            <Button variant="danger" onClick={() => abortRef.current?.abort()}>{t('chat.stop')}</Button>
          ) : (
            <Button onClick={send} disabled={!input.trim()}>{t('chat.send')}</Button>
          )}
        </div>
      </div>
    </div>
  );
}

function MessageRow(props: {
  m: Msg;
  toolResults: Map<string, Msg>;
  toolState: Record<string, ToolCallState['status']>;
  siblings: { index: number; count: number };
  onPrev: () => void;
  onNext: () => void;
  onRegenerate?: () => void;
  onEdit?: (content: string) => void;
}) {
  const { m } = props;
  const [showReasoning, setShowReasoning] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(m.content);
  const switcher =
    props.siblings.count > 1 ? (
      <span style={{ fontSize: 12, color: '#6b7280', display: 'inline-flex', gap: 4, alignItems: 'center' }}>
        <button onClick={props.onPrev} disabled={props.siblings.index <= 0} style={linkBtn}>‹</button>
        {props.siblings.index + 1}/{props.siblings.count}
        <button onClick={props.onNext} disabled={props.siblings.index >= props.siblings.count - 1} style={linkBtn}>›</button>
      </span>
    ) : null;

  if (m.role === 'user') {
    return (
      <div style={{ marginBottom: 12, display: 'flex', flexDirection: 'column', alignItems: 'flex-end' }}>
        {editing ? (
          <div style={{ width: '80%' }}>
            <Textarea value={draft} onChange={(e) => setDraft(e.target.value)} />
            <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end', marginTop: 6 }}>
              <Button variant="ghost" onClick={() => setEditing(false)}>{t('common.cancel')}</Button>
              <Button onClick={() => { setEditing(false); if (draft.trim()) props.onEdit?.(draft.trim()); }}>{t('common.save')}</Button>
            </div>
          </div>
        ) : (
          <div style={{ background: '#3730a3', color: '#fff', borderRadius: '12px 12px 2px 12px', padding: '8px 14px', maxWidth: '80%', fontSize: 14, whiteSpace: 'pre-wrap' }}>{m.content}</div>
        )}
        <div style={{ display: 'flex', gap: 8, marginTop: 2 }}>
          {switcher}
          {props.onEdit && !editing && <button style={linkBtn} onClick={() => { setDraft(m.content); setEditing(true); }}>{t('chat.edit')}</button>}
        </div>
      </div>
    );
  }
  return (
    <div style={{ marginBottom: 14 }}>
      {m.reasoning ? (
        <button onClick={() => setShowReasoning(!showReasoning)} style={{ ...linkBtn, fontSize: 12 }}>
          {t('chat.reasoning')} {showReasoning ? '▴' : '▾'}
        </button>
      ) : null}
      {showReasoning && m.reasoning && (
        <div style={{ background: '#0c1422', borderLeft: '2px solid #475569', padding: '8px 12px', color: '#94a3b8', fontSize: 13, margin: '6px 0', whiteSpace: 'pre-wrap' }}>{m.reasoning}</div>
      )}
      {m.toolCalls?.map((tc) => {
        const result = props.toolResults.get(tc.id);
        const status = props.toolState[tc.id] ?? (result ? 'done' : 'pending');
        return <ToolCard key={tc.id} call={{ id: tc.id, name: tc.name, arguments: tc.arguments, status, result: result?.content }} />;
      })}
      {m.content && (
        <div className="markdown-body" style={{ color: '#e5e7eb' }}>
          <MdInner>{m.content}</MdInner>
        </div>
      )}
      <div style={{ display: 'flex', gap: 8, marginTop: 2 }}>
        {switcher}
        {props.onRegenerate && <button style={linkBtn} onClick={props.onRegenerate}>{t('chat.regenerate')}</button>}
        {m.content && <button style={linkBtn} onClick={() => navigator.clipboard?.writeText(m.content)}>Copy</button>}
      </div>
    </div>
  );
}

const linkBtn: React.CSSProperties = { background: 'transparent', border: 'none', color: '#6b7280', cursor: 'pointer', padding: 0, fontSize: 12 };
