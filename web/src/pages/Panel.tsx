import { useEffect, useState } from 'react';
import { api } from '../api/client';
import { t } from '../i18n';
import { Card, Stat } from '../components/ui';

export default function PanelPage() {
  const [status, setStatus] = useState<any>(null);
  useEffect(() => { api('/status').then(setStatus).catch(() => {}); }, []);

  return (
    <div>
      <h2 style={{ marginTop: 0 }}>{t('nav.panel')}</h2>
      <div style={{ display: 'flex', gap: 12, marginBottom: 20, flexWrap: 'wrap' }}>
        <Stat label={t('panel.db')} value={status ? status.db : '—'} />
        <Stat label={t('panel.uptime')} value={status ? `${status.uptimeSeconds ?? 0}s` : '—'} />
        <Stat label="pending approvals" value={status ? String(status.pendingApprovals ?? 0) : '—'} />
        <Stat label="version" value={status?.version ?? '—'} />
      </div>
      <Card title={t('panel.counts')}>
        {Object.entries(status?.counts ?? {}).map(([k, v]) => (
          <div key={k} style={{ display: 'flex', fontSize: 13, color: '#cbd5e1', padding: '2px 0' }}>
            <span style={{ flex: 1 }}>{k}</span>
            <span>{String(v)}</span>
          </div>
        ))}
      </Card>
    </div>
  );
}
