import { useEffect, useState } from 'react';
import { api } from '../api/client';
import { t } from '../i18n';
import { Button, Input, Card } from '../components/ui';

interface Project { id: string; name: string; instructions?: string | null; defaultModel?: string | null; permissionMode: string; }

export default function ProjectsPage() {
  const [items, setItems] = useState<Project[]>([]);
  const [editing, setEditing] = useState<Project | null>(null);
  const [form, setForm] = useState({ name: '', instructions: '', defaultModel: '', permissionMode: 'allow' });

  const load = () => api<Project[]>('/projects').then(setItems).catch(() => {});
  useEffect(() => { load(); }, []);

  const openNew = () => { setForm({ name: '', instructions: '', defaultModel: '', permissionMode: 'allow' }); setEditing({} as Project); };
  const save = async () => {
    const body = { ...form };
    if (editing?.id) await api(`/projects/${editing.id}`, { method: 'PUT', body: JSON.stringify(body) });
    else await api('/projects', { method: 'POST', body: JSON.stringify(body) });
    setEditing(null); load();
  };

  return (
    <div>
      <h2 style={{ marginTop: 0 }}>{t('nav.projects')}</h2>
      <Button onClick={openNew} style={{ marginBottom: 16 }}>{t('projects.new')}</Button>
      {editing && (
        <Card title={editing.id ? 'Edit' : t('projects.new')}>
          <div style={{ display: 'grid', gap: 12 }}>
            <Input placeholder={t('projects.name')} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
            <textarea placeholder={t('projects.instructions')} value={form.instructions} onChange={(e) => setForm({ ...form, instructions: e.target.value })} style={{ background: '#111827', border: '1px solid #1f2937', borderRadius: 8, padding: 8, minHeight: 80, color: '#e5e7eb' }} />
            <SelectPermission value={form.permissionMode} onChange={(v) => setForm({ ...form, permissionMode: v })} />
            <div style={{ display: 'flex', gap: 8 }}>
              <Button onClick={save}>{t('common.save')}</Button>
              <Button variant="ghost" onClick={() => setEditing(null)}>{t('common.cancel')}</Button>
            </div>
          </div>
        </Card>
      )}
      {items.map((p) => (
        <Card key={p.id} title={p.name}
          actions={
            <>
              <Button variant="ghost" onClick={() => { setEditing(p); setForm({ name: p.name, instructions: p.instructions ?? '', defaultModel: p.defaultModel ?? '', permissionMode: p.permissionMode }); }}>{t('common.view')}</Button>
              <Button variant="danger" onClick={async () => { await api(`/projects/${p.id}`, { method: 'DELETE' }); load(); }}>{t('common.delete')}</Button>
            </>
          }
        >
          <div style={{ fontSize: 13, color: '#9ca3af' }}>{p.instructions || '—'}</div>
          <div style={{ fontSize: 12, color: '#6b7280', marginTop: 6 }}>mode: {p.permissionMode}</div>
        </Card>
      ))}
    </div>
  );
}

function SelectPermission({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)} style={{ background: '#111827', border: '1px solid #1f2937', borderRadius: 8, padding: 8, color: '#e5e7eb' }}>
      <option value="allow">{t('projects.permission.allow')}</option>
      <option value="ask">{t('projects.permission.ask')}</option>
      <option value="deny">{t('projects.permission.deny')}</option>
    </select>
  );
}
