import { useEffect, useState } from 'react';
import { api } from '../api/client';
import { t } from '../i18n';
import { Button, Input, Card, Select, PageHeader, Empty } from '../components/ui';

interface Mem { id: string; content: string; scope: string; projectId?: string | null; conversationId?: string | null; hasEmbedding?: boolean; createdAt?: string }

export default function MemoryPage() {
  const [items, setItems] = useState<Mem[]>([]);
  const [projects, setProjects] = useState<{ id: string; name: string }[]>([]);
  const [scope, setScope] = useState('global');
  const [projectId, setProjectId] = useState('');
  const [content, setContent] = useState('');
  const [err, setErr] = useState('');

  const load = () => api<Mem[]>(`/memories?scope=${scope}${scope === 'project' && projectId ? `&projectId=${projectId}` : ''}`).then(setItems).catch(() => {});
  useEffect(() => { api('/projects').then(setProjects).catch(() => {}); }, []);
  useEffect(() => { load(); }, [scope, projectId]);

  const add = async () => {
    if (!content) return;
    setErr('');
    try {
      await api('/memories', { method: 'POST', body: JSON.stringify({ content, scope, projectId: scope === 'project' ? projectId || null : null }) });
      setContent('');
      load();
    } catch (e: any) {
      setErr(e.message);
    }
  };

  return (
    <div>
      <PageHeader title={t('nav.memory')}>
        Facts the assistant remembers between chats. Global memories apply everywhere, project memories only inside that project, and conversation memories are saved by the assistant inside a single chat. Relevant memories are added to each chat automatically.
      </PageHeader>
      <div style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
        <Select value={scope} onChange={(e) => setScope(e.target.value)} style={{ width: 180 }}>
          <option value="global">{t('memory.global')}</option>
          <option value="project">{t('memory.project')}</option>
          <option value="conversation">{t('memory.conversation')}</option>
        </Select>
        {scope === 'project' && (
          <Select value={projectId} onChange={(e) => setProjectId(e.target.value)} style={{ width: 200 }}>
            <option value="">— choose project —</option>
            {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </Select>
        )}
      </div>
      {scope !== 'conversation' && (
        <div style={{ display: 'flex', gap: 8, marginBottom: 16 }}>
          <Input placeholder="memory…" value={content} onChange={(e) => setContent(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && add()} />
          <Button onClick={add} disabled={scope === 'project' && !projectId}>{t('common.add')}</Button>
        </div>
      )}
      {err && <div style={{ color: 'var(--danger)', marginBottom: 8 }}>{err}</div>}
      {scope === 'conversation' && <div style={{ fontSize: 13, color: 'var(--faint)', marginBottom: 12 }}>Conversation memories are written by the assistant during a chat; you can review and delete them here.</div>}
      {!items.length && <Empty>{scope === 'project' && !projectId ? 'Choose a project to see its memories.' : 'Nothing remembered here yet. Add a fact above, or tell the assistant "remember that…" in a chat.'}</Empty>}
      {items.map((m) => (
        <Card key={m.id} actions={<Button variant="danger" onClick={async () => { if (confirm('Delete this memory?')) { await api(`/memories/${m.id}`, { method: 'DELETE' }); load(); } }}>{t('common.delete')}</Button>}>
          <div style={{ fontSize: 14, color: 'var(--text)' }}>{m.content}</div>
          <div style={{ fontSize: 11, color: 'var(--faint)', marginTop: 4 }}>
            {m.scope}{m.projectId ? ` · ${projects.find((p) => p.id === m.projectId)?.name ?? m.projectId}` : ''}{m.hasEmbedding === false ? ' · no embedding (not searchable by meaning yet)' : ''}
          </div>
        </Card>
      ))}
    </div>
  );
}
