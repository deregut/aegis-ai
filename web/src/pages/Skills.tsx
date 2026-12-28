import { useEffect, useState } from 'react';
import { api } from '../api/client';
import { Button, Card, Empty, Input, PageHeader, Textarea } from '../components/ui';
import { useChatModels } from '../components/ModelSelect';

interface Skill { name: string; description: string; agentIds?: string[]; models?: string[] }
interface Agent { id: string; name: string }
interface Form { name: string; description: string; body: string; agentIds: string[]; models: string[]; raw: string; rawMode: boolean }

// Agent Skills format: lowercase letters, digits, single hyphens; 1-64 chars.
const NAME_RE = /^(?=.{1,64}$)[a-z0-9]+(-[a-z0-9]+)*$/;
const DESC_MAX = 1024;
const blank: Form = { name: '', description: '', body: '', agentIds: [], models: [], raw: '', rawMode: false };

/** YAML-safe scalar for the front matter. */
const yamlStr = (s: string) => (/^[\w .,()/'-]*$/.test(s) && !/^[\s'-]/.test(s) ? s : JSON.stringify(s));
const buildMd = (f: Form) => `---\nname: ${f.name}\ndescription: ${yamlStr(f.description.trim())}\n---\n\n${f.body.trim()}\n`;

function parseMd(md: string): { name: string; description: string; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(md);
  const fm = m ? m[1] : '';
  const field = (k: string) => {
    const r = new RegExp(`^${k}:\\s*(.+)$`, 'm').exec(fm);
    if (!r) return '';
    const v = r[1].trim();
    if (v.startsWith('"')) {
      try { return JSON.parse(v); } catch { /* fall through */ }
    }
    return v.replace(/^(['"])(.*)\1$/, '$2');
  };
  return { name: field('name'), description: field('description'), body: (m ? m[2] : md).trim() };
}

function nameProblem(n: string) {
  if (!n) return 'Required.';
  if (!NAME_RE.test(n)) return 'Use lowercase letters, digits and single hyphens, e.g. pdf-report (max 64).';
  return '';
}

export default function SkillsPage() {
  const [list, setList] = useState<Skill[]>([]);
  const [agents, setAgents] = useState<Agent[]>([]);
  const models = useChatModels();
  const [editing, setEditing] = useState<null | 'new' | string>(null);
  const [form, setForm] = useState<Form>(blank);
  const [err, setErr] = useState('');

  const load = () => api<Skill[]>('/skills').then(setList).catch(() => {});
  useEffect(() => {
    load();
    api<{ items: Agent[] }>('/agents').then((r) => setAgents(r.items)).catch(() => {});
  }, []);

  const open = async (name?: string) => {
    setErr('');
    if (!name) {
      setForm(blank);
      setEditing('new');
      return;
    }
    const s = await api<{ name: string; skillMd: string; agentIds: string[]; models: string[] }>(`/skills/${encodeURIComponent(name)}`);
    const p = parseMd(s.skillMd);
    setForm({ name: s.name, description: p.description, body: p.body, agentIds: s.agentIds ?? [], models: s.models ?? [], raw: s.skillMd, rawMode: false });
    setEditing(name);
  };

  const importFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (!f) return;
    const p = parseMd(await f.text());
    setForm({ ...blank, name: p.name.toLowerCase(), description: p.description, body: p.body });
    setEditing('new');
  };

  const save = async () => {
    setErr('');
    let md = form.rawMode ? form.raw : buildMd(form);
    const p = parseMd(md);
    const name = form.rawMode ? p.name : form.name;
    const problem = nameProblem(name);
    if (problem) return setErr(`Name: ${problem}`);
    if (!p.description) return setErr('Description is required: say what the skill does and when to use it.');
    if (p.description.length > DESC_MAX) return setErr(`Description is longer than ${DESC_MAX} characters.`);
    if (!p.body) return setErr('Write the instructions.');
    if (editing !== 'new' && name !== editing) return setErr('The name of an existing skill cannot change. Create a new skill instead.');
    if (form.rawMode) md = md.trimEnd() + '\n';
    try {
      await api('/skills', { method: editing === 'new' ? 'POST' : 'PUT', body: JSON.stringify({ name, skillMd: md, agentIds: form.agentIds, models: form.models }) });
      setEditing(null);
      load();
    } catch (e: any) {
      setErr(e.message);
    }
  };

  const toggle = (key: 'agentIds' | 'models', v: string) =>
    setForm((f) => ({ ...f, [key]: f[key].includes(v) ? f[key].filter((x) => x !== v) : [...f[key], v] }));
  const agentName = (id: string) => agents.find((a) => a.id === id)?.name ?? 'deleted agent';
  const scopeText = (s: Skill) =>
    `${s.agentIds?.length ? `agents: ${s.agentIds.map(agentName).join(', ')}` : 'all agents'} · ${s.models?.length ? `models: ${s.models.join(', ')}` : 'any model'}`;

  return (
    <div>
      <PageHeader
        title="Skills"
        actions={
          !editing && (
            <>
              <label style={{ cursor: 'pointer' }}>
                <span style={{ display: 'inline-block', border: '1px solid var(--border)', borderRadius: 8, padding: '8px 16px', fontSize: 14, color: 'var(--text-2)' }}>Import SKILL.md</span>
                <input type="file" accept=".md,text/markdown" hidden onChange={importFile} />
              </label>
              <Button onClick={() => open()}>New skill</Button>
            </>
          )
        }
      >
        Skills are reusable instructions in the Agent Skills format (a SKILL.md file). The assistant sees each skill's name and description and loads the full instructions when a task matches. You can limit a skill to certain agents or models.
      </PageHeader>

      {editing && (
        <Card title={editing === 'new' ? 'New skill' : `Edit ${editing}`}>
          <div style={{ display: 'grid', gap: 12, maxWidth: 860 }}>
            <label style={{ fontSize: 13, color: 'var(--muted)', display: 'flex', gap: 6, alignItems: 'center' }}>
              <input
                type="checkbox"
                checked={form.rawMode}
                onChange={(e) => setForm((f) => (e.target.checked ? { ...f, rawMode: true, raw: buildMd(f) } : { ...f, rawMode: false, ...(() => { const p = parseMd(f.raw); return { name: editing === 'new' ? p.name : f.name, description: p.description, body: p.body }; })() }))}
              />
              Edit raw SKILL.md
            </label>
            {form.rawMode ? (
              <Textarea value={form.raw} onChange={(e) => setForm({ ...form, raw: e.target.value })} style={{ minHeight: 360, fontFamily: 'ui-monospace, monospace' }} />
            ) : (
              <>
                <label style={lbl}>
                  Name
                  <Input placeholder="e.g. weekly-report" value={form.name} disabled={editing !== 'new'} onChange={(e) => setForm({ ...form, name: e.target.value.toLowerCase().replace(/[\s_]+/g, '-') })} />
                  {form.name && nameProblem(form.name) && <span style={{ color: 'var(--danger)' }}>{nameProblem(form.name)}</span>}
                </label>
                <label style={lbl}>
                  Description <span style={{ color: 'var(--faint)' }}>({form.description.length}/{DESC_MAX}) — what it does and when to use it; this is what the assistant reads to decide</span>
                  <Textarea value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} style={{ minHeight: 60 }} placeholder="Writes the weekly status report from this week's chats and files. Use when asked for a weekly report or summary." />
                </label>
                <label style={lbl}>
                  Instructions (Markdown)
                  <Textarea value={form.body} onChange={(e) => setForm({ ...form, body: e.target.value })} style={{ minHeight: 240, fontFamily: 'ui-monospace, monospace' }} placeholder={'# Weekly report\n\n1. …\n2. …'} />
                </label>
              </>
            )}

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
              <div style={box}>
                <div style={{ fontSize: 13, color: 'var(--text)', marginBottom: 6 }}>Agents {form.agentIds.length ? `(${form.agentIds.length} selected)` : '— all agents and the default assistant'}</div>
                {agents.length ? (
                  agents.map((a) => (
                    <label key={a.id} style={chk}>
                      <input type="checkbox" checked={form.agentIds.includes(a.id)} onChange={() => toggle('agentIds', a.id)} /> {a.name}
                    </label>
                  ))
                ) : (
                  <div style={{ fontSize: 12, color: 'var(--faint)' }}>No agents yet — the skill is available to the default assistant.</div>
                )}
                {form.agentIds.length > 0 && <div style={{ fontSize: 12, color: 'var(--faint)', marginTop: 4 }}>Only the ticked agents can use it (not the default assistant).</div>}
              </div>
              <div style={box}>
                <div style={{ fontSize: 13, color: 'var(--text)', marginBottom: 6 }}>Models {form.models.length ? `(${form.models.length} selected)` : '— any model'}</div>
                {models.length ? (
                  models.map((m) => (
                    <label key={m} style={chk}>
                      <input type="checkbox" checked={form.models.includes(m)} onChange={() => toggle('models', m)} /> {m}
                    </label>
                  ))
                ) : (
                  <div style={{ fontSize: 12, color: 'var(--faint)' }}>No chat models configured yet.</div>
                )}
                {form.models.filter((m) => !models.includes(m)).map((m) => (
                  <label key={m} style={chk}>
                    <input type="checkbox" checked onChange={() => toggle('models', m)} /> {m} (not configured)
                  </label>
                ))}
              </div>
            </div>

            {err && <div style={{ color: 'var(--danger)', fontSize: 13 }}>{err}</div>}
            <div style={{ display: 'flex', gap: 8 }}>
              <Button onClick={save}>Save skill</Button>
              <Button variant="ghost" onClick={() => setEditing(null)}>Cancel</Button>
            </div>
          </div>
        </Card>
      )}

      {!list.length && !editing && <Empty>No skills yet. Create one, or import an existing SKILL.md.</Empty>}
      {list.map((s) => (
        <Card
          key={s.name}
          title={s.name}
          actions={
            <>
              <Button variant="ghost" onClick={() => open(s.name)} disabled={!!editing}>Edit</Button>
              <Button variant="danger" onClick={async () => { if (confirm(`Delete skill "${s.name}"?`)) { await api(`/skills/${encodeURIComponent(s.name)}`, { method: 'DELETE' }); load(); } }}>Delete</Button>
            </>
          }
        >
          <div style={{ fontSize: 13, color: 'var(--muted)' }}>{s.description || 'No description.'}</div>
          <div style={{ fontSize: 12, color: 'var(--faint)', marginTop: 6 }}>{scopeText(s)}</div>
        </Card>
      ))}
    </div>
  );
}

const lbl: React.CSSProperties = { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 13, color: 'var(--muted)' };
const box: React.CSSProperties = { border: '1px solid var(--border)', borderRadius: 8, padding: 10, maxHeight: 220, overflowY: 'auto' };
const chk: React.CSSProperties = { display: 'flex', gap: 6, alignItems: 'center', fontSize: 13, color: 'var(--text-2)', padding: '2px 0' };
