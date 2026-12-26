import { useEffect, useState } from 'react';
import { api } from '../api/client';
import { t } from '../i18n';
import { Button, Input, Card, Select, Textarea } from '../components/ui';

interface Project { id: string; name: string; instructions?: string | null; defaultModel?: string | null; permissionMode: string }
const empty = { name: '', instructions: '', defaultModel: '', permissionMode: 'smart' };

export default function ProjectsPage() {
  const [items, setItems] = useState<Project[]>([]);
  const [editing, setEditing] = useState<Project | null>(null);
  const [form, setForm] = useState(empty);
  const [err, setErr] = useState('');

  const load = () => api<Project[]>('/projects').then(setItems).catch((e) => setErr(e.message));
  useEffect(() => { load(); }, []);

  const save = async () => {
    setErr('');
    const body = { ...form, defaultModel: form.defaultModel.trim() || null };
    try {
      if (editing?.id) await api(`/projects/${editing.id}`, { method: 'PATCH', body: JSON.stringify(body) });
      else await api('/projects', { method: 'POST', body: JSON.stringify(body) });
      setEditing(null);
      load();
    } catch (e: any) {
      setErr(e.message);
    }
  };

  return (
    <div>
      <h2 style={{ marginTop: 0 }}>{t('nav.projects')}</h2>
      <Button onClick={() => { setForm(empty); setEditing({} as Project); }} style={{ marginBottom: 16 }}>{t('projects.new')}</Button>
      {err && <div style={{ color: '#f87171', marginBottom: 8 }}>{err}</div>}
      {editing && (
        <Card title={editing.id ? 'Edit project' : t('projects.new')}>
          <div style={{ display: 'grid', gap: 12 }}>
            <Input placeholder={t('projects.name')} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
            <Textarea placeholder={t('projects.instructions')} value={form.instructions} onChange={(e) => setForm({ ...form, instructions: e.target.value })} />
            <Input placeholder={`${t('projects.defaultModel')} (optional)`} value={form.defaultModel} onChange={(e) => setForm({ ...form, defaultModel: e.target.value })} />
            <Select value={form.permissionMode} onChange={(e) => setForm({ ...form, permissionMode: e.target.value })}>
              <option value="readonly">{t('projects.permission.readonly')}</option>
              <option value="smart">{t('projects.permission.smart')}</option>
              <option value="root">{t('projects.permission.root')}</option>
            </Select>
            <div style={{ display: 'flex', gap: 8 }}>
              <Button onClick={save} disabled={!form.name.trim()}>{t('common.save')}</Button>
              <Button variant="ghost" onClick={() => setEditing(null)}>{t('common.cancel')}</Button>
            </div>
          </div>
        </Card>
      )}
      {items.map((p) => (
        <Card key={p.id} title={p.name}
          actions={
            <>
              <Button variant="ghost" onClick={() => { setEditing(p); setForm({ name: p.name, instructions: p.instructions ?? '', defaultModel: p.defaultModel ?? '', permissionMode: p.permissionMode }); }}>Edit</Button>
              <Button variant="danger" onClick={async () => { if (confirm(`Delete project "${p.name}"?`)) { await api(`/projects/${p.id}`, { method: 'DELETE' }); load(); } }}>{t('common.delete')}</Button>
            </>
          }
        >
          <div style={{ fontSize: 13, color: '#9ca3af', whiteSpace: 'pre-wrap' }}>{p.instructions || '—'}</div>
          <div style={{ fontSize: 12, color: '#6b7280', marginTop: 6 }}>mode: {p.permissionMode}{p.defaultModel ? ` · model: ${p.defaultModel}` : ''}</div>
        </Card>
      ))}
    </div>
  );
}
