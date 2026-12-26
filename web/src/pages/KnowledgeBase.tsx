import { useEffect, useState } from 'react';
import { api } from '../api/client';
import { t } from '../i18n';
import { Button, Input, Card } from '../components/ui';

interface KB { id: string; name: string; chunkCount?: number; }
interface QResult { chunk: { content: string; score?: number; }; source?: string; }

export default function KnPage() {
  const [list, setList] = useState<KB[]>([]);
  const [searching, setSearching] = useState(false);
  const [name, setName] = useState('');
  const [query, setQuery] = useState('');
  const [qKb, setQKb] = useState('');
  const [results, setResults] = useState<QResult[]>([]);

  const load = () => api<KB[]>('/kb').then(setList).catch(() => {});
  useEffect(() => { load(); }, []);

  const create = async () => { if (!name) return; await api('/kb', { method: 'POST', body: JSON.stringify({ name }) }); setName(''); load(); };

  const doSearch = async () => {
    setSearching(true);
    try {
      const r = await api<QResult[]>(`/kb/search?query=${encodeURIComponent(query)}&kbId=${qKb || ''}`);
      setResults(r);
    } finally { setSearching(false); }
  };

  return (
    <div>
      <h2 style={{ marginTop: 0 }}>{t('nav.kb')}</h2>
      <Card>
        <div style={{ display: 'flex', gap: 8 }}>
          <Input placeholder={t('kb.new')} value={name} onChange={(e) => setName(e.target.value)} />
          <Button onClick={create}>{t('common.add')}</Button>
        </div>
      </Card>
      {list.map((k) => (
        <Card key={k.id} title={k.name}
          actions={
            <>
              <Button variant="ghost" onClick={() => alert(t('kb.ingest') + ' — ' + k.name)}>{t('kb.ingest')}</Button>
              <Button variant="danger" onClick={async () => { await api(`/kb/${k.id}`, { method: 'DELETE' }); load(); }}>{t('common.delete')}</Button>
            </>
          }
        >
          <div style={{ fontSize: 12, color: '#6b7280' }}>{k.chunkCount ?? 0} chunks</div>
        </Card>
      ))}
      <Card title="Search">
        <div style={{ display: 'flex', gap: 8 }}>
          <Input placeholder="query" value={query} onChange={(e) => setQuery(e.target.value)} />
          <select value={qKb} onChange={(e) => setQKb(e.target.value)} style={{ background: '#111827', border: '1px solid #1f2937', borderRadius: 8, padding: 8, color: '#e5e7eb' }}>
            <option value="">All</option>
            {list.map((k) => <option key={k.id} value={k.id}>{k.name}</option>)}
          </select>
          <Button onClick={doSearch} disabled={searching}>{searching ? t('common.loading') : t('common.search')}</Button>
        </div>
        {results.map((r, i) => (
          <div key={i} style={{ border: '1px solid #1f2937', borderRadius: 8, padding: 10, marginTop: 8, fontSize: 13 }}>
            <div style={{ color: '#9ca3af', marginBottom: 4 }}>{r.source ?? 'KB'} · score {r.chunk.score?.toFixed(3)}</div>
            <div style={{ color: '#d1d5db' }}>{r.chunk.content}</div>
          </div>
        ))}
      </Card>
    </div>
  );
}
