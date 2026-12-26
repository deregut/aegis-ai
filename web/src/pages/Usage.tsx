import { useEffect, useState } from 'react';
import { api } from '../api/client';
import { t } from '../i18n';
import { Card, Stat, Button } from '../components/ui';

export default function UsagePage() {
  const [usage, setUsage] = useState<any>(null);
  const [caps, setCaps] = useState({ daily: '', monthly: '', warningPct: '80' });

  useEffect(() => {
    api('/usage').then(setUsage).catch(() => {});
    api('/spend-caps').then((c: any) => setCaps({ daily: c.daily ?? '', monthly: c.monthly ?? '', warningPct: c.warningPct ?? 80 })).catch(() => {});
  }, []);

  const saveCaps = async () => {
    await api('/spend-caps', { method: 'PUT', body: JSON.stringify({ daily: caps.daily ? Number(caps.daily) : null, monthly: caps.monthly ? Number(caps.monthly) : null, warningPct: Number(caps.warningPct) }) });
  };

  return (
    <div>
      <h2 style={{ marginTop: 0 }}>{t('usage.title')}</h2>
      <div style={{ display: 'flex', gap: 12, marginBottom: 20 }}>
        <Stat label="today (USD)" value={usage ? String(usage.today ?? 0) : '—'} />
        <Stat label="month (USD)" value={usage ? String(usage.month ?? 0) : '—'} />
        <Stat label="credits left" value={usage ? String(usage.creditsLeft ?? 0) : '—'} />
      </div>
      <Card title="Spend caps">
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <input placeholder={t('usage.dailyCap')} value={caps.daily} onChange={(e) => setCaps({ ...caps, daily: e.target.value })} style={{ width: 100, background: '#111827', border: '1px solid #1f2937', borderRadius: 8, padding: 8, color: '#e5e7eb' }} />
          <input placeholder={t('usage.monthlyCap')} value={caps.monthly} onChange={(e) => setCaps({ ...caps, monthly: e.target.value })} style={{ width: 100, background: '#111827', border: '1px solid #1f2937', borderRadius: 8, padding: 8, color: '#e5e7eb' }} />
          <input placeholder={t('usage.warningPct')} value={caps.warningPct} onChange={(e) => setCaps({ ...caps, warningPct: e.target.value })} style={{ width: 70, background: '#111827', border: '1px solid #1f2937', borderRadius: 8, padding: 8, color: '#e5e7eb' }} />
          <Button onClick={saveCaps}>{t('common.save')}</Button>
        </div>
      </Card>
    </div>
  );
}
