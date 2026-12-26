import { useEffect, useState } from 'react';
import { api } from '../api/client';
import { t } from '../i18n';
import { Button, Input, Card, Select, Textarea } from '../components/ui';

interface KB { id: string; name: string; projectId?: string | null; chunkCount?: number }
interface QResult { chunk: { content: string; score?: number }; source?: string }

const TEXT_TYPES = /\.(txt|md|markdown|csv|json|html?|xml|ya?ml|log|ts|js|py|go|rs|java|sql)$/i;

export default function KnPage() {
  const [list, setList] = useState<KB[]>([]);
  const [projects, setProjects] = useState<{ id: string; name: string }[]>([]);
  const [name, setName] = useState('');
  const [projectId, setProjectId] = useState('');
  const [ingestFor, setIngestFor] = useState<KB | null>(null);
  const [sourceName, setSourceName] = useState('');
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [query, setQuery] = useState('');
  const [qKb, setQKb] = useState('');
  const [results, setResults] = useState<QResult[]>([]);

  const load = () => api<KB[]>('/kb').then((r) => { setList(r); if (!qKb && r[0]) setQKb(r[0].id); }).catch(() => {});
  useEffect(() => { load(); api('/projects').then(setProjects).catch(() => {}); }, []);

  const create = async () => {
    if (!name) return;
    await api('/kb', { method: 'POST', body: JSON.stringify({ name, projectId: projectId || null }) });
    setName('');
    load();
  };

  const readFiles = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = [...(e.target.files ?? [])].filter((f) => TEXT_TYPES.test(f.name));
    e.target.value = '';
    if (!files.length) { setMsg('Only text files can be ingested in the browser (txt, md, csv, json, html, code).'); return; }
    const parts = await Promise.all(files.map(async (f) => ({ name: f.name, text: await f.text() })));
    setSourceName(parts.map((p) => p.name).join(', '));
    setText(parts.map((p) => p.text).join('\n\n'));
  };

  const ingest = async () => {
    if (!ingestFor || !text.trim()) return;
    setBusy(true);
    setMsg('');
    try {
      const r = await api<{ ingested: number; embedded: boolean; warning?: string }>(`/kb/${ingestFor.id}/ingest`, { method: 'POST', body: JSON.stringify({ sourceName: sourceName || 'pasted text', text }) });
      setMsg(`Ingested ${r.ingested} chunks${r.embedded ? ' with embeddings' : ''}.${r.warning ? ' ' + r.warning : ''}`);
      setText('');
      setSourceName('');
      load();
    } catch (e: any) {
      setMsg(e.message);
    } finally {
      setBusy(false);
    }
  };

  const doSearch = async () => {
    if (!qKb || !query.trim()) return;
    setBusy(true);
    try {
      setResults(await api<QResult[]>(`/kb/search?query=${encodeURIComponent(query)}&kbId=${qKb}`));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <h2 style={{ marginTop: 0 }}>{t('nav.kb')}</h2>
      <Card>
        <div style={{ display: 'flex', gap: 8 }}>
          <Input placeholder={t('kb.new')} value={name} onChange={(e) => setName(e.target.value)} />
          <Select value={projectId} onChange={(e) => setProjectId(e.target.value)} style={{ width: 200 }}>
            <option value="">No project</option>
            {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </Select>
          <Button onClick={create}>{t('common.add')}</Button>
        </div>
      </Card>
      {ingestFor && (
        <Card title={`${t('kb.ingest')}: ${ingestFor.name}`} actions={<Button variant="ghost" onClick={() => setIngestFor(null)}>{t('common.cancel')}</Button>}>
          <div style={{ display: 'grid', gap: 8 }}>
            <input type="file" multiple onChange={readFiles} style={{ color: '#9ca3af' }} />
            <Input placeholder="source name" value={sourceName} onChange={(e) => setSourceName(e.target.value)} />
            <Textarea placeholder="…or paste text here" value={text} onChange={(e) => setText(e.target.value)} style={{ minHeight: 160 }} />
            <Button onClick={ingest} disabled={busy || !text.trim()}>{busy ? t('common.loading') : t('kb.ingest')}</Button>
          </div>
        </Card>
      )}
      {msg && <div style={{ color: '#a5b4fc', marginBottom: 8, fontSize: 13 }}>{msg}</div>}
      {list.map((k) => (
        <Card key={k.id} title={k.name}
          actions={
            <>
              <Button variant="ghost" onClick={() => { setIngestFor(k); setMsg(''); }}>{t('kb.ingest')}</Button>
              <Button variant="danger" onClick={async () => { if (confirm(`Delete "${k.name}" and all its chunks?`)) { await api(`/kb/${k.id}`, { method: 'DELETE' }); load(); } }}>{t('common.delete')}</Button>
            </>
          }
        >
          <div style={{ fontSize: 12, color: '#6b7280' }}>{k.chunkCount ?? 0} chunks{k.projectId ? ` · ${projects.find((p) => p.id === k.projectId)?.name ?? ''}` : ''}</div>
        </Card>
      ))}
      <Card title="Search">
        <div style={{ display: 'flex', gap: 8 }}>
          <Input placeholder="query" value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && doSearch()} />
          <Select value={qKb} onChange={(e) => setQKb(e.target.value)} style={{ width: 200 }}>
            {list.map((k) => <option key={k.id} value={k.id}>{k.name}</option>)}
          </Select>
          <Button onClick={doSearch} disabled={busy || !qKb}>{busy ? t('common.loading') : t('common.search')}</Button>
        </div>
        {results.map((r, i) => (
          <div key={i} style={{ border: '1px solid #1f2937', borderRadius: 8, padding: 10, marginTop: 8, fontSize: 13 }}>
            <div style={{ color: '#9ca3af', marginBottom: 4 }}>{r.source ?? 'KB'} · score {r.chunk.score?.toFixed(3)}</div>
            <div style={{ color: '#d1d5db', whiteSpace: 'pre-wrap' }}>{r.chunk.content}</div>
          </div>
        ))}
      </Card>
    </div>
  );
}
