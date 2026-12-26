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
        <Stat label={t('panel.db')} value={status?.db === 'ok' ? 'ok' : '—'} />
        <Stat label={t('panel.uptime')} value={status ? `${status.uptime ?? 0}s` : '—'} />
        <Stat label="version" value={status?.version ?? '—'} />
      </div>
      <Card title={t('panel.counts')}>
        <pre style={{ color: '#9ca3af', fontSize: 13 }}>{JSON.stringify(status?.counts ?? {}, null, 2)}</pre>
      </Card>
    </div>
  );
}
