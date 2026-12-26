import { useEffect, useState } from 'react';
import { api } from '../api/client';
import { t } from '../i18n';
import { Button, Input, Card } from '../components/ui';

interface Secret { id: string; name: string; kind: string; allowedDomains?: string | null; }

export default function VaultPage() {
  const [list, setList] = useState<Secret[]>([]);
  const [form, setForm] = useState({ name: '', kind: 'api_key', value: '', allowedDomains: '' });

  const load = () => api<Secret[]>('/secrets').then(setList).catch(() => {});
  useEffect(() => { load(); }, []);

  const add = async () => {
    if (!form.name) return;
    await api('/secrets', { method: 'POST', body: JSON.stringify(form) });
    setForm({ name: '', kind: 'api_key', value: '', allowedDomains: '' }); load();
  };

  return (
    <div>
      <h2 style={{ marginTop: 0 }}>{t('nav.vault')}</h2>
      <Card title={t('vault.newSecret')}>
        <div style={{ display: 'grid', gap: 10 }}>
          <Input placeholder={t('vault.name')} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          <Input type="password" placeholder={t('vault.value')} value={form.value} onChange={(e) => setForm({ ...form, value: e.target.value })} />
          <Input placeholder={t('vault.allowedDomains')} value={form.allowedDomains} onChange={(e) => setForm({ ...form, allowedDomains: e.target.value })} />
          <Button onClick={add}>{t('common.add')}</Button>
        </div>
      </Card>
      {list.map((s) => (
        <Card key={s.id} title={s.name}
          actions={<Button variant="danger" onClick={async () => { await api(`/secrets/${s.id}`, { method: 'DELETE' }); load(); }}>{t('common.delete')}</Button>}
        >
          <div style={{ fontSize: 13, color: '#9ca3af' }}>{s.kind} · {s.allowedDomains || 'no domain restriction'}</div>
        </Card>
      ))}
    </div>
  );
}
