import { useEffect, useState } from 'react';
import { api } from '../api/client';
import { Button, Card, Input, Textarea } from './ui';

interface Prompt { title: string; text: string }

/** Saved prompts; type "/" in the chat box to insert one. */
export default function PromptLibrary() {
  const [list, setList] = useState<Prompt[]>([]);
  const [msg, setMsg] = useState('');
  useEffect(() => {
    api<Record<string, unknown>>('/settings').then((s) => setList(Array.isArray(s.prompts) ? (s.prompts as Prompt[]) : [])).catch(() => {});
  }, []);
  const save = async () => {
    const clean = list.map((p) => ({ title: p.title.trim().replace(/\s+/g, '-'), text: p.text })).filter((p) => p.title && p.text.trim());
    const titles = new Set<string>();
    for (const p of clean) {
      if (titles.has(p.title)) return setMsg(`Two prompts are named "${p.title}".`);
      titles.add(p.title);
    }
    try {
      await api('/settings', { method: 'PUT', body: JSON.stringify({ prompts: clean }) });
      setList(clean);
      setMsg('Saved.');
    } catch (e: any) {
      setMsg(e.message);
    }
  };
  const set = (i: number, k: keyof Prompt, v: string) => setList(list.map((p, j) => (j === i ? { ...p, [k]: v } : p)));
  return (
    <Card title="Prompt library" actions={<Button onClick={save}>Save</Button>}>
      <div style={{ fontSize: 13, color: '#94a3b8', marginBottom: 10 }}>Reusable prompts. In a chat, type <code>/</code> and part of the name to insert one.</div>
      {list.map((p, i) => (
        <div key={i} style={{ display: 'flex', gap: 8, marginBottom: 8, alignItems: 'flex-start', flexWrap: 'wrap' }}>
          <Input value={p.title} onChange={(e) => set(i, 'title', e.target.value)} placeholder="name, e.g. summarize" style={{ width: 180 }} />
          <Textarea value={p.text} onChange={(e) => set(i, 'text', e.target.value)} placeholder="Prompt text" rows={2} style={{ flex: '1 1 300px' }} />
          <Button variant="ghost" onClick={() => setList(list.filter((_, j) => j !== i))}>Remove</Button>
        </div>
      ))}
      <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
        <Button variant="ghost" onClick={() => setList([...list, { title: '', text: '' }])}>+ Add prompt</Button>
        {msg && <span style={{ fontSize: 13, color: msg === 'Saved.' ? '#4ade80' : '#f87171' }}>{msg}</span>}
      </div>
    </Card>
  );
}
