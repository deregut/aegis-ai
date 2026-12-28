import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api, apiDownload, uploadFile } from '../api/client';
import FilePreview from '../components/FilePreview';
import { Button, Card, Empty, PageHeader, Select } from '../components/ui';

interface F { id: string; name: string; path: string; mime?: string | null; size: number; version: number; createdAt?: string }
interface V { id: string; version: number; operation: string; size: number; createdAt: string }
interface Folder { id: string; name: string; path: string; parentId: string | null }

const fmtSize = (n: number) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);
const row: React.CSSProperties = { display: 'flex', alignItems: 'center', gap: 10, padding: '8px 4px', borderTop: '1px solid var(--border)', fontSize: 14, color: 'var(--text-2b)' };

export default function FilesPage() {
  const [search, setSearch] = useSearchParams();
  const space = search.get('project') ?? ''; // '' = General (files outside projects)
  const [projects, setProjects] = useState<{ id: string; name: string }[]>([]);
  const [files, setFiles] = useState<F[]>([]);
  const [folders, setFolders] = useState<Folder[]>([]);
  const [cwd, setCwd] = useState('');
  const [uploading, setUploading] = useState(false);
  const [err, setErr] = useState('');
  const [versions, setVersions] = useState<{ file: F; list: V[] } | null>(null);
  const [preview, setPreview] = useState<F | null>(null);
  const zip = (path = '') => apiDownload(`/files/archive?${new URLSearchParams({ ...(space ? { projectId: space } : {}), ...(path ? { path } : {}) })}`);

  const q = space ? `?projectId=${space}` : '';
  const load = () => {
    setErr('');
    api<F[]>(`/files${q}`).then(setFiles).catch((e) => setErr(e.message));
    api<Folder[]>(`/folders${q}`).then(setFolders).catch(() => {});
  };
  useEffect(() => { api<{ id: string; name: string }[]>('/projects').then(setProjects).catch(() => {}); }, []);
  useEffect(() => { setCwd(''); setVersions(null); load(); }, [space]);

  // Sub-folders of the current folder: explicit folders plus folders implied by file paths.
  const subfolders = useMemo(() => {
    const names = new Set<string>();
    const add = (p: string) => {
      if (!p) return;
      if (cwd && !p.startsWith(cwd + '/')) return;
      const rest = cwd ? p.slice(cwd.length + 1) : p;
      if (rest) names.add(rest.split('/')[0]);
    };
    folders.forEach((f) => add(f.path));
    files.forEach((f) => add(f.path));
    return [...names].sort((a, b) => a.localeCompare(b));
  }, [folders, files, cwd]);
  const here = files.filter((f) => f.path === cwd).sort((a, b) => a.name.localeCompare(b.name));
  const join = (name: string) => (cwd ? `${cwd}/${name}` : name);

  /** Make sure every folder along `path` exists as a folder row; returns the last one. */
  const ensureFolder = async (path: string): Promise<Folder | null> => {
    let parent = null as Folder | null;
    let acc = '';
    let known = [...folders];
    for (const seg of path.split('/').filter(Boolean)) {
      acc = acc ? `${acc}/${seg}` : seg;
      let f: Folder | undefined = known.find((x) => x.path === acc);
      if (!f) {
        const parentId: string | null = parent ? parent.id : null;
        f = await api<Folder>('/folders', { method: 'POST', body: JSON.stringify({ name: seg, projectId: space || null, parentId }) });
        known = [...known, f];
      }
      parent = f;
    }
    return parent;
  };

  const newFolder = async () => {
    const name = prompt('New folder name')?.trim();
    if (!name) return;
    if (name.includes('/')) return setErr('A folder name cannot contain "/".');
    try {
      await ensureFolder(join(name));
      load();
    } catch (e: any) {
      setErr(e.message);
    }
  };

  const upload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const list = [...(e.target.files ?? [])];
    e.target.value = '';
    if (!list.length) return;
    setUploading(true);
    setErr('');
    try {
      for (const f of list) await uploadFile(f, { projectId: space || null, path: cwd });
      load();
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setUploading(false);
    }
  };

  const folderRow = (name: string) => folders.find((f) => f.path === join(name));
  const renameFolder = async (name: string) => {
    const f = folderRow(name);
    const next = prompt('Rename folder', name)?.trim();
    if (!f || !next || next === name) return;
    try {
      await api(`/folders/${f.id}`, { method: 'PATCH', body: JSON.stringify({ name: next }) });
      load();
    } catch (e: any) {
      setErr(e.message);
    }
  };
  const deleteFolder = async (name: string) => {
    const f = folderRow(name);
    if (!f || !confirm(`Delete folder "${name}" and everything in it?`)) return;
    await api(`/folders/${f.id}`, { method: 'DELETE' }).catch((e) => setErr(e.message));
    load();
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

  const spaceName = space ? projects.find((p) => p.id === space)?.name ?? 'Project' : 'General';
  const crumbs = cwd ? cwd.split('/') : [];

  return (
    <div>
      <PageHeader title="Files">
        Each project has its own file space, and General holds files that belong to no project. In a chat, the assistant can only read and write the files of that chat's project (or General for chats outside projects). Every change keeps a version you can restore.
      </PageHeader>

      <div style={{ display: 'flex', gap: 8, marginBottom: 12, alignItems: 'center', flexWrap: 'wrap' }}>
        <Select value={space} onChange={(e) => setSearch(e.target.value ? { project: e.target.value } : {})} style={{ width: 240 }}>
          <option value="">General (no project)</option>
          {projects.map((p) => <option key={p.id} value={p.id}>Project: {p.name}</option>)}
        </Select>
        <Button variant="ghost" onClick={newFolder}>New folder</Button>
        <Button variant="ghost" onClick={() => zip(cwd)} disabled={!files.length}>{cwd ? 'Download folder (.zip)' : 'Download all (.zip)'}</Button>
        <label style={{ cursor: uploading ? 'wait' : 'pointer' }}>
          <span style={{ display: 'inline-block', background: '#3730a3', borderRadius: 8, padding: '8px 16px', fontSize: 14, color: '#fff' }}>{uploading ? 'Uploading…' : 'Upload files'}</span>
          <input type="file" multiple hidden onChange={upload} disabled={uploading} />
        </label>
      </div>

      <div style={{ fontSize: 14, color: 'var(--muted)', marginBottom: 8 }}>
        <span style={{ cursor: 'pointer', color: cwd ? 'var(--accent-text)' : 'var(--text)' }} onClick={() => setCwd('')}>{spaceName}</span>
        {crumbs.map((c, i) => (
          <span key={i}>
            {' / '}
            <span style={{ cursor: 'pointer', color: i < crumbs.length - 1 ? 'var(--accent-text)' : 'var(--text)' }} onClick={() => setCwd(crumbs.slice(0, i + 1).join('/'))}>{c}</span>
          </span>
        ))}
      </div>
      {err && <div style={{ color: 'var(--danger)', marginBottom: 8, fontSize: 13 }}>{err}</div>}
      {preview && <FilePreview file={preview} onClose={() => setPreview(null)} onDownload={() => download(preview)} />}

      {versions && (
        <Card title={`Versions of ${versions.file.name}`} actions={<Button variant="ghost" onClick={() => setVersions(null)}>Close</Button>}>
          {versions.list.map((v) => (
            <div key={v.id} style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 13, color: 'var(--text-2)', marginBottom: 6 }}>
              <span style={{ width: 60 }}>v{v.version}</span>
              <span style={{ width: 90 }}>{v.operation}</span>
              <span style={{ width: 90 }}>{fmtSize(v.size)}</span>
              <span style={{ flex: 1 }}>{new Date(v.createdAt).toLocaleString()}</span>
              {v.operation !== 'delete' && <Button variant="ghost" onClick={() => download(versions.file, v.version)}>Download</Button>}
              {v.operation !== 'delete' && v.version !== versions.file.version && <Button variant="ghost" onClick={() => restore(versions.file, v.version)}>Restore</Button>}
            </div>
          ))}
        </Card>
      )}

      {!subfolders.length && !here.length ? (
        <Empty>{cwd ? 'This folder is empty.' : `No files in ${spaceName} yet.`} Upload files here, or ask the assistant in a {space ? 'chat in this project' : 'chat without a project'} to write one.</Empty>
      ) : (
        <div style={{ border: '1px solid var(--border)', borderRadius: 12, background: 'var(--panel)', padding: '4px 12px' }}>
          {cwd && (
            <div style={{ ...row, borderTop: 0, cursor: 'pointer', color: 'var(--accent-text)' }} onClick={() => setCwd(cwd.includes('/') ? cwd.slice(0, cwd.lastIndexOf('/')) : '')}>↑ ..</div>
          )}
          {subfolders.map((name, i) => (
            <div key={`d-${name}`} style={{ ...row, borderTop: i === 0 && !cwd ? 0 : row.borderTop }}>
              <span style={{ flex: 1, cursor: 'pointer' }} onClick={() => setCwd(join(name))}>📁 {name}</span>
              <Button variant="ghost" onClick={() => zip(join(name))}>Zip</Button>
              {folderRow(name) && <Button variant="ghost" onClick={() => renameFolder(name)}>Rename</Button>}
              {folderRow(name) && <Button variant="danger" onClick={() => deleteFolder(name)}>Delete</Button>}
            </div>
          ))}
          {here.map((f, i) => (
            <div key={f.id} style={{ ...row, flexWrap: 'wrap', borderTop: i === 0 && !subfolders.length && !cwd ? 0 : row.borderTop }}>
              <span onClick={() => setPreview(f)} title="Preview" style={{ flex: '1 1 200px', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', cursor: 'pointer', color: 'var(--text)' }}>📄 {f.name}</span>
              <span style={{ fontSize: 12, color: 'var(--faint)', width: 80, textAlign: 'right' }}>{fmtSize(f.size)}</span>
              <span style={{ fontSize: 12, color: 'var(--faint)', width: 36 }}>v{f.version}</span>
              <Button variant="ghost" onClick={() => setPreview(f)}>Preview</Button>
              <Button variant="ghost" onClick={() => download(f)}>Download</Button>
              <Button variant="ghost" onClick={() => showVersions(f)}>Versions</Button>
              <Button variant="danger" onClick={async () => { if (confirm(`Delete "${f.name}"?`)) { await api(`/files/${f.id}`, { method: 'DELETE' }); load(); } }}>Delete</Button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
