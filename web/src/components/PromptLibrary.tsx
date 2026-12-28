import { useEffect, useState } from 'react';
import { api } from '../api/client';
import { t } from '../i18n';
import { Button, Input, Textarea } from './ui';

export interface SavedPrompt { id: string; title: string; content: string }

/**
 * Reusable prompts: insert one into the message box, save the message box as a
 * new prompt, edit or delete saved ones.
 */
export default function PromptLibrary({ current, onInsert, onClose }: { current: string; onInsert: (text: string) => void; onClose: () => void }) {
  const [list, setList] = useState<SavedPrompt[]>([]);
  const [editing, setEditing] = useState<{ id?: string; title: string; content: string } | null>(null);
  const [err, setErr] = useState('');

  const load = () => api<SavedPrompt[]>('/prompts').then(setList).catch((e) => setErr(e.message));
  useEffect(() => { load(); }, []);

  const save = async () => {
    if (!editing || !editing.title.trim() || !editing.content.trim()) return;
    setErr('');
    try {
      const body = JSON.stringify({ title: editing.title.trim(), content: editing.content });
      if (editing.id) await api(`/prompts/${editing.id}`, { method: 'PATCH', body });
      else await api('/prompts', { method: 'POST', body });
      setEditing(null);
      load();
    } catch (e: any) {
      setErr(e.message);
    }
  };
  const remove = async (p: SavedPrompt) => {
    if (!confirm(t('prompts.confirmDelete'))) return;
    await api(`/prompts/${p.id}`, { method: 'DELETE' }).catch((e) => setErr(e.message));
    load();
  };

  return (
    <div style={{ border: '1px solid var(--border)', background: 'var(--panel)', borderRadius: 12, padding: 10, marginBottom: 8, maxHeight: 360, overflowY: 'auto' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8, flexWrap: 'wrap' }}>
        <strong style={{ fontSize: 14, color: 'var(--text-strong)', flex: 1 }}>{t('prompts.title')}</strong>
        <Button variant="ghost" onClick={() => setEditing({ title: '', content: '' })} style={{ padding: '4px 10px', fontSize: 12 }}>+ {t('prompts.new')}</Button>
        <Button variant="ghost" disabled={!current.trim()} onClick={() => setEditing({ title: current.trim().split('\n')[0].slice(0, 60), content: current })} style={{ padding: '4px 10px', fontSize: 12 }}>
          {t('prompts.saveCurrent')}
        </Button>
        <button onClick={onClose} style={{ background: 'none', border: 'none', color: 'var(--faint)', cursor: 'pointer' }} title={t('common.close')} aria-label={t('common.close')}>✕</button>
      </div>
      {editing && (
        <div style={{ display: 'grid', gap: 6, marginBottom: 10 }}>
          <Input placeholder={t('prompts.name')} value={editing.title} onChange={(e) => setEditing({ ...editing, title: e.target.value })} />
          <Textarea placeholder={t('prompts.content')} value={editing.content} onChange={(e) => setEditing({ ...editing, content: e.target.value })} />
          <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
            <Button variant="ghost" onClick={() => setEditing(null)}>{t('common.cancel')}</Button>
            <Button onClick={save} disabled={!editing.title.trim() || !editing.content.trim()}>{t('common.save')}</Button>
          </div>
        </div>
      )}
      {err && <div style={{ color: 'var(--danger)', fontSize: 13, marginBottom: 6 }}>{err}</div>}
      {!list.length && !editing && <div style={{ fontSize: 13, color: 'var(--faint)' }}>{t('prompts.empty')}</div>}
      {list.map((p) => (
        <div key={p.id} style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '6px 4px', borderTop: '1px solid var(--border)' }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 13, color: 'var(--text)', fontWeight: 600 }}>{p.title}</div>
            <div style={{ fontSize: 12, color: 'var(--faint)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{p.content}</div>
          </div>
          <Button onClick={() => onInsert(p.content)} style={{ padding: '4px 10px', fontSize: 12 }}>{t('prompts.insert')}</Button>
          <button onClick={() => setEditing({ id: p.id, title: p.title, content: p.content })} style={linkBtn} title={t('chat.edit')}>✎</button>
          <button onClick={() => remove(p)} style={linkBtn} title={t('common.delete')}>✕</button>
        </div>
      ))}
    </div>
  );
}

const linkBtn: React.CSSProperties = { background: 'none', border: 'none', color: 'var(--faint)', cursor: 'pointer', padding: '2px 4px', fontSize: 13 };
