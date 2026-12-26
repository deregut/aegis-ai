import { useEffect, useState } from 'react';
import { api } from '../api/client';
import { t } from '../i18n';
import { Button, Input, Card } from '../components/ui';

interface McpServer { id: string; name: string; transport: string; url: string; status?: string; }

export default function McpPage() {
  const [list, setList] = useState<McpServer[]>([]);
  const [form, setForm] = useState({ name: '', transport: 'http', url: '' });

  const load = () => api<McpServer[]>('/mcp').then(setList).catch(() => {});
  useEffect(() => { load(); }, []);

  const add = async () => {
    if (!form.name) return;
    await api('/mcp', { method: 'POST', body: JSON.stringify(form) });
    setForm({ name: '', transport: 'http', url: '' }); load();
  };

  return (
    <div>
      <h2 style={{ marginTop: 0 }}>{t('nav.mcp')}</h2>
      <Card title={t('mcp.addServer')}>
        <div style={{ display: 'grid', gap: 10 }}>
          <Input placeholder="name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          <select value={form.transport} onChange={(e) => setForm({ ...form, transport: e.target.value })} style={{ background: '#111827', border: '1px solid #1f2937', borderRadius: 8, padding: 8, color: '#e5e7eb' }}>
            <option value="http">HTTP (Streamable)</option>
            <option value="sse">SSE</option>
          </select>
          <Input placeholder={t('mcp.url')} value={form.url} onChange={(e) => setForm({ ...form, url: e.target.value })} />
          <Button onClick={add}>{t('common.add')}</Button>
        </div>
      </Card>
      {list.map((s) => (
        <Card key={s.id} title={s.name}
          actions={<Button variant="danger" onClick={async () => { await api(`/mcp/${s.id}`, { method: 'DELETE' }); load(); }}>{t('common.delete')}</Button>}
        >
          <div style={{ fontSize: 13, color: '#9ca3af' }}>{s.transport} · {s.url}</div>
        </Card>
      ))}
    </div>
  );
}
