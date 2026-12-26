import { useEffect, useState } from 'react';
import { api, apiDownload } from '../api/client';
import { t } from '../i18n';
import { Button, Card } from '../components/ui';

interface F { id: string; name: string; mime?: string | null; size: number; versions?: number; }

export default function FilesPage() {
  const [files, setFiles] = useState<F[]>([]);
  const [projects, setProjects] = useState<{ id: string; name: string }[]>([]);
  const [projectId, setProjectId] = useState('');
  const [uploading, setUploading] = useState(false);

  const load = () => {
    const q = projectId ? `?projectId=${projectId}` : '';
    api<F[]>(`/files${q}`).then(setFiles).catch(() => {});
  };
  useEffect(() => {
    api<{ id: string; name: string }[]>('/projects').then(setProjects).catch(() => {});
    load();
  }, [projectId]);

  const upload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    if (!f) return;
    setUploading(true);
    try {
      const res = await fetch(`/api/files/upload-url?filename=${encodeURIComponent(f.name)}&projectId=${projectId || ''}`, { credentials: 'include' });
      const { url } = await res.json();
      await fetch(url, { method: 'PUT', body: f });
      await api('/files/complete', { method: 'POST', body: JSON.stringify({ filename: f.name, projectId: projectId || null, size: f.size }) });
      load();
    } finally { setUploading(false); }
  };

  return (
    <div>
      <h2 style={{ marginTop: 0 }}>{t('nav.files')}</h2>
      <div style={{ display: 'flex', gap: 8, marginBottom: 16, alignItems: 'center' }}>
        <select value={projectId} onChange={(e) => setProjectId(e.target.value)} style={{ background: '#111827', border: '1px solid #1f2937', borderRadius: 8, padding: 8, color: '#e5e7eb' }}>
          <option value="">All projects</option>
          {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
        <label style={{ cursor: 'pointer', display: 'inline-block' }}>
          <span style={{ display: 'inline-block', border: '1px solid #1f2937', borderRadius: 8, padding: '8px 16px', fontSize: 14, color: '#cbd5e1' }}>
            {uploading ? t('common.loading') : t('files.upload')}
          </span>
          <input type="file" hidden onChange={upload} />
        </label>
      </div>
      {files.map((f) => (
        <Card key={f.id} title={f.name}
          actions={
            <>
              <Button variant="ghost" onClick={() => apiDownload(`/files/${f.id}/download`)}>{t('common.download')}</Button>
              <Button variant="danger" onClick={async () => { await api(`/files/${f.id}`, { method: 'DELETE' }); load(); }}>{t('common.delete')}</Button>
            </>
          }
        >
          <div style={{ fontSize: 12, color: '#6b7280' }}>{(f.size / 1024).toFixed(1)} KB · {f.mime || '—'} · {f.versions ?? 1} {t('files.versions')}</div>
        </Card>
      ))}
    </div>
  );
}
