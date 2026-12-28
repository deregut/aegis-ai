import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api/client';
import { t } from '../i18n';
import { Button, Card, Empty, Input, PageHeader, Select, Stat } from '../components/ui';
import { ApprovalItem, type Approval } from '../components/Approvals';

interface Agent { id: string; name: string; instructions: string; model?: string | null; permissionMode: string; enabled: boolean; projectId?: string | null }
interface Task { id: string; agentId?: string | null; status: string; payload: { description?: string }; result?: any; error?: string | null; createdAt: string }
interface GroupChat { id: string; name: string; mode: string; agentIds: string[] }
interface GroupMsg { id: string; authorKind: string; agentId?: string | null; content: string }

export default function ConsolePage() {
  const [agents, setAgents] = useState<Agent[]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [taskTotal, setTaskTotal] = useState(0);
  const [approvals, setApprovals] = useState<Approval[]>([]);
  const [chats, setChats] = useState<GroupChat[]>([]);
  const [err, setErr] = useState('');
  const [taskForm, setTaskForm] = useState({ agentId: '', description: '' });
  const [chatForm, setChatForm] = useState({ name: '', mode: 'round_robin', agentIds: [] as string[] });
  const [openChat, setOpenChat] = useState<GroupChat | null>(null);
  const [chatMsgs, setChatMsgs] = useState<GroupMsg[]>([]);
  const [chatInput, setChatInput] = useState('');
  const [busy, setBusy] = useState(false);

  const load = () => {
    api<{ items: Agent[] }>('/agents').then((r) => setAgents(r.items)).catch((e) => setErr(e.message));
    api<{ items: Task[]; total: number }>('/tasks?limit=30').then((r) => { setTasks(r.items); setTaskTotal(r.total); }).catch(() => {});
    api<{ items: Approval[] }>('/approvals').then((r) => setApprovals(r.items)).catch(() => {});
    api<GroupChat[]>('/group-chats').then(setChats).catch(() => {});
  };
  useEffect(() => {
    load();
    const iv = setInterval(() => api<{ items: Approval[] }>('/approvals').then((r) => setApprovals(r.items)).catch(() => {}), 5000);
    return () => clearInterval(iv);
  }, []);

  const guard = async (f: () => Promise<unknown>) => {
    setErr('');
    setBusy(true);
    try { await f(); } catch (e: any) { setErr(e.message); } finally { setBusy(false); load(); }
  };
  const dispatch = () => guard(async () => {
    await api('/tasks', { method: 'POST', body: JSON.stringify(taskForm) });
    setTaskForm({ ...taskForm, description: '' });
  });
  const createChat = () => guard(async () => {
    await api('/group-chats', { method: 'POST', body: JSON.stringify(chatForm) });
    setChatForm({ name: '', mode: 'round_robin', agentIds: [] });
  });
  const openGroup = async (c: GroupChat) => {
    setOpenChat(c);
    setChatMsgs(await api<GroupMsg[]>(`/group-chats/${c.id}/messages`));
  };
  const postGroup = () => openChat && guard(async () => {
    await api(`/group-chats/${openChat.id}/messages`, { method: 'POST', body: JSON.stringify({ content: chatInput }) });
    setChatInput('');
    setChatMsgs(await api<GroupMsg[]>(`/group-chats/${openChat.id}/messages`));
  });
  const stepGroup = () => openChat && guard(async () => {
    const r = await api<{ agentId: string | null; error?: string }>(`/group-chats/${openChat.id}/step`, { method: 'POST', body: '{}' });
    if (!r.agentId) setErr('Nobody is due to speak (mention mode needs an @mention, or the moderator ended the discussion).');
    if (r.error) setErr(r.error);
    setChatMsgs(await api<GroupMsg[]>(`/group-chats/${openChat.id}/messages`));
  });
  const name = (id?: string | null) => agents.find((a) => a.id === id)?.name ?? 'agent';

  return (
    <div>
      <PageHeader title={t('nav.console')}>
        Hand work to agents in the background (tasks), or let several agents discuss a topic together (group chats). Risky actions they want to take wait here for your approval.
      </PageHeader>
      <div style={{ display: 'flex', gap: 12, marginBottom: 20 }}>
        <Stat label={t('console.agents')} value={String(agents.length)} />
        <Stat label={t('console.tasks')} value={String(taskTotal)} />
        <Stat label={t('console.approvals')} value={String(approvals.length)} />
      </div>
      {err && <div style={{ color: 'var(--danger)', marginBottom: 8 }}>{err}</div>}

      <Card title={t('console.approvals')}>
        {approvals.length ? approvals.map((a) => <ApprovalItem key={a.id} a={a} onDone={load} />) : <div style={{ color: 'var(--faint)', fontSize: 14 }}>No pending approvals.</div>}
      </Card>

      {!agents.length && (
        <Empty>
          Tasks and group chats are run by agents, and you have none yet. <Link to="/agents" style={{ color: 'var(--accent-text)' }}>Create an agent</Link> first.
        </Empty>
      )}
      <Card title={t('console.tasks')} actions={<Button variant="ghost" onClick={() => guard(() => api('/tasks/run', { method: 'POST', body: '{}' }))}>Run queued now</Button>}>
        <div style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
          <Select value={taskForm.agentId} onChange={(e) => setTaskForm({ ...taskForm, agentId: e.target.value })} style={{ width: 200 }}>
            <option value="">— agent —</option>
            {agents.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
          </Select>
          <Input placeholder="task description" value={taskForm.description} onChange={(e) => setTaskForm({ ...taskForm, description: e.target.value })} />
          <Button onClick={dispatch} disabled={busy || !taskForm.agentId || !taskForm.description.trim()}>{t('console.dispatch')}</Button>
        </div>
        {!tasks.length && <div style={{ color: 'var(--faint)', fontSize: 13 }}>No tasks yet. Pick an agent, describe the job and press Dispatch — it runs in the background and the result shows here.</div>}
        {tasks.map((tk) => (
          <div key={tk.id} style={{ fontSize: 13, color: 'var(--text-2)', borderTop: '1px solid var(--border)', padding: '6px 0' }}>
            <div style={{ display: 'flex', gap: 8 }}>
              <span style={{ width: 80, color: tk.status === 'failed' ? 'var(--danger)' : tk.status === 'done' ? 'var(--ok)' : 'var(--warn)' }}>{tk.status}</span>
              <span style={{ width: 120 }}>{name(tk.agentId)}</span>
              <span style={{ flex: 1 }}>{tk.payload?.description}</span>
              {(tk.status === 'pending' || tk.status === 'running') && <Button variant="ghost" onClick={() => guard(() => api(`/tasks/${tk.id}/cancel`, { method: 'POST', body: '{}' }))}>Cancel</Button>}
            </div>
            {(tk.result?.content || tk.error) && <div style={{ color: tk.error ? 'var(--danger)' : 'var(--muted)', whiteSpace: 'pre-wrap', marginTop: 4 }}>{tk.error ?? String(tk.result.content).slice(0, 600)}</div>}
          </div>
        ))}
      </Card>

      <Card title={t('console.groupChats')}>
        <div style={{ display: 'flex', gap: 8, marginBottom: 8, flexWrap: 'wrap' }}>
          <Input placeholder="name" value={chatForm.name} onChange={(e) => setChatForm({ ...chatForm, name: e.target.value })} style={{ width: 200 }} />
          <Select value={chatForm.mode} onChange={(e) => setChatForm({ ...chatForm, mode: e.target.value })} style={{ width: 160 }}>
            <option value="round_robin">round robin</option>
            <option value="moderator">moderator (LLM picks)</option>
            <option value="mention">@mention only</option>
          </Select>
          {agents.map((a) => (
            <label key={a.id} style={{ fontSize: 13, color: 'var(--text-2)', display: 'flex', alignItems: 'center', gap: 4 }}>
              <input type="checkbox" checked={chatForm.agentIds.includes(a.id)} onChange={(e) => setChatForm({ ...chatForm, agentIds: e.target.checked ? [...chatForm.agentIds, a.id] : chatForm.agentIds.filter((x) => x !== a.id) })} />
              {a.name}
            </label>
          ))}
          <Button onClick={createChat} disabled={busy || !chatForm.name || !chatForm.agentIds.length}>{t('console.newGroupChat')}</Button>
        </div>
        {!chats.length && <div style={{ color: 'var(--faint)', fontSize: 13 }}>No group chats yet. Name one, tick two or more agents and create it; then post a message and press Next speaker.</div>}
        {chats.map((c) => (
          <div key={c.id} style={{ borderTop: '1px solid var(--border)', padding: '6px 0' }}>
            <Button variant="ghost" onClick={() => (openChat?.id === c.id ? setOpenChat(null) : openGroup(c))}>{c.name} · {c.mode} · {c.agentIds.map(name).join(', ')}</Button>
            {openChat?.id === c.id && (
              <div style={{ marginTop: 8 }}>
                {chatMsgs.map((m) => (
                  <div key={m.id} style={{ fontSize: 13, color: 'var(--text-2b)', marginBottom: 6, whiteSpace: 'pre-wrap' }}>
                    <strong style={{ color: m.authorKind === 'agent' ? 'var(--accent-text)' : 'var(--warn)' }}>{m.authorKind === 'agent' ? name(m.agentId) : 'you'}:</strong> {m.content}
                  </div>
                ))}
                <div style={{ display: 'flex', gap: 8 }}>
                  <Input placeholder="message (use @name to address an agent)" value={chatInput} onChange={(e) => setChatInput(e.target.value)} />
                  <Button onClick={postGroup} disabled={busy || !chatInput.trim()}>{t('chat.send')}</Button>
                  <Button variant="ghost" onClick={stepGroup} disabled={busy}>{busy ? t('common.loading') : 'Next speaker'}</Button>
                </div>
              </div>
            )}
          </div>
        ))}
      </Card>
    </div>
  );
}
