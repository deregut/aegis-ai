import { useEffect, useState } from 'react';
import { api } from '../api/client';
import { t } from '../i18n';
import { Button, Input, Card } from '../components/ui';

interface Mem { id: string; content: string; scope: string; projectId?: string | null; createdAt?: string; }

export default function MemoryPage() {
  const [items, setItems] = useState<Mem[]>([]);
  const [scope, setScope] = useState('global');
  const [content, setContent] = useState('');

  const load = () => api<Mem[]>(`/memories?scope=${scope}`).then(setItems).catch(() => {});
  useEffect(() => { load(); }, [scope]);

  const add = async () => {
    if (!content) return;
    await api('/memories', { method: 'POST', body: JSON.stringify({ content, scope }) });
    setContent(''); load();
  };

  return (
    <div>
      <h2 style={{ marginTop: 0 }}>{t('nav.memory')}</h2>
      <select value={scope} onChange={(e) => setScope(e.target.value)} style={{ background: '#111827', border: '1px solid #1f2937', borderRadius: 8, padding: 8, color: '#e5e7eb', marginBottom: 12 }}>
        <option value="global">{t('memory.global')}</option>
        <option value="project">{t('memory.project')}</option>
        <option value="conversation">{t('memory.conversation')}</option>
      </select>
      <div style={{ display: 'flex', gap: 8, marginBottom: 16 }}>
        <Input placeholder="memory…" value={content} onChange={(e) => setContent(e.target.value)} />
        <Button onClick={add}>{t('common.add')}</Button>
      </div>
      {items.map((m) => (
        <Card key={m.id}
          actions={<Button variant="danger" onClick={async () => { await api(`/memories/${m.id}`, { method: 'DELETE' }); load(); }}>{t('common.delete')}</Button>}
        >
          <div style={{ fontSize: 14, color: '#e5e7eb' }}>{m.content}</div>
          <div style={{ fontSize: 11, color: '#6b7280', marginTop: 4 }}>{m.scope} · {m.projectId ?? ''}</div>
        </Card>
      ))}
    </div>
  );
}
