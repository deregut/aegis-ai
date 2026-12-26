import { useEffect, useState } from 'react';
import { api } from '../api/client';
import { t } from '../i18n';
import { Button, Card, Stat } from '../components/ui';

export default function ConsolePage() {
  const [agents, setAgents] = useState(0);
  const [tasks, setTasks] = useState(0);
  const [approvals, setApprovals] = useState(0);

  useEffect(() => {
    api<{ total: number }>('/agents?limit=1').then((r) => setAgents(r.total)).catch(() => {});
    api<{ total: number }>('/tasks?limit=1').then((r) => setTasks(r.total)).catch(() => {});
    api<{ total: number }>('/approvals').then((r) => setApprovals(r.total)).catch(() => {});
  }, []);

  return (
    <div>
      <h2 style={{ marginTop: 0 }}>{t('nav.console')}</h2>
      <div style={{ display: 'flex', gap: 12, marginBottom: 20 }}>
        <Stat label={t('console.agents')} value={String(agents)} />
        <Stat label={t('console.tasks')} value={String(tasks)} />
        <Stat label={t('console.approvals')} value={String(approvals)} />
      </div>
      <Card>
        <div style={{ display: 'flex', gap: 8 }}>
          <Button>{t('console.newAgent')}</Button>
          <Button variant="ghost">{t('console.dispatch')}</Button>
          <Button variant="ghost">{t('console.newGroupChat')}</Button>
        </div>
      </Card>
      <Card title={t('console.approvals')}>
        <div style={{ color: '#6b7280', fontSize: 14 }}>Pending approvals appear here.</div>
      </Card>
    </div>
  );
}
