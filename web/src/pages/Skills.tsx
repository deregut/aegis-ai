import { useEffect, useState } from 'react';
import { api, apiText } from '../api/client';
import { t } from '../i18n';
import { Button, Input, Card, Textarea } from '../components/ui';

interface Skill { name: string; description: string }
const template = (name: string, description: string) => `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n\n# ${name}\n\nInstructions for the agent…\n`;

export default function SkillsPage() {
  const [list, setList] = useState<Skill[]>([]);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [editing, setEditing] = useState<{ name: string; md: string } | null>(null);
  const [err, setErr] = useState('');

  const load = () => api<Skill[]>('/skills').then(setList).catch(() => {});
  useEffect(() => { load(); }, []);

  const create = async () => {
    if (!name) return;
    setErr('');
    try {
      await api('/skills', { method: 'POST', body: JSON.stringify({ name, skillMd: template(name, description) }) });
      setName('');
      setDescription('');
      load();
    } catch (e: any) {
      setErr(e.message);
    }
  };
  const open = async (s: Skill) => setEditing({ name: s.name, md: await apiText(`/skills/${encodeURIComponent(s.name)}/SKILL.md`) });
  const save = async () => {
    if (!editing) return;
    try {
      await api('/skills', { method: 'PUT', body: JSON.stringify({ name: editing.name, skillMd: editing.md }) });
      setEditing(null);
      load();
    } catch (e: any) {
      setErr(e.message);
    }
  };

  return (
    <div>
      <h2 style={{ marginTop: 0 }}>{t('nav.skills')}</h2>
      <Card title="New skill">
        <div style={{ display: 'grid', gap: 10 }}>
          <Input placeholder="skill-name (lowercase, digits, . _ -)" value={name} onChange={(e) => setName(e.target.value.toLowerCase())} />
          <Input placeholder="description" value={description} onChange={(e) => setDescription(e.target.value)} />
          <Button onClick={create}>{t('common.add')}</Button>
        </div>
      </Card>
      {err && <div style={{ color: '#f87171', marginBottom: 8 }}>{err}</div>}
      {editing && (
        <Card title={`${editing.name} / SKILL.md`} actions={<><Button onClick={save}>{t('common.save')}</Button><Button variant="ghost" onClick={() => setEditing(null)}>{t('common.cancel')}</Button></>}>
          <Textarea value={editing.md} onChange={(e) => setEditing({ ...editing, md: e.target.value })} style={{ minHeight: 320, fontFamily: 'ui-monospace, monospace' }} />
        </Card>
      )}
      {list.map((s) => (
        <Card key={s.name} title={s.name}
          actions={
            <>
              <Button variant="ghost" onClick={() => open(s)}>{t('skills.skillMd')}</Button>
              <Button variant="danger" onClick={async () => { if (confirm(`Delete skill "${s.name}"?`)) { await api(`/skills/${encodeURIComponent(s.name)}`, { method: 'DELETE' }); load(); } }}>{t('common.delete')}</Button>
            </>
          }
        >
          <div style={{ fontSize: 13, color: '#9ca3af' }}>{s.description}</div>
        </Card>
      ))}
    </div>
  );
}
