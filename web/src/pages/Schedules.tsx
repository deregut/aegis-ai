import { useEffect, useState } from 'react';
import { api } from '../api/client';
import { t } from '../i18n';
import { Button, Input, Card } from '../components/ui';

interface Sched { id: string; name: string; cron: string; kind: string; timezone: string; enabled: boolean; }

export default function SchedulesPage() {
  const [list, setList] = useState<Sched[]>([]);
  const [form, setForm] = useState({ name: '', cron: '0 9 * * *', kind: 'task', timezone: 'UTC', enabled: true });

  const load = () => api<Sched[]>('/schedules').then(setList).catch(() => {});
  useEffect(() => { load(); }, []);

  const add = async () => {
    if (!form.name) return;
    await api('/schedules', { method: 'POST', body: JSON.stringify(form) });
    setForm({ ...form, name: '' }); load();
  };

  return (
    <div>
      <h2 style={{ marginTop: 0 }}>{t('nav.schedules')}</h2>
      <Card title={t('schedules.new')}>
        <div style={{ display: 'grid', gap: 10 }}>
          <Input placeholder="name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          <div style={{ display: 'flex', gap: 8 }}>
            <Input placeholder={t('schedules.cron')} value={form.cron} onChange={(e) => setForm({ ...form, cron: e.target.value })} />
            <Input placeholder={t('schedules.tz')} value={form.timezone} onChange={(e) => setForm({ ...form, timezone: e.target.value })} />
            <select value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value })} style={{ background: '#111827', border: '1px solid #1f2937', borderRadius: 8, padding: 8, color: '#e5e7eb' }}>
              <option value="task">task</option>
              <option value="agent">agent</option>
              <option value="group_chat">group chat</option>
            </select>
          </div>
          <Button onClick={add}>{t('common.add')}</Button>
        </div>
      </Card>
      {list.map((s) => (
        <Card key={s.id} title={s.name}
          actions={
            <>
              <Button variant="ghost" onClick={async () => { await api(`/schedules/${s.id}`, { method: 'PUT', body: JSON.stringify({ enabled: !s.enabled }) }); load(); }}>
                {s.enabled ? 'on' : 'off'}
              </Button>
              <Button variant="danger" onClick={async () => { await api(`/schedules/${s.id}`, { method: 'DELETE' }); load(); }}>{t('common.delete')}</Button>
            </>
          }
        >
          <div style={{ fontSize: 13, color: '#9ca3af' }}>{s.cron} · {s.timezone} · {s.kind}</div>
        </Card>
      ))}
    </div>
  );
}
