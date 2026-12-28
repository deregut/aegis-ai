import { useEffect, useState } from 'react';
import { api } from '../api/client';
import { t } from '../i18n';
import { Button, Input, Card, Select, Textarea, PageHeader, Empty } from '../components/ui';

interface Sched {
  id: string; name: string; kind: string; tz: string; cronExpr?: string | null; intervalMinutes?: number | null; hour?: number | null; minute: number; weekday?: number | null;
  atTime?: string | null; nextRunAt?: string | null; enabled: boolean; payload: { prompt?: string; agentId?: string | null };
}
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const localTz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

function describe(s: Sched) {
  const hm = `${String(s.hour ?? 0).padStart(2, '0')}:${String(s.minute).padStart(2, '0')}`;
  switch (s.kind) {
    case 'once': return `once at ${s.atTime ? new Date(s.atTime).toLocaleString() : '?'}`;
    case 'interval': return `every ${s.intervalMinutes} min`;
    case 'daily': return `daily ${hm} (${s.tz})`;
    case 'weekly': return `${DAYS[s.weekday ?? 0]} ${hm} (${s.tz})`;
    default: return `cron "${s.cronExpr}" (${s.tz})`;
  }
}

export default function SchedulesPage() {
  const [list, setList] = useState<Sched[]>([]);
  const [agents, setAgents] = useState<{ id: string; name: string }[]>([]);
  const [form, setForm] = useState({ name: '', kind: 'daily', tz: localTz, cronExpr: '0 9 * * 1-5', time: '09:00', weekday: 1, intervalMinutes: 60, atTime: '', prompt: '', agentId: '' });
  const [err, setErr] = useState('');

  const load = () => api<Sched[]>('/schedules').then(setList).catch(() => {});
  useEffect(() => { load(); api<{ items: { id: string; name: string }[] }>('/agents').then((r) => setAgents(r.items)).catch(() => {}); }, []);

  const add = async () => {
    setErr('');
    const [hour, minute] = form.time.split(':').map(Number);
    const body: Record<string, unknown> = { name: form.name, kind: form.kind, tz: form.tz, payload: { prompt: form.prompt, agentId: form.agentId || null } };
    if (form.kind === 'cron') body.cronExpr = form.cronExpr;
    if (form.kind === 'interval') body.intervalMinutes = Number(form.intervalMinutes);
    if (form.kind === 'daily' || form.kind === 'weekly') Object.assign(body, { hour, minute });
    if (form.kind === 'weekly') body.weekday = Number(form.weekday);
    if (form.kind === 'once') body.atTime = form.atTime ? new Date(form.atTime).toISOString() : undefined;
    try {
      await api('/schedules', { method: 'POST', body: JSON.stringify(body) });
      setForm({ ...form, name: '', prompt: '' });
      load();
    } catch (e: any) {
      setErr(e.message);
    }
  };

  return (
    <div>
      <PageHeader title={t('nav.schedules')}>
        Run a prompt automatically — once, every few minutes, daily, weekly or by cron. Each run posts its answer into a chat named after the schedule.
      </PageHeader>
      <Card title={t('schedules.new')}>
        <div style={{ display: 'grid', gap: 10 }}>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <Input placeholder="name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} style={{ width: 200 }} />
            <Select value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value })} style={{ width: 130 }}>
              <option value="once">once</option>
              <option value="interval">interval</option>
              <option value="daily">daily</option>
              <option value="weekly">weekly</option>
              <option value="cron">cron</option>
            </Select>
            {form.kind === 'once' && <Input type="datetime-local" value={form.atTime} onChange={(e) => setForm({ ...form, atTime: e.target.value })} style={{ width: 220 }} />}
            {form.kind === 'interval' && <Input type="number" min={1} value={form.intervalMinutes} onChange={(e) => setForm({ ...form, intervalMinutes: Number(e.target.value) })} style={{ width: 120 }} />}
            {form.kind === 'weekly' && (
              <Select value={form.weekday} onChange={(e) => setForm({ ...form, weekday: Number(e.target.value) })} style={{ width: 100 }}>
                {DAYS.map((d, i) => <option key={d} value={i}>{d}</option>)}
              </Select>
            )}
            {(form.kind === 'daily' || form.kind === 'weekly') && <Input type="time" value={form.time} onChange={(e) => setForm({ ...form, time: e.target.value })} style={{ width: 120 }} />}
            {form.kind === 'cron' && <Input placeholder={t('schedules.cron')} value={form.cronExpr} onChange={(e) => setForm({ ...form, cronExpr: e.target.value })} style={{ width: 180 }} />}
            {form.kind !== 'once' && form.kind !== 'interval' && <Input placeholder={t('schedules.tz')} value={form.tz} onChange={(e) => setForm({ ...form, tz: e.target.value })} style={{ width: 180 }} />}
            <Select value={form.agentId} onChange={(e) => setForm({ ...form, agentId: e.target.value })} style={{ width: 180 }}>
              <option value="">run as: default assistant</option>
              {agents.map((a) => <option key={a.id} value={a.id}>run as: {a.name}</option>)}
            </Select>
          </div>
          <Textarea placeholder="Prompt to run (e.g. Summarise yesterday's new files)" value={form.prompt} onChange={(e) => setForm({ ...form, prompt: e.target.value })} />
          <Button onClick={add} disabled={!form.name || !form.prompt.trim()}>{t('common.add')}</Button>
          {err && <div style={{ color: 'var(--danger)' }}>{err}</div>}
        </div>
      </Card>
      {!list.length && <Empty>No schedules yet. Example: every weekday at 09:00, “Summarise yesterday’s new files”.</Empty>}
      {list.map((s) => (
        <Card key={s.id} title={s.name}
          actions={
            <>
              <Button variant="ghost" onClick={async () => { try { await api(`/schedules/${s.id}`, { method: 'PUT', body: JSON.stringify({ enabled: !s.enabled }) }); } catch (e: any) { setErr(e.message); } load(); }}>
                {s.enabled ? 'on' : 'off'}
              </Button>
              <Button variant="danger" onClick={async () => { if (confirm(`Delete schedule "${s.name}"?`)) { await api(`/schedules/${s.id}`, { method: 'DELETE' }); load(); } }}>{t('common.delete')}</Button>
            </>
          }
        >
          <div style={{ fontSize: 13, color: 'var(--muted)' }}>{describe(s)} · next: {s.nextRunAt ? new Date(s.nextRunAt).toLocaleString() : '—'}</div>
          <div style={{ fontSize: 12, color: 'var(--faint)', marginTop: 4, whiteSpace: 'pre-wrap' }}>{s.payload?.prompt}</div>
        </Card>
      ))}
    </div>
  );
}
