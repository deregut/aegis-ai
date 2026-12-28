import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../api/client';
import { Button, Card, Empty, Input, PageHeader, Select, Textarea } from '../components/ui';
import { ModelSelect } from '../components/ModelSelect';

interface Project {
  id: string;
  name: string;
  instructions?: string | null;
  defaultModel?: string | null;
  permissionMode: string;
  conversationCount?: number;
  fileCount?: number;
  kbCount?: number;
}
const blank = { name: '', instructions: '', defaultModel: '', permissionMode: 'smart' };
const MODES: Record<string, string> = {
  readonly: 'Read-only — tools can look things up, never change anything',
  smart: 'Smart — risky actions wait for your approval',
  root: 'Full access — every tool runs without asking',
};

export default function ProjectsPage() {
  const nav = useNavigate();
  const [items, setItems] = useState<Project[]>([]);
  const [editing, setEditing] = useState<string | null>(null);
  const [form, setForm] = useState(blank);
  const [err, setErr] = useState('');

  const load = () => api<Project[]>('/projects').then(setItems).catch((e) => setErr(e.message));
  useEffect(() => { load(); }, []);

  const startEdit = (p?: Project) => {
    setErr('');
    setEditing(p ? p.id : 'new');
    setForm(p ? { name: p.name, instructions: p.instructions ?? '', defaultModel: p.defaultModel ?? '', permissionMode: p.permissionMode } : blank);
  };
  const save = async () => {
    setErr('');
    const body = { ...form, name: form.name.trim(), defaultModel: form.defaultModel || null };
    try {
      if (editing === 'new') await api('/projects', { method: 'POST', body: JSON.stringify(body) });
      else await api(`/projects/${editing}`, { method: 'PATCH', body: JSON.stringify(body) });
      setEditing(null);
      load();
    } catch (e: any) {
      setErr(e.message);
    }
  };

  return (
    <div>
      <PageHeader title="Projects" actions={!editing && <Button onClick={() => startEdit()}>New project</Button>}>
        A project groups related chats, files and knowledge bases. Its instructions are added to every chat in it, and its own memories and files stay separate from your other work.
      </PageHeader>
      {editing && (
        <Card title={editing === 'new' ? 'New project' : 'Edit project'}>
          <div style={{ display: 'grid', gap: 10, maxWidth: 760 }}>
            <label style={lbl}>Name<Input placeholder="e.g. Website redesign" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></label>
            <label style={lbl}>
              Instructions
              <Textarea placeholder="Background the assistant should always know in this project: goals, conventions, tone…" value={form.instructions} onChange={(e) => setForm({ ...form, instructions: e.target.value })} style={{ minHeight: 120 }} />
            </label>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
              <label style={lbl}>Default model<ModelSelect value={form.defaultModel} onChange={(v) => setForm({ ...form, defaultModel: v })} defaultLabel="global default" /></label>
              <label style={lbl}>
                Permissions
                <Select value={form.permissionMode} onChange={(e) => setForm({ ...form, permissionMode: e.target.value })}>
                  {Object.entries(MODES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                </Select>
              </label>
            </div>
            {err && <div style={{ color: 'var(--danger)', fontSize: 13 }}>{err}</div>}
            <div style={{ display: 'flex', gap: 8 }}>
              <Button onClick={save} disabled={!form.name.trim()}>Save</Button>
              <Button variant="ghost" onClick={() => setEditing(null)}>Cancel</Button>
            </div>
          </div>
        </Card>
      )}
      {!items.length && !editing && <Empty>No projects yet. Chats work fine without one; create a project when a piece of work needs its own instructions, files and memory.</Empty>}
      {items.map((p) => (
        <Card
          key={p.id}
          title={p.name}
          actions={
            <>
              <Button onClick={() => nav(`/chat?project=${p.id}`)}>New chat</Button>
              <Button variant="ghost" onClick={() => nav(`/files?project=${p.id}`)}>Files</Button>
              <Button variant="ghost" onClick={() => startEdit(p)} disabled={!!editing}>Edit</Button>
              <Button
                variant="danger"
                onClick={async () => {
                  if (confirm(`Delete project "${p.name}"? Its chats are kept, its files move to the General file space, and its knowledge bases are deleted.`)) {
                    await api(`/projects/${p.id}`, { method: 'DELETE' });
                    load();
                  }
                }}
              >
                Delete
              </Button>
            </>
          }
        >
          <div style={{ fontSize: 13, color: 'var(--muted)', whiteSpace: 'pre-wrap', maxHeight: 72, overflow: 'hidden' }}>{p.instructions || 'No instructions.'}</div>
          <div style={{ fontSize: 12, color: 'var(--faint)', marginTop: 6 }}>
            {p.conversationCount ?? 0} chats · {p.fileCount ?? 0} files · {p.kbCount ?? 0} knowledge bases · {MODES[p.permissionMode]?.split(' —')[0] ?? p.permissionMode} · {p.defaultModel || 'global default model'}
          </div>
        </Card>
      ))}
    </div>
  );
}

const lbl: React.CSSProperties = { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 13, color: 'var(--muted)' };
