import { useEffect, useState } from 'react';
import { api } from '../api/client';
import { t } from '../i18n';
import { Card, Stat, PageHeader } from '../components/ui';

function fmtUptime(sec: number): string {
  const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
}

export default function PanelPage() {
  const [status, setStatus] = useState<any>(null);
  useEffect(() => { api('/status').then(setStatus).catch(() => {}); }, []);

  return (
    <div>
      <PageHeader title={t('nav.panel')}>Health of this server and how much data it holds.</PageHeader>
      <div style={{ display: 'flex', gap: 12, marginBottom: 20, flexWrap: 'wrap' }}>
        <Stat label={t('panel.db')} value={status ? status.db : '—'} />
        <Stat label={t('panel.uptime')} value={status ? fmtUptime(status.uptimeSeconds ?? 0) : '—'} />
        <Stat label="pending approvals" value={status ? String(status.pendingApprovals ?? 0) : '—'} />
        <Stat label="version" value={status?.version ?? '—'} />
      </div>
      <Card title={t('panel.counts')}>
        {Object.entries(status?.counts ?? {}).map(([k, v]) => (
          <div key={k} style={{ display: 'flex', fontSize: 13, color: 'var(--text-2)', padding: '2px 0' }}>
            <span style={{ flex: 1 }}>{k}</span>
            <span>{String(v)}</span>
          </div>
        ))}
      </Card>
    </div>
  );
}
