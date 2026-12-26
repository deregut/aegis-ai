import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../api/client';
import { Button, Card, Empty, Input, PageHeader, Select, Textarea } from '../components/ui';
import { ModelSelect } from '../components/ModelSelect';

interface Agent { id: string; name: string; instructions: string; model?: string | null; permissionMode: string; enabled: boolean; projectId?: string | null }
interface Project { id: string; name: string }
const blank = { name: '', instructions: '', model: '', permissionMode: 'smart', projectId: '' };
const MODES: Record<string, string> = {
  readonly: 'Read-only — can look things up, never changes anything',
  smart: 'Smart — asks you before risky actions',
  root: 'Full access — runs everything without asking',
};

export default function AgentsPage() {
  const nav = useNavigate();
  const [list, setList] = useState<Agent[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [editing, setEditing] = useState<string | null>(null); // agent id, 'new', or null
  const [form, setForm] = useState(blank);
  const [err, setErr] = useState('');

  const load = () => api<{ items: Agent[] }>('/agents').then((r) => setList(r.items)).catch((e) => setErr(e.message));
  useEffect(() => {
    load();
    api<Project[]>('/projects').then(setProjects).catch(() => {});
  }, []);

  const startEdit = (a?: Agent) => {
    setErr('');
    setEditing(a ? a.id : 'new');
    setForm(a ? { name: a.name, instructions: a.instructions, model: a.model ?? '', permissionMode: a.permissionMode, projectId: a.projectId ?? '' } : blank);
  };
  const save = async () => {
    setErr('');
    const body = { name: form.name.trim(), instructions: form.instructions, model: form.model || null, permissionMode: form.permissionMode, projectId: form.projectId || null };
    try {
      if (editing === 'new') await api('/agents', { method: 'POST', body: JSON.stringify(body) });
      else await api(`/agents/${editing}`, { method: 'PATCH', body: JSON.stringify(body) });
      setEditing(null);
      load();
    } catch (e: any) {
      setErr(e.message);
    }
  };

  const formCard = (
    <Card title={editing === 'new' ? 'New agent' : 'Edit agent'}>
      <div style={{ display: 'grid', gap: 10, maxWidth: 760 }}>
        <label style={lbl}>Name<Input placeholder="e.g. Researcher, Code reviewer" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></label>
        <label style={lbl}>
          Instructions
          <Textarea placeholder="Who this agent is and how it should work. Added to every conversation it handles." value={form.instructions} onChange={(e) => setForm({ ...form, instructions: e.target.value })} style={{ minHeight: 140 }} />
        </label>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
          <label style={lbl}>Model<ModelSelect value={form.model} onChange={(v) => setForm({ ...form, model: v })} defaultLabel="default model" /></label>
          <label style={lbl}>
            Project (optional)
            <Select value={form.projectId} onChange={(e) => setForm({ ...form, projectId: e.target.value })}>
              <option value="">none</option>
              {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </Select>
          </label>
        </div>
        <label style={lbl}>
          Permissions
          <Select value={form.permissionMode} onChange={(e) => setForm({ ...form, permissionMode: e.target.value })}>
            {Object.entries(MODES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </Select>
        </label>
        {err && <div style={{ color: '#f87171', fontSize: 13 }}>{err}</div>}
        <div style={{ display: 'flex', gap: 8 }}>
          <Button onClick={save} disabled={!form.name.trim()}>Save</Button>
          <Button variant="ghost" onClick={() => setEditing(null)}>Cancel</Button>
        </div>
      </div>
    </Card>
  );

  return (
    <div>
      <PageHeader title="Agents" actions={!editing && <Button onClick={() => startEdit()}>New agent</Button>}>
        An agent is a reusable assistant with its own instructions, model and permissions. Pick one in Chat, give it background tasks, put several in a group chat, or run it on a schedule.
      </PageHeader>
      {editing && formCard}
      {!list.length && !editing && <Empty>No agents yet. Without one, chats use the default assistant. Create an agent for a role you use often.</Empty>}
      {list.map((a) => (
        <Card
          key={a.id}
          title={a.name}
          actions={
            <>
              <Button variant="ghost" onClick={() => nav(`/chat?agent=${a.id}`)} disabled={!a.enabled}>Chat</Button>
              <Button variant="ghost" onClick={() => startEdit(a)} disabled={!!editing}>Edit</Button>
              <Button variant="ghost" onClick={async () => { await api(`/agents/${a.id}`, { method: 'PATCH', body: JSON.stringify({ enabled: !a.enabled }) }); load(); }}>{a.enabled ? 'Disable' : 'Enable'}</Button>
              <Button variant="danger" onClick={async () => { if (confirm(`Delete agent "${a.name}"?`)) { await api(`/agents/${a.id}`, { method: 'DELETE' }); load(); } }}>Delete</Button>
            </>
          }
        >
          <div style={{ fontSize: 13, color: '#9ca3af', whiteSpace: 'pre-wrap', maxHeight: 80, overflow: 'hidden' }}>{a.instructions || 'No instructions.'}</div>
          <div style={{ fontSize: 12, color: '#6b7280', marginTop: 6 }}>
            {a.enabled ? '' : 'disabled · '}
            {MODES[a.permissionMode]?.split(' —')[0] ?? a.permissionMode} · {a.model || 'default model'}
            {a.projectId ? ` · ${projects.find((p) => p.id === a.projectId)?.name ?? 'project'}` : ''}
          </div>
        </Card>
      ))}
    </div>
  );
}

const lbl: React.CSSProperties = { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 13, color: '#9ca3af' };
