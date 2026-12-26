import { useEffect, useState } from 'react';
import { api } from '../api/client';
import { t } from '../i18n';
import { Button, Card, Input, Select } from '../components/ui';

type Kind = 'chat' | 'embedding' | 'rerank';
interface Provider { id: string; provider: string; name: string; model: string; baseUrl?: string; vaultSecret?: string; dim?: number; enabled: boolean }
interface Secret { id: string; name: string; allowedDomains: string[] }

const PROVIDERS: Record<Kind, string[]> = {
  chat: ['openai', 'anthropic', 'gemini', 'custom'],
  embedding: ['openai', 'cohere', 'voyage', 'jina', 'custom'],
  rerank: ['cohere', 'jina', 'custom'],
};
const HINT: Record<Kind, string> = {
  chat: 'Base URL is optional for OpenAI/Anthropic/Gemini. "custom" = any OpenAI-compatible endpoint (e.g. https://relay.example.com/v1).',
  embedding: 'The first enabled provider is used for memories and knowledge bases.',
  rerank: 'Optional: re-orders knowledge-base search results.',
};

function ProviderEditor({ kind, secrets }: { kind: Kind; secrets: Secret[] }) {
  const [list, setList] = useState<Provider[]>([]);
  const [msg, setMsg] = useState('');
  const [models, setModels] = useState<Record<string, string[]>>({});
  useEffect(() => { api<Provider[]>(`/providers/${kind}`).then(setList).catch(() => {}); }, [kind]);

  const update = (i: number, patch: Partial<Provider>) => setList((l) => l.map((p, j) => (j === i ? { ...p, ...patch } : p)));
  const add = () => setList((l) => [...l, { id: `${kind}-${Date.now().toString(36)}`, provider: PROVIDERS[kind][0], name: '', model: '', enabled: true }]);
  const save = async () => {
    setMsg('');
    try {
      await api(`/providers/${kind}`, { method: 'PUT', body: JSON.stringify({ list: list.map((p) => ({ ...p, baseUrl: p.baseUrl || undefined, vaultSecret: p.vaultSecret || undefined, dim: p.dim ? Number(p.dim) : undefined })) }) });
      setMsg('Saved.');
    } catch (e: any) {
      setMsg(e.message);
    }
  };
  const fetchModels = async (p: Provider) => {
    const r = await api<{ models: { id: string }[] }>(`/providers/${kind}/models`, { method: 'POST', body: JSON.stringify({ provider: p }) }).catch(() => ({ models: [] }));
    setModels((m) => ({ ...m, [p.id]: r.models.map((x) => x.id) }));
  };

  return (
    <Card title={`${kind} providers`} actions={<><Button variant="ghost" onClick={add}>{t('common.add')}</Button><Button onClick={save}>{t('common.save')}</Button></>}>
      <div style={{ fontSize: 12, color: '#6b7280', marginBottom: 8 }}>{HINT[kind]}</div>
      {list.map((p, i) => (
        <div key={p.id} style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', borderTop: '1px solid #1f2937', padding: '8px 0' }}>
          <Select value={p.provider} onChange={(e) => update(i, { provider: e.target.value })} style={{ width: 120 }}>
            {PROVIDERS[kind].map((x) => <option key={x} value={x}>{x}</option>)}
          </Select>
          <Input placeholder="display name" value={p.name} onChange={(e) => update(i, { name: e.target.value })} style={{ width: 140 }} />
          <Input list={`models-${p.id}`} placeholder="model" value={p.model} onChange={(e) => update(i, { model: e.target.value })} style={{ width: 180 }} />
          <datalist id={`models-${p.id}`}>{(models[p.id] ?? []).map((m) => <option key={m} value={m} />)}</datalist>
          {kind === 'chat' && <Button variant="ghost" onClick={() => fetchModels(p)}>models</Button>}
          <Input placeholder="base URL (optional)" value={p.baseUrl ?? ''} onChange={(e) => update(i, { baseUrl: e.target.value })} style={{ width: 240 }} />
          {kind === 'embedding' && <Input placeholder="dim" value={p.dim ?? ''} onChange={(e) => update(i, { dim: Number(e.target.value) || undefined })} style={{ width: 70 }} />}
          <Select value={p.vaultSecret ?? ''} onChange={(e) => update(i, { vaultSecret: e.target.value })} style={{ width: 180 }}>
            <option value="">API key: none / auto</option>
            {secrets.map((s) => <option key={s.id} value={s.name}>key: {s.name}</option>)}
          </Select>
          <label style={{ fontSize: 13, color: '#cbd5e1' }}>
            <input type="checkbox" checked={p.enabled} onChange={(e) => update(i, { enabled: e.target.checked })} /> enabled
          </label>
          <Button variant="danger" onClick={() => setList((l) => l.filter((_, j) => j !== i))}>×</Button>
        </div>
      ))}
      {msg && <div style={{ fontSize: 13, color: msg === 'Saved.' ? '#4ade80' : '#f87171' }}>{msg}</div>}
    </Card>
  );
}

