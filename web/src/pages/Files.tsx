import { useEffect, useState } from 'react';
import { api, uploadFile } from '../api/client';
import { t } from '../i18n';
import { Button, Card, Input, Select } from '../components/ui';

interface F { id: string; name: string; path: string; mime?: string | null; size: number; version: number }
interface V { id: string; version: number; operation: string; size: number; createdAt: string }

export default function FilesPage() {
  const [files, setFiles] = useState<F[]>([]);
  const [projects, setProjects] = useState<{ id: string; name: string }[]>([]);
  const [projectId, setProjectId] = useState('');
  const [folder, setFolder] = useState('');
  const [uploading, setUploading] = useState(false);
  const [err, setErr] = useState('');
  const [versions, setVersions] = useState<{ file: F; list: V[] } | null>(null);

  const load = () => api<F[]>(`/files${projectId ? `?projectId=${projectId}` : ''}`).then(setFiles).catch((e) => setErr(e.message));
  useEffect(() => { api('/projects').then(setProjects).catch(() => {}); }, []);
  useEffect(() => { load(); }, [projectId]);

  const upload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const list = [...(e.target.files ?? [])];
    e.target.value = '';
    if (!list.length) return;
    setUploading(true);
    setErr('');
    try {
      for (const f of list) await uploadFile(f, { projectId: projectId || null, path: folder });
      load();
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setUploading(false);
    }
  };

  const download = async (f: F, version?: number) => {
    const { url } = await api<{ url: string }>(`/files/${f.id}/download${version ? `?version=${version}` : ''}`);
    window.open(url, '_blank', 'noopener');
  };

  const showVersions = async (f: F) => setVersions({ file: f, list: await api<V[]>(`/files/${f.id}/versions`) });
  const restore = async (f: F, version: number) => {
    await api(`/files/${f.id}/restore`, { method: 'POST', body: JSON.stringify({ version }) });
    setVersions(null);
    load();
  };

  return (
    <div>
      <h2 style={{ marginTop: 0 }}>{t('nav.files')}</h2>
      <div style={{ display: 'flex', gap: 8, marginBottom: 16, alignItems: 'center', flexWrap: 'wrap' }}>
        <Select value={projectId} onChange={(e) => setProjectId(e.target.value)} style={{ width: 200 }}>
          <option value="">All projects</option>
          {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </Select>
        <Input placeholder="folder (optional, e.g. docs/specs)" value={folder} onChange={(e) => setFolder(e.target.value)} style={{ width: 260 }} />
        <label style={{ cursor: 'pointer', display: 'inline-block' }}>
          <span style={{ display: 'inline-block', border: '1px solid #1f2937', borderRadius: 8, padding: '8px 16px', fontSize: 14, color: '#cbd5e1' }}>
            {uploading ? t('common.loading') : t('files.upload')}
          </span>
          <input type="file" multiple hidden onChange={upload} disabled={uploading} />
        </label>
      </div>
      {err && <div style={{ color: '#f87171', marginBottom: 8 }}>{err}</div>}
      {versions && (
        <Card title={`${t('files.versions')}: ${versions.file.name}`} actions={<Button variant="ghost" onClick={() => setVersions(null)}>{t('common.cancel')}</Button>}>
          {versions.list.map((v) => (
            <div key={v.id} style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 13, color: '#cbd5e1', marginBottom: 6 }}>
              <span style={{ width: 60 }}>v{v.version}</span>
              <span style={{ width: 90 }}>{v.operation}</span>
              <span style={{ flex: 1 }}>{new Date(v.createdAt).toLocaleString()}</span>
              {v.operation !== 'delete' && <Button variant="ghost" onClick={() => download(versions.file, v.version)}>{t('common.download')}</Button>}
              {v.operation !== 'delete' && v.version !== versions.file.version && <Button variant="ghost" onClick={() => restore(versions.file, v.version)}>{t('files.restore')}</Button>}
            </div>
          ))}
        </Card>
      )}
      {files.map((f) => (
        <Card key={f.id} title={f.path ? `${f.path}/${f.name}` : f.name}
          actions={
            <>
              <Button variant="ghost" onClick={() => download(f)}>{t('common.download')}</Button>
              <Button variant="ghost" onClick={() => showVersions(f)}>{t('files.versions')}</Button>
              <Button variant="danger" onClick={async () => { await api(`/files/${f.id}`, { method: 'DELETE' }); load(); }}>{t('common.delete')}</Button>
            </>
          }
        >
          <div style={{ fontSize: 12, color: '#6b7280' }}>{(f.size / 1024).toFixed(1)} KB · {f.mime || '—'} · v{f.version}</div>
        </Card>
      ))}
    </div>
  );
}
