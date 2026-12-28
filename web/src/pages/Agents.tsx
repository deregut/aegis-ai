import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../api/client';
import { Button, Card, Empty, Input, PageHeader, Select, Textarea } from '../components/ui';
import { ModelSelect } from '../components/ModelSelect';
import { useTools } from './Tools';

interface Agent { id: string; name: string; instructions: string; model?: string | null; permissionMode: string; enabled: boolean; projectId?: string | null; temperature?: number | null; topP?: number | null; maxTokens?: number | null; preset?: string | null; tools?: string[] }
interface Project { id: string; name: string }
const blank = { name: '', instructions: '', model: '', permissionMode: 'smart', projectId: '', temperature: '', topP: '', maxTokens: '', tools: [] as string[] };
const num = (v: string) => (v.trim() === '' ? null : Number(v));
const MODES: Record<string, string> = {
  readonly: 'Read-only — can look things up, never changes anything',
  smart: 'Smart — does everyday work itself, asks before risky actions',
  root: 'Full access — runs everything without asking',
};

export default function AgentsPage() {
  const nav = useNavigate();
  const { tools } = useTools();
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
    setForm(
      a
        ? { name: a.name, instructions: a.instructions, model: a.model ?? '', permissionMode: a.permissionMode, projectId: a.projectId ?? '', temperature: a.temperature?.toString() ?? '', topP: a.topP?.toString() ?? '', maxTokens: a.maxTokens?.toString() ?? '', tools: a.tools ?? [] }
        : blank,
    );
  };
  const save = async () => {
    setErr('');
    const temperature = num(form.temperature), topP = num(form.topP), maxTokens = num(form.maxTokens);
    if (temperature !== null && !(temperature >= 0 && temperature <= 2)) return setErr('Temperature must be between 0 and 2.');
    if (topP !== null && !(topP > 0 && topP <= 1)) return setErr('Top P must be above 0 and at most 1.');
    if (maxTokens !== null && !(Number.isInteger(maxTokens) && maxTokens >= 1)) return setErr('Max output tokens must be a whole number.');
    const body = { name: form.name.trim(), instructions: form.instructions, model: form.model || null, permissionMode: form.permissionMode, projectId: form.projectId || null, temperature, topP, maxTokens, tools: form.tools };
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
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 10 }}>
          <label style={lbl}>
            Temperature <span style={{ color: 'var(--faint)' }}>0–2 · empty = model default</span>
            <Input inputMode="decimal" placeholder="e.g. 0.2 code, 0.9 writing" value={form.temperature} onChange={(e) => setForm({ ...form, temperature: e.target.value })} />
          </label>
          <label style={lbl}>
            Top P <span style={{ color: 'var(--faint)' }}>0–1 · optional</span>
            <Input inputMode="decimal" placeholder="model default" value={form.topP} onChange={(e) => setForm({ ...form, topP: e.target.value })} />
          </label>
          <label style={lbl}>
            Max output tokens
            <Input inputMode="numeric" placeholder="model default" value={form.maxTokens} onChange={(e) => setForm({ ...form, maxTokens: e.target.value.replace(/\D/g, '') })} />
          </label>
        </div>
        <div style={{ fontSize: 12, color: 'var(--faint)', marginTop: -4 }}>
          Lower temperature = precise and repeatable (code, data, translation); higher = more varied wording (creative writing). Sent with every request this agent makes. OpenAI's own reasoning models (o-series, GPT-5) ignore sampling settings; on the Messages API temperature is capped at 1 and Top P is only used when temperature is empty.
        </div>
        <div style={lbl}>
          <span>
            Tools{' '}
            <span style={{ color: 'var(--faint)' }}>
              {form.tools.length ? `${form.tools.length} selected — the agent can only use these` : 'all tools (tick some to limit the agent to them)'}
            </span>
          </span>
          <div style={{ border: '1px solid var(--border)', borderRadius: 8, padding: 10, maxHeight: 220, overflowY: 'auto', display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(210px, 1fr))', gap: 4 }}>
            {tools.map((t) => (
              <label key={t.name} title={t.description} style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 13, color: t.policy === 'off' ? 'var(--faint)' : 'var(--text-2)', fontFamily: 'ui-monospace, monospace' }}>
                <input type="checkbox" checked={form.tools.includes(t.name)} onChange={() => setForm({ ...form, tools: form.tools.includes(t.name) ? form.tools.filter((x) => x !== t.name) : [...form.tools, t.name] })} />
                {t.name}
                {t.policy === 'off' ? ' (off)' : ''}
              </label>
            ))}
          </div>
        </div>
        <label style={lbl}>
          Permissions
          <Select value={form.permissionMode} onChange={(e) => setForm({ ...form, permissionMode: e.target.value })}>
            {Object.entries(MODES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </Select>
        </label>
        {err && <div style={{ color: 'var(--danger)', fontSize: 13 }}>{err}</div>}
        <div style={{ display: 'flex', gap: 8 }}>
          <Button onClick={save} disabled={!form.name.trim()}>Save</Button>
          <Button variant="ghost" onClick={() => setEditing(null)}>Cancel</Button>
        </div>
      </div>
    </Card>
  );

  return (
    <div>
      <PageHeader
        title="Agents"
        actions={
          !editing && (
            <>
              <Button variant="ghost" onClick={async () => { const r = await api<{ added: number }>('/agents/restore-builtins', { method: 'POST', body: '{}' }); setErr(r.added ? '' : 'All built-in agents are already here.'); load(); }}>Restore built-ins</Button>
              <Button onClick={() => startEdit()}>New agent</Button>
            </>
          )
        }
      >
        An agent is a reusable assistant with its own instructions, model and permissions. Pick one in Chat, give it background tasks, put several in a group chat, or run it on a schedule.
      </PageHeader>
      {editing && formCard}
      {err && !editing && <div style={{ color: 'var(--muted)', fontSize: 13, marginBottom: 8 }}>{err}</div>}
      {!list.length && !editing && <Empty>No agents yet. Without one, chats use the default assistant. Create an agent for a role you use often.</Empty>}
      {list.map((a) => (
        <Card
          key={a.id}
          title={a.preset ? `${a.name} · built-in` : a.name}
          actions={
            <>
              <Button variant="ghost" onClick={() => nav(`/chat?agent=${a.id}`)} disabled={!a.enabled}>Chat</Button>
              <Button variant="ghost" onClick={() => startEdit(a)} disabled={!!editing}>Edit</Button>
              <Button variant="ghost" onClick={async () => { await api(`/agents/${a.id}`, { method: 'PATCH', body: JSON.stringify({ enabled: !a.enabled }) }); load(); }}>{a.enabled ? 'Disable' : 'Enable'}</Button>
              <Button variant="danger" onClick={async () => { if (confirm(`Delete agent "${a.name}"?`)) { await api(`/agents/${a.id}`, { method: 'DELETE' }); load(); } }}>Delete</Button>
            </>
          }
        >
          <div style={{ fontSize: 13, color: 'var(--muted)', whiteSpace: 'pre-wrap', maxHeight: 80, overflow: 'hidden' }}>{a.instructions || 'No instructions.'}</div>
          <div style={{ fontSize: 12, color: 'var(--faint)', marginTop: 6 }}>
            {a.enabled ? '' : 'disabled · '}
            {MODES[a.permissionMode]?.split(' —')[0] ?? a.permissionMode} · {a.model || 'default model'} · temperature {a.temperature ?? 'default'}
            {a.topP != null ? ` · top P ${a.topP}` : ''}
            {a.maxTokens != null ? ` · max ${a.maxTokens} tokens` : ''}
            {` · ${a.tools?.length ? `tools: ${a.tools.join(', ')}` : `all ${tools.length || ''} tools`.replace('  ', ' ')}`}
            {a.projectId ? ` · ${projects.find((p) => p.id === a.projectId)?.name ?? 'project'}` : ''}
          </div>
        </Card>
      ))}
    </div>
  );
}

const lbl: React.CSSProperties = { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 13, color: 'var(--muted)' };