export default function SettingsPage() {
  const [secrets, setSecrets] = useState<Secret[]>([]);
  const [s, setS] = useState<Record<string, any>>({});
  const [msg, setMsg] = useState('');
  const [pw, setPw] = useState({ current: '', next: '' });
  const [pwMsg, setPwMsg] = useState('');

  useEffect(() => {
    api<Secret[]>('/secrets').then(setSecrets).catch(() => {});
    api<Record<string, any>>('/settings').then(setS).catch(() => {});
  }, []);

  const saveGeneral = async () => {
    setMsg('');
    try {
      await api('/settings', {
        method: 'PUT',
        body: JSON.stringify({
          default_model: s.default_model || null,
          search_provider: s.search_provider?.provider ? s.search_provider : null,
          image_provider: s.image_provider?.vaultSecret || s.image_provider?.baseUrl ? s.image_provider : null,
          external_permission_mode: s.external_permission_mode || 'readonly',
          mcp_server_mode: s.mcp_server_mode || 'smart',
          mcp_allow_private_hosts: !!s.mcp_allow_private_hosts,
        }),
      });
      setMsg('Saved.');
    } catch (e: any) {
      setMsg(e.message);
    }
  };
  const changePassword = async () => {
    setPwMsg('');
    try {
      await api('/auth/password', { method: 'POST', body: JSON.stringify(pw) });
      setPw({ current: '', next: '' });
      setPwMsg('Password changed. Other sessions were signed out.');
    } catch (e: any) {
      setPwMsg(e.message);
    }
  };

  return (
    <div>
      <h2 style={{ marginTop: 0 }}>{t('nav.settings')}</h2>
      <ProviderEditor kind="chat" secrets={secrets} />
      <ProviderEditor kind="embedding" secrets={secrets} />
      <ProviderEditor kind="rerank" secrets={secrets} />

      <Card title="General" actions={<Button onClick={saveGeneral}>{t('common.save')}</Button>}>
        <div style={{ display: 'grid', gap: 10, maxWidth: 720 }}>
          <label style={lbl}>Default model<Input value={s.default_model ?? ''} onChange={(e) => setS({ ...s, default_model: e.target.value })} placeholder="gpt-5.1" /></label>
          <label style={lbl}>
            Web search provider
            <div style={{ display: 'flex', gap: 8 }}>
              <Select value={s.search_provider?.provider ?? ''} onChange={(e) => setS({ ...s, search_provider: { ...(s.search_provider ?? {}), provider: e.target.value } })}>
                <option value="">disabled</option>
                <option value="tavily">Tavily</option>
                <option value="brave">Brave Search</option>
                <option value="serper">Serper (Google)</option>
              </Select>
              <Select value={s.search_provider?.vaultSecret ?? ''} onChange={(e) => setS({ ...s, search_provider: { ...(s.search_provider ?? {}), vaultSecret: e.target.value } })}>
                <option value="">— API key secret —</option>
                {secrets.map((x) => <option key={x.id} value={x.name}>{x.name}</option>)}
              </Select>
            </div>
          </label>
          <label style={lbl}>
            Image generation (OpenAI Images-compatible)
            <div style={{ display: 'flex', gap: 8 }}>
              <Input placeholder="base URL (default OpenAI)" value={s.image_provider?.baseUrl ?? ''} onChange={(e) => setS({ ...s, image_provider: { ...(s.image_provider ?? {}), baseUrl: e.target.value } })} />
              <Input placeholder="model (gpt-image-1)" value={s.image_provider?.model ?? ''} onChange={(e) => setS({ ...s, image_provider: { ...(s.image_provider ?? {}), model: e.target.value } })} />
              <Select value={s.image_provider?.vaultSecret ?? ''} onChange={(e) => setS({ ...s, image_provider: { ...(s.image_provider ?? {}), vaultSecret: e.target.value } })}>
                <option value="">— API key secret —</option>
                {secrets.map((x) => <option key={x.id} value={x.name}>{x.name}</option>)}
              </Select>
            </div>
          </label>
          <label style={lbl}>
            Max permission for API-token clients (A2A / MCP)
            <Select value={s.external_permission_mode ?? 'readonly'} onChange={(e) => setS({ ...s, external_permission_mode: e.target.value })}>
              <option value="readonly">readonly</option>
              <option value="smart">smart (risky tools refused)</option>
              <option value="root">root (everything)</option>
            </Select>
          </label>
          <label style={lbl}>
            Tools exposed by the built-in MCP server to your own browser session
            <Select value={s.mcp_server_mode ?? 'smart'} onChange={(e) => setS({ ...s, mcp_server_mode: e.target.value })}>
              <option value="readonly">readonly</option>
              <option value="smart">smart</option>
              <option value="root">root</option>
            </Select>
          </label>
          <label style={{ ...lbl, flexDirection: 'row', alignItems: 'center', gap: 8 }}>
            <input type="checkbox" checked={!!s.mcp_allow_private_hosts} onChange={(e) => setS({ ...s, mcp_allow_private_hosts: e.target.checked })} />
            Allow MCP servers on private/LAN addresses
          </label>
          {msg && <div style={{ fontSize: 13, color: msg === 'Saved.' ? '#4ade80' : '#f87171' }}>{msg}</div>}
        </div>
      </Card>

      <Card title="Account">
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <Input type="password" placeholder="current password" value={pw.current} onChange={(e) => setPw({ ...pw, current: e.target.value })} style={{ width: 200 }} />
          <Input type="password" placeholder="new password (12+ chars)" value={pw.next} onChange={(e) => setPw({ ...pw, next: e.target.value })} style={{ width: 220 }} />
          <Button onClick={changePassword} disabled={!pw.current || pw.next.length < 12}>Change password</Button>
          <Button variant="ghost" onClick={async () => { await api('/auth/logout', { method: 'POST', body: '{}' }); location.href = '/login'; }}>Log out</Button>
          <Button variant="danger" onClick={async () => { if (confirm('Sign out every session, including this one?')) { await api('/auth/logout-all', { method: 'POST', body: '{}' }); location.href = '/login'; } }}>Log out everywhere</Button>
        </div>
        {pwMsg && <div style={{ fontSize: 13, color: pwMsg.startsWith('Password changed') ? '#4ade80' : '#f87171', marginTop: 8 }}>{pwMsg}</div>}
      </Card>
    </div>
  );
}

const lbl: React.CSSProperties = { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 13, color: '#9ca3af' };
