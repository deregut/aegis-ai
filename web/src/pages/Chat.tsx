import { useEffect, useRef, useState, useCallback } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { api } from '../api/client';
import { t } from '../i18n';
import { Button, Input } from '../components/ui';
import MdInner from '../components/MdInner';
import { ToolCard, type ToolCallState } from '../components/ToolCard';

interface Conv { id: string; title: string; projectId?: string | null; }
interface Msg { id: string; parentId?: string | null; role: string; content: string; reasoning?: string | null; toolCalls?: any[] | null; toolCallId?: string | null; }

type EV =
  | { type: 'user_message'; id: string; content: string }
  | { type: 'assistant_message'; id: string; content: string }
  | { type: 'delta'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'tool_call'; id: string; name: string; arguments: string }
  | { type: 'tool_start'; toolCallId: string; name: string }
  | { type: 'tool_result'; toolCallId: string; name: string; content: string; ok: boolean }
  | { type: 'content'; text: string }
  | { type: 'error'; message: string };

export default function ChatPage() {
  const { conversationId: routeId } = useParams();
  const nav = useNavigate();
  const [convos, setConvos] = useState<Conv[]>([]);
  const [messages, setMessages] = useState<Msg[]>([]);
  const [input, setInput] = useState('');
  const [streaming, setStreaming] = useState(false);
  const [error, setError] = useState('');
  const toolRef = useRef<Map<string, ToolCallState>>(new Map());
  const [, force] = useState(0);
  const abortRef = useRef<AbortController | null>(null);

  const loadConv = useCallback(async (id: string) => {
    const rows = await api<Msg[]>(`/conversations/${id}/messages`);
    setMessages(rows);
  }, []);

  useEffect(() => {
    api<Conv[]>('/conversations').then(setConvos).catch(() => {});
  }, []);

  useEffect(() => {
    if (routeId) loadConv(routeId);
    else setMessages([]);
  }, [routeId]);

  const newConv = async () => {
    const c = await api<Conv>('/conversations', { method: 'POST', body: JSON.stringify({}) });
    setConvos((p) => [c, ...p]);
    nav(`/chat/${c.id}`);
  };

  const send = async () => {
    const text = input.trim();
    if (!text || streaming) return;
    if (!routeId) {
      const c = await api<Conv>('/conversations', { method: 'POST', body: JSON.stringify({}) });
      setConvos((p) => [c, ...p]);
      nav(`/chat/${c.id}`, { replace: true });
      await new Promise((r) => setTimeout(r, 100));
      if (routeId) return;
    }
    const convId = routeId!;
    const lastMsg = messages[messages.length - 1];
    const parentId = lastMsg ? lastMsg.id : null;
    const userMsg: Msg = { id: 'tmp-' + Date.now(), parentId, role: 'user', content: text };
    setMessages((p) => [...p, userMsg]);
    setInput('');
    setStreaming(true);
    setError('');
    toolRef.current.clear();
    const abort = new AbortController();
    abortRef.current = abort;

    const res = await fetch(`/api/chat/${convId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ content: text, parentId }),
      signal: abort.signal,
    });
    if (!res.ok || !res.body) { setError('request failed'); setStreaming(false); return; }

    let asstId = 'tmp-assist';
    let asstContent = '';
    let asstReasoning = '';
    const toolOrder: string[] = [];

    const flushAssistant = () => {
      setMessages((p) => {
        const idx = p.findIndex((m) => m.id === asstId);
        if (idx < 0) return [...p, { id: asstId, parentId: userMsg.id, role: 'assistant', content: asstContent, reasoning: asstReasoning || null, toolCalls: [...toolRef.current.values()].map((tc) => ({ id: tc.id, name: tc.name, arguments: tc.arguments })) }];
        const copy = [...p];
        copy[idx] = { ...copy[idx], content: asstContent, reasoning: asstReasoning || null, toolCalls: [...toolRef.current.values()].map((tc) => ({ id: tc.id, name: tc.name, arguments: tc.arguments })) };
        return copy;
      });
    };

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line.startsWith('data:')) continue;
          const raw = line.slice(5).trim();
          if (!raw) continue;
          let ev: EV;
          try { ev = JSON.parse(raw); } catch { continue; }
          if (ev.type === 'delta') {
            asstContent += ev.text;
            flushAssistant();
          } else if (ev.type === 'reasoning') {
            asstReasoning += ev.text;
            flushAssistant();
          } else if (ev.type === 'tool_call') {
            const cur = toolRef.current.get(ev.id);
            if (cur) cur.arguments += ev.arguments;
            else { toolRef.current.set(ev.id, { id: ev.id, name: ev.name, arguments: ev.arguments, status: 'pending' }); toolOrder.push(ev.id); }
            force((n) => n + 1);
          } else if (ev.type === 'tool_start') {
            const c = toolRef.current.get(ev.toolCallId);
            if (c) { c.status = 'running'; force((n) => n + 1); }
          } else if (ev.type === 'tool_result') {
            const c = toolRef.current.get(ev.toolCallId);
            if (c) { c.status = ev.ok ? 'done' : 'error'; c.result = ev.content; force((n) => n + 1); }
          } else if (ev.type === 'assistant_message') {
            asstId = ev.id;
          } else if (ev.type === 'error') {
            setError(ev.message);
          }
        }
      }
    } catch (e: any) {
      if (e.name !== 'AbortError') setError('stream error');
    } finally {
      flushAssistant();
      setStreaming(false);
      api<Conv[]>('/conversations').then(setConvos).catch(() => {});
    }
  };

  const stop = () => abortRef.current?.abort();

  return (
    <div style={{ display: 'flex', height: '100%', gap: 16 }}>
      <aside style={{ width: 260, borderRight: '1px solid #1f2937', paddingRight: 16, overflowY: 'auto' }}>
        <Button variant="ghost" onClick={newConv} style={{ width: '100%', marginBottom: 10 }}>{t('chat.newConversation')}</Button>
        {convos.map((c) => (
          <div key={c.id} onClick={() => nav(`/chat/${c.id}`)} style={{ padding: '8px 10px', borderRadius: 8, cursor: 'pointer', background: c.id === routeId ? '#1f2937' : 'transparent', marginBottom: 4, fontSize: 13, color: '#d1d5db' }}>
            {c.title}
          </div>
        ))}
      </aside>
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column' }}>
        <div style={{ flex: 1, overflowY: 'auto', padding: '8px 4px' }}>
          {!routeId && <div style={{ color: '#6b7280', textAlign: 'center', marginTop: 60 }}>{t('chat.noConversation')}</div>}
          {messages.map((m, i) => (
            <MessageRow key={m.id} m={m} index={i} />
          ))}
        </div>
        {error && <div style={{ color: '#f87171', fontSize: 13, marginBottom: 8 }}>{error}</div>}
        <div style={{ display: 'flex', gap: 8, borderTop: '1px solid #1f2937', paddingTop: 12 }}>
          <Input value={input} onChange={(e) => setInput(e.target.value)} placeholder={t('chat.placeholder')} onKeyDown={(e) => e.key === 'Enter' && !e.shiftKey && send()} disabled={streaming} />
          {streaming ? (
            <Button variant="danger" onClick={stop}>{t('chat.stop')}</Button>
          ) : (
            <Button onClick={send}>{t('chat.send')}</Button>
          )}
        </div>
      </div>
    </div>
  );
}

function MessageRow({ m }: { m: Msg; index: number }) {
  const [showReasoning, setShowReasoning] = useState(false);
  if (m.role === 'tool') return null;
  if (m.role === 'user') {
    return (
      <div style={{ marginBottom: 12, display: 'flex', justifyContent: 'flex-end' }}>
        <div style={{ background: '#3730a3', color: '#fff', borderRadius: '12px 12px 2px 12px', padding: '8px 14px', maxWidth: '80%', fontSize: 14, whiteSpace: 'pre-wrap' }}>{m.content}</div>
      </div>
    );
  }
  return (
    <div style={{ marginBottom: 14 }}>
      {m.reasoning ? (
        <button onClick={() => setShowReasoning(!showReasoning)} style={{ background: 'transparent', border: 'none', color: '#6b7280', fontSize: 12, cursor: 'pointer', padding: 0 }}>
          {t('chat.reasoning')} ▾
        </button>
      ) : null}
      {showReasoning && m.reasoning && (
        <div style={{ background: '#0c1422', borderLeft: '2px solid #475569', padding: '8px 12px', color: '#94a3b8', fontSize: 13, margin: '6px 0' }}>{m.reasoning}</div>
      )}
      {m.toolCalls?.map((tc: any) => {
        const state: ToolCallState = tc.status ? tc : { id: tc.id, name: tc.name, arguments: tc.arguments, status: 'done' };
        return <ToolCard key={tc.id} call={state} />;
      })}
      <div className="markdown-body" style={{ color: '#e5e7eb' }}>
        <MdInner>{m.content}</MdInner>
      </div>
    </div>
  );
}
