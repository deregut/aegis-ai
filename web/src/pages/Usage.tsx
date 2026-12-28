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
      {usage?.warnings?.map((w: string) => <div key={w} style={{ color: usage.overCap ? 'var(--danger)' : 'var(--warn)', marginBottom: 8 }}>{w}</div>)}
      <Card title="Spend caps (generation stops when reached)">
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <Input placeholder={t('usage.dailyCap')} value={caps.daily} onChange={(e) => setCaps({ ...caps, daily: e.target.value })} style={{ width: 130 }} />
          <Input placeholder={t('usage.monthlyCap')} value={caps.monthly} onChange={(e) => setCaps({ ...caps, monthly: e.target.value })} style={{ width: 130 }} />
          <Input placeholder={t('usage.warningPct')} value={caps.warningPct} onChange={(e) => setCaps({ ...caps, warningPct: e.target.value })} style={{ width: 90 }} />
          <Button onClick={saveCaps}>{t('common.save')}</Button>
          {msg && <span style={{ fontSize: 13, color: 'var(--muted)' }}>{msg}</span>}
        </div>
      </Card>
      <ModelPrices />
      <Card title="By model (30 days)">
        {(usage?.byModel ?? []).map((r: any) => (
          <div key={r.model ?? 'unknown'} style={{ display: 'flex', fontSize: 13, color: 'var(--text-2)', padding: '3px 0' }}>
            <span style={{ flex: 1 }}>{r.model ?? '—'}</span>
            <span style={{ width: 160, color: 'var(--muted)' }}>{Number(r.prompt_tokens ?? 0).toLocaleString()} in / {Number(r.completion_tokens ?? 0).toLocaleString()} out</span>
            <span style={{ width: 100, textAlign: 'right' }}>{usd(r.cost_usd)}</span>
          </div>
        ))}
      </Card>
      <Card title="By day">
        {(usage?.byDay ?? []).map((r: any) => (
          <div key={r.day} style={{ display: 'flex', fontSize: 13, color: 'var(--text-2)', padding: '3px 0' }}>
            <span style={{ flex: 1 }}>{r.day}</span>
            <span style={{ width: 100, textAlign: 'right' }}>{usd(r.cost_usd)}</span>
          </div>
        ))}
      </Card>
    </div>
  );
}

interface PriceRow { model: string; in: number | null; out: number | null; source: 'owner' | 'default' | 'none' }

/** Per-model prices (USD per 1M tokens) used to estimate the cost shown under each reply. */
function ModelPrices() {
  const [rows, setRows] = useState<PriceRow[]>([]);
  const [draft, setDraft] = useState<Record<string, { in: string; out: string }>>({});
  const [msg, setMsg] = useState('');

  const load = async () => {
    const r = await api<PriceRow[]>('/usage/prices').catch(() => [] as PriceRow[]);
    setRows(r);
    setDraft(Object.fromEntries(r.map((p) => [p.model, { in: p.in == null ? '' : String(p.in), out: p.out == null ? '' : String(p.out) }])));
  };
  useEffect(() => {
    load();
  }, []);

  const save = async () => {
    setMsg('');
    const current = ((await api<Record<string, unknown>>('/settings').catch(() => ({}))) as any).model_prices ?? {};
    const next: Record<string, { in: number; out: number }> = { ...current };
    for (const r of rows) {
      const d = draft[r.model];
      if (!d) continue;
      if (d.in.trim() === '' && d.out.trim() === '') {
        delete next[r.model];
        continue;
      }
      const pin = Number(d.in || 0);
      const pout = Number(d.out || 0);
      if (!Number.isFinite(pin) || !Number.isFinite(pout) || pin < 0 || pout < 0) {
        setMsg(`Invalid price for ${r.model}`);
        return;
      }
      if (r.source !== 'owner' && r.in === pin && r.out === pout) continue; // unchanged default
      next[r.model] = { in: pin, out: pout };
    }
    try {
      await api('/settings', { method: 'PUT', body: JSON.stringify({ model_prices: next }) });
      setMsg('Saved. New replies use these prices.');
      load();
    } catch (e: any) {
      setMsg(e.message);
    }
  };

  return (
    <Card title="Model prices (USD per 1M tokens)">
      <div style={{ fontSize: 12, color: 'var(--faint)', marginBottom: 8 }}>Used to estimate the cost shown under each reply. Leave both empty for no price; the reply then shows tokens only.</div>
      {!rows.length && <div style={{ fontSize: 13, color: 'var(--faint)' }}>No chat models enabled yet. Add them under Settings.</div>}
      {rows.map((r) => (
        <div key={r.model} style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '3px 0', flexWrap: 'wrap' }}>
          <span style={{ flex: 1, minWidth: 160, fontSize: 13, color: 'var(--text-2)', overflowWrap: 'anywhere' }}>{r.model}</span>
          <Input placeholder="input" value={draft[r.model]?.in ?? ''} onChange={(e) => setDraft({ ...draft, [r.model]: { ...(draft[r.model] ?? { in: '', out: '' }), in: e.target.value } })} style={{ width: 100 }} />
          <Input placeholder="output" value={draft[r.model]?.out ?? ''} onChange={(e) => setDraft({ ...draft, [r.model]: { ...(draft[r.model] ?? { in: '', out: '' }), out: e.target.value } })} style={{ width: 100 }} />
          <span style={{ width: 70, fontSize: 12, color: 'var(--faint)' }}>{r.source === 'owner' ? 'yours' : r.source === 'default' ? 'built-in' : 'not set'}</span>
        </div>
      ))}
      {!!rows.length && (
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 8 }}>
          <Button onClick={save}>Save prices</Button>
          {msg && <span style={{ fontSize: 13, color: 'var(--muted)' }}>{msg}</span>}
        </div>
      )}
    </Card>
  );
}
