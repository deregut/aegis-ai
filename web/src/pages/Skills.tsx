import { useEffect, useState } from 'react';
import { api } from '../api/client';
import { t } from '../i18n';
import { Button, Input, Card } from '../components/ui';

interface Skill { name: string; description: string; }

export default function SkillsPage() {
  const [list, setList] = useState<Skill[]>([]);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');

  const load = () => api<Skill[]>('/skills').then(setList).catch(() => {});
  useEffect(() => { load(); }, []);

  const create = async () => {
    if (!name) return;
    await api('/skills', { method: 'POST', body: JSON.stringify({ name, description }) });
    setName(''); setDescription(''); load();
  };

  return (
    <div>
      <h2 style={{ marginTop: 0 }}>{t('nav.skills')}</h2>
      <Card title="New skill">
        <div style={{ display: 'grid', gap: 10 }}>
          <Input placeholder="skill name" value={name} onChange={(e) => setName(e.target.value)} />
          <Input placeholder="description" value={description} onChange={(e) => setDescription(e.target.value)} />
          <Button onClick={create}>{t('common.add')}</Button>
        </div>
      </Card>
      {list.map((s) => (
        <Card key={s.name} title={s.name}
          actions={
            <>
              <Button variant="ghost" onClick={() => api(`/skills/${s.name}/SKILL.md`)}>{t('skills.skillMd')}</Button>
              <Button variant="danger" onClick={async () => { await api(`/skills/${s.name}`, { method: 'DELETE' }); load(); }}>{t('common.delete')}</Button>
            </>
          }
        >
          <div style={{ fontSize: 13, color: '#9ca3af' }}>{s.description}</div>
        </Card>
      ))}
    </div>
  );
}
