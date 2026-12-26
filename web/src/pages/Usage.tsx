import { useEffect, useState } from 'react';
import { api } from '../api/client';
import { t } from '../i18n';
import { Card, Stat, Button, Input, PageHeader } from '../components/ui';

const usd = (v: unknown) => `$${Number(v ?? 0).toFixed(4)}`;

export default function UsagePage() {
  const [usage, setUsage] = useState<any>(null);
  const [caps, setCaps] = useState({ daily: '', monthly: '', warningPct: '80' });
  const [msg, setMsg] = useState('');

  const load = () => {
    api('/usage').then(setUsage).catch(() => {});
    api('/spend-caps').then((c: any) => setCaps({ daily: String(c.daily ?? ''), monthly: String(c.monthly ?? ''), warningPct: String(c.warningPct ?? 80) })).catch(() => {});
  };
  useEffect(load, []);

  const saveCaps = async () => {
    setMsg('');
    try {
      await api('/spend-caps', { method: 'PUT', body: JSON.stringify({ daily: caps.daily === '' ? null : Number(caps.daily), monthly: caps.monthly === '' ? null : Number(caps.monthly), warningPct: Number(caps.warningPct) || 80 }) });
      setMsg('Saved.');
      load();
    } catch (e: any) {
      setMsg(e.message);
    }
  };

  return (
    <div>
      <PageHeader title={t('usage.title')}>
        Estimated spend on model calls, from token counts. Set caps to stop generation automatically when a daily or monthly limit is reached.
      </PageHeader>
      <div style={{ display: 'flex', gap: 12, marginBottom: 20, flexWrap: 'wrap' }}>
        <Stat label="today (USD, UTC day)" value={usage ? usd(usage.today) : '—'} />
        <Stat label="this month (USD)" value={usage ? usd(usage.month) : '—'} />
        <Stat label="last 30 days (USD)" value={usage ? usd(usage.total?.cost_usd) : '—'} />
      </div>
      {usage?.warnings?.map((w: string) => <div key={w} style={{ color: usage.overCap ? '#f87171' : '#fbbf24', marginBottom: 8 }}>{w}</div>)}
      <Card title="Spend caps (generation stops when reached)">
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <Input placeholder={t('usage.dailyCap')} value={caps.daily} onChange={(e) => setCaps({ ...caps, daily: e.target.value })} style={{ width: 130 }} />
          <Input placeholder={t('usage.monthlyCap')} value={caps.monthly} onChange={(e) => setCaps({ ...caps, monthly: e.target.value })} style={{ width: 130 }} />
          <Input placeholder={t('usage.warningPct')} value={caps.warningPct} onChange={(e) => setCaps({ ...caps, warningPct: e.target.value })} style={{ width: 90 }} />
          <Button onClick={saveCaps}>{t('common.save')}</Button>
          {msg && <span style={{ fontSize: 13, color: '#9ca3af' }}>{msg}</span>}
        </div>
      </Card>
      <Card title="By model (30 days)">
        {(usage?.byModel ?? []).map((r: any) => (
          <div key={r.model ?? 'unknown'} style={{ display: 'flex', fontSize: 13, color: '#cbd5e1', padding: '3px 0' }}>
            <span style={{ flex: 1 }}>{r.model ?? '—'}</span>
            <span style={{ width: 160, color: '#9ca3af' }}>{Number(r.prompt_tokens ?? 0).toLocaleString()} in / {Number(r.completion_tokens ?? 0).toLocaleString()} out</span>
            <span style={{ width: 100, textAlign: 'right' }}>{usd(r.cost_usd)}</span>
          </div>
        ))}
      </Card>
      <Card title="By day">
        {(usage?.byDay ?? []).map((r: any) => (
          <div key={r.day} style={{ display: 'flex', fontSize: 13, color: '#cbd5e1', padding: '3px 0' }}>
            <span style={{ flex: 1 }}>{r.day}</span>
            <span style={{ width: 100, textAlign: 'right' }}>{usd(r.cost_usd)}</span>
          </div>
        ))}
      </Card>
    </div>
  );
}
