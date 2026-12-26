import { useEffect, useState } from 'react';
import { api, apiDownload } from '../api/client';
import { t } from '../i18n';
import { Button, Card } from '../components/ui';

export default function BackupPage() {
  const [backups, setBackups] = useState<{ id: string; createdAt: string; size?: number }[]>([]);
  const load = () => api<typeof backups>('/backups').then(setBackups).catch(() => {});
  useEffect(() => { load(); }, []);

  const create = async () => { await api('/backups', { method: 'POST' }); load(); };
  const restore = async (id: string) => {
    if (!confirm(t('backup.confirm'))) return;
    await api(`/backups/${id}/restore`, { method: 'POST' });
    alert('restored');
  };

  return (
    <div>
      <h2 style={{ marginTop: 0 }}>{t('nav.backup')}</h2>
      <Button onClick={create} style={{ marginBottom: 16 }}>{t('backup.create')}</Button>
      {backups.map((b) => (
        <Card key={b.id} title={new Date(b.createdAt).toLocaleString()}
          actions={
            <>
              <Button variant="ghost" onClick={() => apiDownload(`/backups/${b.id}/download`)}>{t('common.download')}</Button>
              <Button variant="danger" onClick={() => restore(b.id)}>{t('backup.restore')}</Button>
            </>
          }
        >
          <div style={{ fontSize: 12, color: '#6b7280' }}>{b.size ? (b.size / 1024).toFixed(1) + ' KB' : ''}</div>
        </Card>
      ))}
    </div>
  );
}
