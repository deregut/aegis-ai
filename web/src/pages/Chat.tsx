import { useEffect, useMemo, useRef, useState, useCallback } from 'react';
import { useParams, useNavigate, useSearchParams, Link } from 'react-router-dom';
import { api, apiDownload, apiUrl, readEvents, uploadFile } from '../api/client';
import FilePreview from '../components/FilePreview';
import { notify, askNotifyPermission } from '../lib/notify';
import { t } from '../i18n';
import { Button, Select, Textarea } from '../components/ui';
import { useMobile, usePersistedFlag } from '../components/useMobile';
import { iconBtn } from '../components/Layout';
import MdInner from '../components/MdInner';
import { ToolCard, type ToolCallState } from '../components/ToolCard';
import { ApprovalItem, type Approval } from '../components/Approvals';

interface Conv { id: string; title: string; projectId?: string | null; updatedAt?: string; pinned?: boolean; systemPrompt?: string | null }
interface Prompt { title: string; text: string }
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
  attachments?: Att[] | null;
  usage?: { promptTokens: number; completionTokens: number; costUsd: number } | null;
}
interface Att { fileId: string; name: string; mime: string; size: number; path?: string }
interface Pending { key: string; name: string; mime: string; size: number; fileId?: string; error?: string }
interface Project { id: string; name: string; defaultModel?: string | null; permissionMode?: string }
interface Agent { id: string; name: string; enabled?: boolean; model?: string | null; permissionMode?: string }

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
  const [pending, setPending] = useState<Pending[]>([]);
  const [q, setQ] = useState('');
  const [prompts, setPrompts] = useState<Prompt[]>([]);
  const [chatPrompt, setChatPrompt] = useState('');
  const importRef = useRef<HTMLInputElement>(null);
  const [hits, setHits] = useState<Conv[] | null>(null);
  const [preview, setPreview] = useState<Att | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const sel: React.CSSProperties = mobile ? { flex: '1 1 100%' } : { width: 220 };
  const inputRef = useRef<HTMLTextAreaElement>(null);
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
  const stoppedRef = useRef(false);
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
    stoppedRef.current = false;
    let current: string | null = null;
    let finalLeaf: string | null = null;
    const patch = (id: string, f: (m: Msg) => Msg) => setAll((p) => p.map((m) => (m.id === id ? f(m) : m)));
    // Fallback for hosts whose proxy buffers the stream: until the first event
    // arrives, poll the server for the answer written so far and show it.
    let gotEvent = false;
    const liveId = `live-${Date.now()}`;
    let liveParent: string | null | undefined;
    let liveSeq = -1;
    const poller = setInterval(async () => {
      if (gotEvent) return;
      const l = await api<{ running: boolean; seq?: number; text?: string; reasoning?: string; tools?: { name: string; state: string }[] }>(`/chat/${convId}/live`).catch(() => null);
      if (!l?.running || gotEvent || l.seq === liveSeq) return;
      liveSeq = l.seq ?? 0;
      const tools = (l.tools ?? []).map((t) => `\n\n_${t.state === 'running' ? 'Running' : t.state === 'done' ? 'Ran' : 'Failed'} ${t.name}_`).join('');
      const content = (l.text ?? '') + tools;
      setLeaf((prev) => {
        if (liveParent === undefined) liveParent = prev;
        return liveId;
      });
      setAll((p) =>
        p.some((m) => m.id === liveId)
          ? p.map((m) => (m.id === liveId ? { ...m, content, reasoning: l.reasoning ?? '' } : m))
          : [...p, { id: liveId, parentId: liveParent ?? null, role: 'assistant', content, reasoning: l.reasoning ?? '', toolCalls: [], orderNum: Number.MAX_SAFE_INTEGER - 2 }],
      );
    }, 700);
    const dropLive = () => {
      if (gotEvent) return;
      gotEvent = true;
      clearInterval(poller);
      setAll((p) => p.filter((m) => m.id !== liveId));
      if (liveParent !== undefined) setLeaf(liveParent);
    };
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
        dropLive();
        switch (ev.type) {
          case 'user_message':
            setAll((p) => [...p.filter((m) => !m.id.startsWith('tmp-')), { id: ev.id, parentId: ev.parentId ?? null, role: 'user', content: ev.content, attachments: ev.attachments ?? null, orderNum: Number.MAX_SAFE_INTEGER - 3 }]);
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
          case 'assistant_message':
            if (ev.usage) patch(ev.id, (m) => ({ ...m, usage: ev.usage }));
            break;
          case 'done':
            finalLeaf = ev.leafId;
            notify('Aegis AI: answer ready', 'Your chat has a new answer.');
            break;
        }
      });
    } catch (e: any) {
      if (e?.name !== 'AbortError') setError(String(e?.message ?? e));
    } finally {
      clearInterval(poller);
      abortRef.current = null;
      if (!finalLeaf && !stoppedRef.current) {
        // The connection dropped (proxy timeout, network) but the server keeps
        // working on the answer: follow it until it is saved.
        setNotice('Connection interrupted — still receiving the answer…');
        for (let i = 0; i < 300; i++) {
          const r = await api<{ running: boolean }>(`/chat/${convId}/running`).catch(() => ({ running: false }));
          await loadConv(convId).catch(() => {});
          if (!r.running) break;
          await new Promise((res) => setTimeout(res, 2000));
        }
        setNotice('');
        setError('');
      } else {
        await loadConv(convId, finalLeaf ?? current).catch(() => {});
      }
      setStreaming(false);
      refreshConvos();
    }
  };

  /** Upload chosen/pasted/dropped files into this chat's file space (folder "attachments"). */
  const attach = async (list: FileList | File[]) => {
    const spaceId = (routeId ? convos.find((c) => c.id === routeId)?.projectId : newProjectId) || null;
    for (const file of Array.from(list).slice(0, 10)) {
      const key = `${Date.now()}-${Math.random()}`;
      setPending((p) => [...p, { key, name: file.name || 'pasted-image.png', mime: file.type || 'application/octet-stream', size: file.size }]);
      try {
        const named = file.name ? file : new File([file], `pasted-${Date.now()}.png`, { type: file.type || 'image/png' });
        const row = await uploadFile(named, { projectId: spaceId, path: 'attachments' });
        setPending((p) => p.map((x) => (x.key === key ? { ...x, name: named.name, fileId: (row as any).id } : x)));
      } catch (e: any) {
        setPending((p) => p.map((x) => (x.key === key ? { ...x, error: e.message ?? String(e) } : x)));
      }
    }
  };

  const stop = async () => {
    stoppedRef.current = true;
    const id = routeId ?? freshConvRef.current;
    if (id) await api(`/chat/${id}/stop`, { method: 'POST', body: '{}' }).catch(() => {});
    abortRef.current?.abort();
  };

  // grow the composer with its content
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 220)}px`;
  }, [input]);

  const options = () => ({
    ...(model ? { model } : {}),
    ...(mode ? { mode } : {}),
    ...(agentId ? { agentId } : {}),
  });

  const send = async () => {
    const text = input.trim();
    const ready = pending.filter((p) => p.fileId);
    if ((!text && !ready.length) || streaming || pending.some((p) => !p.fileId && !p.error)) return;
    try {
      askNotifyPermission();
      const isNew = !routeId;
      const convId = await ensureConversation();
      if (isNew && chatPrompt.trim()) await api(`/conversations/${convId}`, { method: 'PATCH', body: JSON.stringify({ systemPrompt: chatPrompt }) });
      setInput('');
      setPending([]);
      const atts: Att[] = ready.map((p) => ({ fileId: p.fileId!, name: p.name, mime: p.mime, size: p.size }));
      const parentId = leaf && !leaf.startsWith('tmp-') ? leaf : null;
      const tmpId = `tmp-${Date.now()}`;
      setAll((p) => [...p, { id: tmpId, parentId, role: 'user', content: text, attachments: atts, orderNum: Number.MAX_SAFE_INTEGER - 4 }]);
      setLeaf(tmpId); // show the message right away, before the server answers
      await stream(convId, `/chat/${convId}`, { content: text, parentId, ...(atts.length ? { attachments: atts.map((a) => a.fileId) } : {}), ...options() });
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

  // search titles and message text (server-side), debounced
  useEffect(() => {
    if (!q.trim()) { setHits(null); return; }
    const tm = setTimeout(() => api<Conv[]>(`/conversations?q=${encodeURIComponent(q.trim())}`).then(setHits).catch(() => setHits([])), 250);
    return () => clearTimeout(tm);
  }, [q]);
  const shown = hits ?? convos;
  useEffect(() => {
    api<Record<string, unknown>>('/settings').then((st) => setPrompts(Array.isArray(st.prompts) ? (st.prompts as Prompt[]) : [])).catch(() => {});
  }, []);
  useEffect(() => {
    setChatPrompt(convos.find((c) => c.id === routeId)?.systemPrompt ?? '');
  }, [routeId, convos]);
  const saveChatPrompt = async () => {
    if (!routeId) return;
    if ((convos.find((c) => c.id === routeId)?.systemPrompt ?? '') === chatPrompt) return;
    await api(`/conversations/${routeId}`, { method: 'PATCH', body: JSON.stringify({ systemPrompt: chatPrompt }) });
    refreshConvos();
  };
  const togglePin = async (c: Conv) => {
    await api(`/conversations/${c.id}`, { method: 'PATCH', body: JSON.stringify({ pinned: !c.pinned }) });
    refreshConvos();
  };
  const importChats = async (file: File) => {
    try {
      const data = JSON.parse(await file.text());
      const r = await api<{ conversations: number; messages: number }>('/conversations/import', { method: 'POST', body: JSON.stringify({ data, projectId: newProjectId || null }) });
      setNotice(`Imported ${r.conversations} chat${r.conversations === 1 ? '' : 's'} (${r.messages} messages).`);
      refreshConvos();
    } catch (e: any) {
      setError(`Import failed: ${e.message ?? e}`);
    }
  };
  const slash = input.startsWith('/') && !input.includes('\n') ? input.slice(1).toLowerCase() : null;
  const slashHits = slash !== null ? prompts.filter((p) => p.title.toLowerCase().includes(slash)).slice(0, 8) : [];
  const moveTo = async (projectId: string) => {
    if (!routeId) return;
    await api(`/conversations/${routeId}`, { method: 'PATCH', body: JSON.stringify({ projectId: projectId || null }) });
    refreshConvos();
  };

  const current = convos.find((c) => c.id === routeId);
  const currentProject = current?.projectId ? projects.find((p) => p.id === current.projectId)?.name : null;
  const rename = async (c: Conv) => {
    const title = prompt('Rename chat', c.title)?.trim();
    if (!title || title === c.title) return;
    await api(`/conversations/${c.id}`, { method: 'PATCH', body: JSON.stringify({ title }) });
    refreshConvos();
  };
  // waiting for the first token of the answer
  const lastMsg = visible[visible.length - 1];
  const waiting = streaming && (!lastMsg || lastMsg.role === 'user' || (lastMsg.role === 'assistant' && !lastMsg.content && !lastMsg.toolCalls?.length));
  const activeAgent = agents.find((a) => a.id === agentId);
  // What the server will use when the selectors are left on default: agent, then project, then global.
  const effProject = projects.find((p) => p.id === (current ? current.projectId : newProjectId));
  const MODE_NAME: Record<string, string> = { readonly: 'Read-only', smart: 'Smart', root: 'Full access' };
  const inheritedModel = activeAgent?.model ? { v: activeAgent.model, from: 'agent' } : effProject?.defaultModel ? { v: effProject.defaultModel, from: 'project' } : null;
  const inheritedMode = activeAgent?.permissionMode ? { v: activeAgent.permissionMode, from: 'agent' } : effProject?.permissionMode ? { v: effProject.permissionMode, from: 'project' } : { v: 'smart', from: 'default' };
  const shownModel = model || inheritedModel?.v || '';
  const shownMode = mode || inheritedMode.v;

  return (
    <div style={{ display: 'flex', height: '100%', gap: mobile ? 0 : 16, position: 'relative' }}>
      {listOpen && mobile && <div onClick={() => setListOpen(false)} style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.5)', zIndex: 30 }} />}
      {listOpen && (
        <aside
          style={{
            width: 260,
            borderRight: '1px solid #1f2937',
            paddingRight: 12,
            overflowY: 'auto',
            flexShrink: 0,
            ...(mobile ? { position: 'fixed', top: 0, bottom: 0, left: 0, zIndex: 40, width: '82vw', maxWidth: 320, background: '#0b1220', padding: 12, boxShadow: '0 0 40px rgba(0,0,0,0.6)' } : {}),
          }}
        >
          <div style={{ display: 'flex', gap: 8, marginBottom: 10 }}>
            <Button onClick={() => pick('/chat')} style={{ flex: 1 }}>+ {t('chat.newConversation')}</Button>
            <button onClick={() => setListOpen(false)} style={iconBtn} title="Hide chats" aria-label="Hide chats">{mobile ? '✕' : '«'}</button>
          </div>
          <input ref={importRef} type="file" accept=".json,application/json" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) importChats(f); e.target.value = ''; }} />
          <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: -4, marginBottom: 6 }}>
            <button onClick={() => importRef.current?.click()} style={{ ...linkBtn, fontSize: 12 }} title="Import chats from an Aegis JSON export or ChatGPT's conversations.json">Import chats</button>
          </div>
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search chats…" style={{ width: '100%', boxSizing: 'border-box', background: '#111827', border: '1px solid #1f2937', borderRadius: 8, color: '#e5e7eb', padding: '7px 10px', fontSize: 13, marginBottom: 8, outline: 'none' }} />
          {!shown.length && <div style={{ fontSize: 13, color: '#6b7280', padding: '4px 10px' }}>{q ? 'No chats match.' : 'Your chats will appear here.'}</div>}
          {shown.map((c) => (
            <div
              key={c.id}
              className="conv-item"
              onClick={() => pick(`/chat/${c.id}`)}
              style={{ display: 'flex', alignItems: 'center', gap: 4, padding: '8px 10px', borderRadius: 8, cursor: 'pointer', background: c.id === routeId ? '#1f2937' : 'transparent', marginBottom: 2, fontSize: 13, color: '#d1d5db' }}
            >
              <span style={{ flex: 1, minWidth: 0 }}>
                <span style={{ display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{c.pinned ? '📌 ' : ''}{c.title}</span>
                <span style={{ display: 'block', fontSize: 11, color: '#6b7280', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {c.projectId ? `${projects.find((p) => p.id === c.projectId)?.name ?? 'project'} · ` : ''}
                  {c.updatedAt ? when(c.updatedAt) : ''}
                </span>
              </span>
              <button className="conv-act" title={c.pinned ? 'Unpin' : 'Pin to top'} onClick={(e) => { e.stopPropagation(); togglePin(c); }} style={smallBtn}>{c.pinned ? '⊗' : '📌'}</button>
              <button className="conv-act" title="Rename" onClick={(e) => { e.stopPropagation(); rename(c); }} style={smallBtn}>✎</button>
              <button className="conv-act" title="Delete" onClick={(e) => { e.stopPropagation(); removeConv(c.id); }} style={smallBtn}>✕</button>
            </div>
          ))}
        </aside>
      )}

      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', minWidth: 0 }}>
        {/* header: chat title + compact controls */}
        <div style={{ display: 'flex', gap: 8, paddingBottom: 8, borderBottom: '1px solid #1f2937', flexWrap: 'wrap', alignItems: 'center' }}>
          {!listOpen && <button onClick={() => setListOpen(true)} style={iconBtn} title="Show chats" aria-label="Show chats">Chats</button>}
          <div style={{ flex: '1 1 160px', minWidth: 0 }}>
            <div style={{ fontWeight: 600, color: '#f1f5f9', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{current?.title ?? 'New chat'}</div>
            <div style={{ fontSize: 12, color: '#6b7280' }}>
              {(current ? currentProject : projects.find((p) => p.id === newProjectId)?.name) ? `Project: ${current ? currentProject : projects.find((p) => p.id === newProjectId)?.name}` : 'General'}
              {activeAgent ? ` · ${activeAgent.name}` : ''}
              {shownModel ? ` · ${shownModel}` : ''}
              {` · ${MODE_NAME[shownMode] ?? shownMode}`}
            </div>
          </div>
          <button onClick={() => setOptsOpen(!optsOpen)} style={iconBtn} title="Model, agent and permissions">{optsOpen ? 'Done' : 'Options'}</button>
          {routeId && !mobile && (
            <>
              <button onClick={() => apiDownload(`/conversations/${routeId}/export${leaf ? `?leaf=${leaf}` : ''}`)} style={iconBtn} title={t('chat.exportMarkdown')}>Export .md</button>
              <button onClick={() => apiDownload(`/conversations/${routeId}/export?format=json${leaf ? `&leaf=${leaf}` : ''}`)} style={iconBtn} title="Export as JSON (can be imported again)">.json</button>
            </>
          )}
        </div>
        {optsOpen && (
          <div style={{ display: 'flex', gap: 8, padding: '10px 0', flexWrap: 'wrap', alignItems: 'center', borderBottom: '1px solid #1f2937' }}>
            {!routeId && (
              <Select value={newProjectId} onChange={(e) => setNewProjectId(e.target.value)} style={sel} title="Project for the new chat">
                <option value="">General (no project)</option>
                {projects.map((p) => <option key={p.id} value={p.id}>Project: {p.name}</option>)}
              </Select>
            )}
            <Select value={model} onChange={(e) => setModel(e.target.value)} style={sel} title="Model">
              <option value="">{!modelOptions.length ? 'No model configured' : inheritedModel ? `Model: ${inheritedModel.v} (${inheritedModel.from} default)` : 'Model: default'}</option>
              {modelOptions.map((m) => <option key={m} value={m}>{m}</option>)}
            </Select>
            {agents.length > 0 && (
              <Select value={agentId} onChange={(e) => setAgentId(e.target.value)} style={sel} title="Agent">
                <option value="">Agent: default assistant</option>
                {agents.filter((a) => a.enabled !== false).map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
              </Select>
            )}
            <Select value={mode} onChange={(e) => setMode(e.target.value)} style={sel} title="Permissions for this turn">
              <option value="">{`Permissions: ${MODE_NAME[inheritedMode.v] ?? inheritedMode.v} (${inheritedMode.from === 'default' ? 'default' : `${inheritedMode.from} default`})`}</option>
              <option value="readonly">Read-only</option>
              <option value="smart">Smart (approve risky tools)</option>
              <option value="root">Full access (no approvals)</option>
            </Select>
            {routeId && (
              <Select value={current?.projectId ?? ''} onChange={(e) => moveTo(e.target.value)} style={sel} title="Move this chat to a project">
                <option value="">Chat in: General</option>
                {projects.map((p) => <option key={p.id} value={p.id}>Chat in: {p.name}</option>)}
              </Select>
            )}
            <textarea
              value={chatPrompt}
              onChange={(e) => setChatPrompt(e.target.value)}
              onBlur={saveChatPrompt}
              placeholder="Instructions for this chat only (added to the project and agent instructions)…"
              rows={2}
              style={{ flexBasis: '100%', background: '#111827', border: '1px solid #1f2937', borderRadius: 8, color: '#e5e7eb', padding: '8px 10px', fontSize: 13, fontFamily: 'inherit', resize: 'vertical' }}
            />
            {routeId && mobile && <Button variant="ghost" onClick={() => apiDownload(`/conversations/${routeId}/export${leaf ? `?leaf=${leaf}` : ''}`)}>{t('chat.exportMarkdown')}</Button>}
          </div>
        )}

        {/* messages */}
        <div style={{ flex: 1, overflowY: 'auto', padding: '16px 4px' }}>
          <div style={{ maxWidth: 820, margin: '0 auto' }}>
            {!visible.length && !streaming && (
              <div style={{ color: '#6b7280', textAlign: 'center', marginTop: 60, lineHeight: 1.7 }}>
                {modelOptions.length ? (
                  <>
                    <div style={{ fontSize: 20, color: '#e5e7eb', marginBottom: 6 }}>What can I help with?</div>
                    {routeId ? 'This chat is empty.' : 'Ask anything. Use Options to pick a model, an agent or a project.'}
                  </>
                ) : (
                  <>
                    No chat model is set up yet. <Link to="/settings" style={{ color: '#a5b4fc' }}>Add a provider in Settings</Link> with your endpoint, API key and models, then come back.
                  </>
                )}
              </div>
            )}
            {visible.map((m, idx) => {
              const sibs = (kids.get(m.parentId ?? null) ?? []).filter((s) => s.role === m.role && !s.id.startsWith('tmp-'));
              return (
                <MessageRow
                  key={m.id}
                  m={m}
                  continued={m.role === 'assistant' && visible[idx - 1]?.role === 'assistant'}
                  onOpenAttachment={setPreview}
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
            {waiting && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, color: '#94a3b8', fontSize: 13, margin: '4px 0 14px' }}>
                <span className="typing"><i /><i /><i /></span> {t('chat.thinking')}
              </div>
            )}
            {approvals.map((a) => (
              <ApprovalItem key={a.id} a={a} onDone={() => setApprovals((p) => p.filter((x) => x.id !== a.id))} />
            ))}
            {notice && <div style={{ color: '#fbbf24', fontSize: 13, margin: '8px 0' }}>{notice}</div>}
            {error && <div style={{ color: '#fca5a5', background: '#2a1215', border: '1px solid #7f1d1d', borderRadius: 8, padding: '8px 12px', fontSize: 13, margin: '8px 0' }}>{error}</div>}
            <div ref={bottomRef} />
          </div>
        </div>

        {/* composer */}
        <div
          style={{ maxWidth: 820, width: '100%', margin: '0 auto', paddingTop: 8 }}
          onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => { e.preventDefault(); setDragOver(false); if (e.dataTransfer.files.length) attach(e.dataTransfer.files); }}
        >
          {slash !== null && (
            <div style={{ background: '#111827', border: '1px solid #334155', borderRadius: 10, marginBottom: 6, padding: 4, maxHeight: 260, overflowY: 'auto' }}>
              {!prompts.length && <div style={{ fontSize: 13, color: '#6b7280', padding: 8 }}>No saved prompts yet. Add them in Settings → Prompt library.</div>}
              {prompts.length > 0 && !slashHits.length && <div style={{ fontSize: 13, color: '#6b7280', padding: 8 }}>No prompt matches “{slash}”.</div>}
              {slashHits.map((p) => (
                <div key={p.title} onMouseDown={(e) => { e.preventDefault(); setInput(p.text); inputRef.current?.focus(); }} style={{ padding: '6px 10px', borderRadius: 6, cursor: 'pointer', fontSize: 13 }} className="conv-item">
                  <div style={{ color: '#e5e7eb' }}>/{p.title}</div>
                  <div style={{ color: '#6b7280', fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{p.text}</div>
                </div>
              ))}
            </div>
          )}
          {pending.length > 0 && (
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 6 }}>
              {pending.map((p) => (
                <span key={p.key} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, background: '#1f2937', border: `1px solid ${p.error ? '#7f1d1d' : '#334155'}`, borderRadius: 8, padding: '4px 8px', color: p.error ? '#fca5a5' : '#cbd5e1', maxWidth: 260 }}>
                  {p.fileId && p.mime.startsWith('image/') ? <img src={apiUrl(`/files/${p.fileId}/content`)} alt="" style={{ width: 22, height: 22, objectFit: 'cover', borderRadius: 4 }} /> : <span>{p.error ? '⚠' : p.fileId ? '📄' : '…'}</span>}
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={p.error}>{p.error ? `${p.name}: ${p.error}` : p.name}</span>
                  <button onClick={() => setPending((x) => x.filter((y) => y.key !== p.key))} style={smallBtn} title="Remove">✕</button>
                </span>
              ))}
            </div>
          )}
          <div style={{ display: 'flex', gap: 8, alignItems: 'flex-end', background: '#111827', border: `1px solid ${dragOver ? '#6366f1' : '#1f2937'}`, borderRadius: 14, padding: 8 }}>
            <input ref={fileInputRef} type="file" multiple hidden onChange={(e) => { if (e.target.files?.length) attach(e.target.files); e.target.value = ''; }} />
            <button onClick={() => fileInputRef.current?.click()} title="Attach files or images" aria-label="Attach files" style={{ ...iconBtn, border: 'none', fontSize: 18, padding: '6px 8px' }}>📎</button>
            <textarea
              ref={inputRef}
              value={input}
              rows={1}
              onChange={(e) => setInput(e.target.value)}
              onPaste={(e) => {
                const imgs = Array.from(e.clipboardData.files).filter((f) => f.type.startsWith('image/'));
                if (imgs.length) { e.preventDefault(); attach(imgs); }
              }}
              placeholder={t('chat.placeholder')}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && !mobile) {
                  e.preventDefault();
                  if (slashHits.length) { setInput(slashHits[0].text); return; }
                  send();
                }
              }}
              style={{ flex: 1, resize: 'none', background: 'transparent', border: 'none', outline: 'none', color: '#e5e7eb', fontSize: 15, lineHeight: 1.5, padding: '6px 8px', maxHeight: 220, fontFamily: 'inherit' }}
            />
            {streaming ? (
              <Button variant="danger" onClick={stop}>{t('chat.stop')}</Button>
            ) : (
              <Button onClick={send} disabled={(!input.trim() && !pending.some((p) => p.fileId)) || pending.some((p) => !p.fileId && !p.error)}>{t('chat.send')}</Button>
            )}
          </div>
          {!mobile && <div style={{ fontSize: 11, color: '#475569', textAlign: 'center', padding: '6px 0 2px' }}>Enter to send · Shift+Enter for a new line · / for saved prompts · paste or drop files to attach</div>}
        </div>
        {preview && <FilePreview file={{ id: preview.fileId, name: preview.name, mime: preview.mime, size: preview.size }} onClose={() => setPreview(null)} onDownload={async () => { const { url } = await api<{ url: string }>(`/files/${preview.fileId}/download`); window.open(url, '_blank', 'noopener'); }} />}
      </div>
    </div>
  );
}

function when(iso: string): string {
  const d = new Date(iso);
  const diff = (Date.now() - d.getTime()) / 1000;
  if (diff < 60) return 'just now';
  if (diff < 3600) return `${Math.floor(diff / 60)} min ago`;
  if (new Date().toDateString() === d.toDateString()) return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return d.toLocaleDateString();
}

const smallBtn: React.CSSProperties = { background: 'none', border: 'none', color: '#6b7280', cursor: 'pointer', padding: '2px 4px', fontSize: 12 };

function MessageRow(props: {
  m: Msg;
  label?: string;
  /** follows another assistant step of the same answer: no avatar/name */
  continued?: boolean;
  onOpenAttachment?: (a: Att) => void;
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
      <div className="msg" style={{ marginBottom: 18, display: 'flex', flexDirection: 'column', alignItems: 'flex-end' }}>
        {editing ? (
          <div style={{ width: '80%' }}>
            <Textarea value={draft} onChange={(e) => setDraft(e.target.value)} />
            <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end', marginTop: 6 }}>
              <Button variant="ghost" onClick={() => setEditing(false)}>{t('common.cancel')}</Button>
              <Button onClick={() => { setEditing(false); if (draft.trim()) props.onEdit?.(draft.trim()); }}>{t('common.save')}</Button>
            </div>
          </div>
        ) : (
          <>
          {!!m.attachments?.length && (
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', justifyContent: 'flex-end', alignItems: 'center', marginBottom: 6, maxWidth: '85%' }}>
              {m.attachments.map((a) =>
                a.mime.startsWith('image/') ? (
                  <img key={a.fileId} src={apiUrl(`/files/${a.fileId}/content`)} alt={a.name} onClick={() => props.onOpenAttachment?.(a)} style={{ width: 120, height: 90, objectFit: 'cover', borderRadius: 10, cursor: 'pointer', border: '1px solid #334155' }} />
                ) : (
                  <span key={a.fileId} onClick={() => props.onOpenAttachment?.(a)} style={{ cursor: 'pointer', fontSize: 12, background: '#1f2937', border: '1px solid #334155', borderRadius: 8, padding: '6px 10px', color: '#cbd5e1' }}>📄 {a.name}</span>
                ),
              )}
            </div>
          )}
          {m.content && m.content !== '(see attachments)' && <div style={{ background: '#312e81', color: '#eef2ff', borderRadius: '16px 16px 4px 16px', padding: '10px 14px', maxWidth: '85%', fontSize: 15, lineHeight: 1.55, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{m.content}</div>}
          </>
        )}
        <div className="msg-actions" style={{ display: 'flex', gap: 10, marginTop: 4 }}>
          {switcher}
          {props.onEdit && !editing && <button style={linkBtn} onClick={() => { setDraft(m.content); setEditing(true); }}>{t('chat.edit')}</button>}
        </div>
      </div>
    );
  }
  return (
    <div className="msg" style={{ marginBottom: 22, marginTop: props.continued ? -14 : 0, display: 'flex', gap: 10 }}>
      <div style={{ visibility: props.continued ? 'hidden' : 'visible', width: 28, height: 28, borderRadius: 8, background: '#1e1b4b', color: '#a5b4fc', fontSize: 12, fontWeight: 700, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0, marginTop: 2 }}>
        {(props.label ?? 'AI').slice(0, 2).toUpperCase()}
      </div>
      <div style={{ flex: 1, minWidth: 0 }}>
      {!props.continued && <div style={{ fontSize: 12, color: '#64748b', marginBottom: 2 }}>{props.label ?? 'Assistant'}</div>}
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
        <div className="markdown-body" style={{ color: '#e5e7eb', fontSize: 15 }}>
          <MdInner>{m.content}</MdInner>
        </div>
      )}
      <div className="msg-actions" style={{ display: 'flex', gap: 10, marginTop: 4 }}>
        {switcher}
        {props.onRegenerate && <button style={linkBtn} onClick={props.onRegenerate}>{t('chat.regenerate')}</button>}
        {m.content && <button style={linkBtn} onClick={() => navigator.clipboard?.writeText(m.content)}>Copy</button>}
        {m.usage && (
          <span style={{ fontSize: 12, color: '#475569' }} title={`${m.usage.promptTokens} input + ${m.usage.completionTokens} output tokens`}>
            {(m.usage.promptTokens + m.usage.completionTokens).toLocaleString()} tokens{m.usage.costUsd ? ` · $${m.usage.costUsd < 0.01 ? m.usage.costUsd.toFixed(4) : m.usage.costUsd.toFixed(2)}` : ''}
          </span>
        )}
      </div>
      </div>
    </div>
  );
}

const linkBtn: React.CSSProperties = { background: 'transparent', border: 'none', color: '#6b7280', cursor: 'pointer', padding: 0, fontSize: 12 };
