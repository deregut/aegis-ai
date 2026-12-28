import { useEffect, useState } from 'react';
import { api, apiDownload } from '../api/client';
import { t } from '../i18n';
import { Button, Card, PageHeader, Empty } from '../components/ui';

interface B { id: string; createdAt: string; size?: number; status: string }

export default function BackupPage() {
  const [backups, setBackups] = useState<B[]>([]);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const load = () => api<B[]>('/backups').then(setBackups).catch(() => {});
  useEffect(() => { load(); }, []);

  const run = async (f: () => Promise<string>) => {
    setBusy(true);
    setMsg('');
    try { setMsg(await f()); } catch (e: any) { setMsg(`Error: ${e.message}`); } finally { setBusy(false); load(); }
  };
  const create = () => run(async () => { await api('/backups', { method: 'POST', body: '{}' }); return 'Backup created.'; });
  const restore = (id: string) => {
    if (!confirm(t('backup.confirm'))) return;
    run(async () => {
      const r = await api<{ restored: Record<string, number> }>(`/backups/${id}/restore`, { method: 'POST', body: JSON.stringify({ confirm: true }) });
      return `Restored ${Object.values(r.restored).reduce((a, b) => a + b, 0)} rows. Reload the page to see the restored data.`;
    });
  };

  return (
    <div>
      <PageHeader title={t('nav.backup')}>
        Snapshot all your data (chats, projects, settings, memories, file records) and restore it later. File contents stay in object storage and are not copied.
      </PageHeader>
      <Button onClick={create} disabled={busy} style={{ marginBottom: 16 }}>{busy ? t('common.loading') : t('backup.create')}</Button>
      <div style={{ fontSize: 12, color: 'var(--faint)', marginBottom: 12 }}>
        Backups contain all data; secrets stay encrypted and can only be restored with the same ENCRYPTION_KEY. Restore replaces everything atomically: if anything fails, nothing changes.
      </div>
      {msg && <div style={{ color: msg.startsWith('Error') ? 'var(--danger)' : 'var(--ok)', marginBottom: 12 }}>{msg}</div>}
      {!backups.length && <Empty>No backups yet.</Empty>}
      {backups.map((b) => (
        <Card key={b.id} title={new Date(b.createdAt).toLocaleString()}
          actions={
            <>
              <Button variant="ghost" onClick={() => apiDownload(`/backups/${b.id}/download`)}>{t('common.download')}</Button>
              <Button variant="danger" disabled={busy} onClick={() => restore(b.id)}>{t('backup.restore')}</Button>
            </>
          }
        >
          <div style={{ fontSize: 12, color: 'var(--faint)' }}>{b.size ? (b.size / 1024).toFixed(1) + ' KB' : ''} · {b.status}</div>
        </Card>
      ))}
    </div>
  );
}
