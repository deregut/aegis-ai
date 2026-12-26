import { useEffect, useState } from 'react';
import { api } from '../api/client';
import { t } from '../i18n';
import { Button, Card, Input, Select } from '../components/ui';

type Kind = 'chat' | 'embedding' | 'rerank';
interface Provider {
  id: string;
  provider: string;
  name: string;
  model: string;
  baseUrl?: string;
  vaultSecret?: string;
  dim?: number;
  enabled: boolean;
  hasKey?: boolean;
  /** typed in this form, sent once on save, never read back */
  apiKey?: string;
}
interface Secret { id: string; name: string; allowedDomains: string[] }

/** Chat: API formats only, no built-in vendors. Embedding / rerank: a few built-in services plus custom. */
const PROVIDERS: Record<Kind, { value: string; label: string; baseUrl?: string }[]> = {
  chat: [
    { value: 'openai', label: 'Chat Completions API (/chat/completions)' },
    { value: 'anthropic', label: 'Messages API (/messages)' },
    { value: 'gemini', label: 'generateContent API (/models/{model}:streamGenerateContent)' },
  ],
  embedding: [
    { value: 'cohere', label: 'Cohere', baseUrl: 'https://api.cohere.com/v2/embed' },
    { value: 'voyage', label: 'Voyage AI', baseUrl: 'https://api.voyageai.com/v1/embeddings' },
    { value: 'jina', label: 'Jina AI', baseUrl: 'https://api.jina.ai/v1/embeddings' },
    { value: 'custom', label: 'Custom (/embeddings format)' },
  ],
  rerank: [
    { value: 'cohere', label: 'Cohere', baseUrl: 'https://api.cohere.com/v2/rerank' },
    { value: 'jina', label: 'Jina AI', baseUrl: 'https://api.jina.ai/v1/rerank' },
    { value: 'custom', label: 'Custom (/rerank format)' },
  ],
};
const TITLE: Record<Kind, string> = { chat: 'Chat models', embedding: 'Embeddings (memory & knowledge base)', rerank: 'Rerank (optional)' };
/** Older saved configs may carry other ids; show them under their protocol. */
const formatOf = (kind: Kind, provider: string) =>
  PROVIDERS[kind].some((x) => x.value === provider) ? provider : kind === 'chat' ? 'openai' : 'custom';
const presetBase = (kind: Kind, provider: string) => PROVIDERS[kind].find((x) => x.value === provider)?.baseUrl;
/** Base URL is required for chat and custom services; built-in services have defaults. */
const needsBase = (kind: Kind, provider: string) => kind === 'chat' || !presetBase(kind, provider);

function ProviderCard(props: { kind: Kind; p: Provider; onChange: (patch: Partial<Provider>) => void; onRemove: () => void }) {
  const { kind, p, onChange } = props;
  const [models, setModels] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [modelMsg, setModelMsg] = useState('');

  const fetchModels = async () => {
    setLoading(true);
    setModelMsg('');
    try {
      const r = await api<{ models: { id: string }[] }>(`/providers/${kind}/models`, { method: 'POST', body: JSON.stringify({ provider: { ...p, baseUrl: p.baseUrl || undefined } }) });
      const ids = r.models.map((m) => m.id).sort();
      setModels(ids);
      setModelMsg(ids.length ? `${ids.length} models found` : 'No models returned — check the API key and Base URL.');
      if (ids.length && !p.model) onChange({ model: ids[0] });
    } catch (e: any) {
      setModelMsg(e.message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div style={{ border: '1px solid #1f2937', borderRadius: 10, padding: 14, marginBottom: 12, display: 'grid', gap: 10 }}>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
        <label style={{ ...lbl, flex: 1 }}>
          {kind === 'chat' ? 'API format' : 'Service'}
          <Select value={formatOf(kind, p.provider)} onChange={(e) => onChange({ provider: e.target.value })}>
            {PROVIDERS[kind].map((x) => <option key={x.value} value={x.value}>{x.label}</option>)}
          </Select>
        </label>
        <label style={{ fontSize: 13, color: '#cbd5e1', alignSelf: 'flex-end', paddingBottom: 8 }}>
          <input type="checkbox" checked={p.enabled} onChange={(e) => onChange({ enabled: e.target.checked })} /> Enabled
        </label>
        <Button variant="danger" onClick={props.onRemove} style={{ alignSelf: 'flex-end' }}>Remove</Button>
      </div>
      <label style={lbl}>
        {needsBase(kind, formatOf(kind, p.provider)) ? 'Base URL (required — API root like https://host/v1, or the full endpoint)' : 'Base URL (optional)'}
        <Input placeholder={presetBase(kind, formatOf(kind, p.provider)) ?? 'https://…/v1'} value={p.baseUrl ?? ''} onChange={(e) => onChange({ baseUrl: e.target.value })} />
      </label>
      <label style={lbl}>
        API key {p.hasKey && !p.apiKey ? <span style={{ color: '#4ade80' }}>· saved (leave empty to keep)</span> : null}
        <Input type="password" autoComplete="off" placeholder={p.hasKey ? '••••••••  (saved)' : 'API key'} value={p.apiKey ?? ''} onChange={(e) => onChange({ apiKey: e.target.value })} />
      </label>
      <label style={lbl}>
        Model
        <div style={{ display: 'flex', gap: 8 }}>
          <Input list={`models-${p.id}`} placeholder={kind === 'chat' ? 'model id — or fetch the list' : 'model id'} value={p.model} onChange={(e) => onChange({ model: e.target.value })} style={{ flex: 1 }} />
          <datalist id={`models-${p.id}`}>{models.map((m) => <option key={m} value={m} />)}</datalist>
          {kind === 'chat' && <Button variant="ghost" onClick={fetchModels} disabled={loading}>{loading ? 'Loading…' : 'Fetch models'}</Button>}
        </div>
        {modelMsg && <span style={{ color: '#9ca3af' }}>{modelMsg}</span>}
      </label>
      <div style={{ display: 'flex', gap: 8 }}>
        <label style={{ ...lbl, flex: 1 }}>
          Display name (optional)
          <Input value={p.name} onChange={(e) => onChange({ name: e.target.value })} />
        </label>
        {kind === 'embedding' && (
          <label style={{ ...lbl, width: 140 }}>
            Dimensions
            <Input placeholder="e.g. 1536" value={p.dim ?? ''} onChange={(e) => onChange({ dim: Number(e.target.value) || undefined })} />
          </label>
        )}
      </div>
    </div>
  );
}

function ProviderEditor({ kind }: { kind: Kind }) {
  const [list, setList] = useState<Provider[]>([]);
  const [msg, setMsg] = useState('');
  const [saving, setSaving] = useState(false);
  const load = () => api<Provider[]>(`/providers/${kind}`).then(setList).catch(() => {});
  useEffect(() => { load(); }, [kind]);

  const update = (i: number, patch: Partial<Provider>) => setList((l) => l.map((p, j) => (j === i ? { ...p, ...patch } : p)));
  const add = () => setList((l) => [...l, { id: `${kind}-${Date.now().toString(36)}`, provider: PROVIDERS[kind][0].value, name: '', model: '', enabled: true, baseUrl: '' }]);
  const save = async () => {
    setMsg('');
    const missing = list.find((p) => needsBase(kind, formatOf(kind, p.provider)) && !p.baseUrl?.trim());
    if (missing) {
      setMsg(`Base URL is required (${missing.name || 'unnamed provider'}).`);
      return;
    }
    setSaving(true);
    try {
      await api(`/providers/${kind}`, {
        method: 'PUT',
        body: JSON.stringify({
          list: list.map(({ hasKey: _h, ...p }) => ({
            ...p,
            provider: formatOf(kind, p.provider),
            name: p.name || PROVIDERS[kind].find((x) => x.value === formatOf(kind, p.provider) && x.baseUrl)?.label || (() => { try { return new URL(p.baseUrl!).hostname; } catch { return p.id; } })(),
            baseUrl: p.baseUrl?.trim() || undefined,
            apiKey: p.apiKey?.trim() || undefined,
            vaultSecret: p.vaultSecret || undefined,
            dim: p.dim ? Number(p.dim) : undefined,
          })),
        }),
      });
      setMsg('Saved.');
      await load();
    } catch (e: any) {
      setMsg(e.message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card title={TITLE[kind]} actions={<><Button variant="ghost" onClick={add}>Add provider</Button><Button onClick={save} disabled={saving}>{saving ? 'Saving…' : t('common.save')}</Button></>}>
      {!list.length && <div style={{ fontSize: 13, color: '#6b7280' }}>No provider yet. Click “Add provider”.</div>}
      {list.map((p, i) => (
        <ProviderCard key={p.id} kind={kind} p={p} onChange={(patch) => update(i, patch)} onRemove={() => setList((l) => l.filter((_, j) => j !== i))} />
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
  const [searchKey, setSearchKey] = useState('');
  const [imageKey, setImageKey] = useState('');

  useEffect(() => {
    api<Secret[]>('/secrets').then(setSecrets).catch(() => {});
    api<Record<string, any>>('/settings').then(setS).catch(() => {});
  }, []);

  /** Store a typed key in the vault (bound to `host`) and return the secret name to reference. */
  const storeKey = async (name: string, value: string, host: string) => {
    const found = secrets.find((x) => x.name === name);
    if (found) await api(`/secrets/${found.id}`, { method: 'PATCH', body: JSON.stringify({ value, allowedDomains: [host] }) });
    else await api('/secrets', { method: 'POST', body: JSON.stringify({ name, value, kind: 'api_key', allowedDomains: [host] }) });
    return name;
  };
  const SEARCH_HOSTS: Record<string, string> = { tavily: 'api.tavily.com', serper: 'google.serper.dev', jina: 's.jina.ai' };

  const saveGeneral = async () => {
    setMsg('');
    try {
      if (s.search_provider?.provider === 'searxng' && !s.search_provider.baseUrl?.trim()) throw new Error('SearXNG URL is required');
      if (searchKey.trim() && s.search_provider?.provider) {
        let host = SEARCH_HOSTS[s.search_provider.provider];
        if (s.search_provider.provider === 'searxng') {
          try { host = new URL(s.search_provider.baseUrl).hostname; } catch { throw new Error('SearXNG URL is not a valid URL'); }
        }
        s.search_provider.vaultSecret = await storeKey('search-provider-key', searchKey.trim(), host);
      }
      if (imageKey.trim()) {
        let host = 'api.openai.com';
        try { if (s.image_provider?.baseUrl) host = new URL(s.image_provider.baseUrl).hostname; } catch { throw new Error('Image base URL is not a valid URL'); }
        s.image_provider = { ...(s.image_provider ?? {}), vaultSecret: await storeKey('image-provider-key', imageKey.trim(), host) };
      }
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
      setSearchKey('');
      setImageKey('');
      api<Secret[]>('/secrets').then(setSecrets).catch(() => {});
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
      <ProviderEditor kind="chat" />
      <ProviderEditor kind="embedding" />
      <ProviderEditor kind="rerank" />

      <Card title="General" actions={<Button onClick={saveGeneral}>{t('common.save')}</Button>}>
        <div style={{ display: 'grid', gap: 10, maxWidth: 720 }}>
          <label style={lbl}>Default model<Input value={s.default_model ?? ''} onChange={(e) => setS({ ...s, default_model: e.target.value })} placeholder="model id (used when a chat names no model)" /></label>
          <label style={lbl}>
            Web search provider
            <div style={{ display: 'flex', gap: 8 }}>
              <Select value={s.search_provider?.provider ?? ''} onChange={(e) => setS({ ...s, search_provider: { ...(s.search_provider ?? {}), provider: e.target.value } })}>
                <option value="">disabled</option>
                <option value="tavily">Tavily</option>
                <option value="serper">Serper (Google)</option>
                <option value="jina">Jina</option>
                <option value="searxng">SearXNG (self-hosted)</option>
              </Select>
              {s.search_provider?.provider === 'searxng' && (
                <Input placeholder="SearXNG URL, e.g. https://searx.example.com" value={s.search_provider?.baseUrl ?? ''} onChange={(e) => setS({ ...s, search_provider: { ...s.search_provider, baseUrl: e.target.value } })} />
              )}
              <Input type="password" autoComplete="off" placeholder={s.search_provider?.vaultSecret ? '••••••••  (saved, leave empty to keep)' : s.search_provider?.provider === 'searxng' ? 'token (optional)' : 'API key'} value={searchKey} onChange={(e) => setSearchKey(e.target.value)} />
            </div>
          </label>
          <label style={lbl}>
            Image generation (/images/generations format)
            <div style={{ display: 'flex', gap: 8 }}>
              <Input placeholder="Base URL, e.g. https://…/v1" value={s.image_provider?.baseUrl ?? ''} onChange={(e) => setS({ ...s, image_provider: { ...(s.image_provider ?? {}), baseUrl: e.target.value } })} />
              <Input placeholder="image model id" value={s.image_provider?.model ?? ''} onChange={(e) => setS({ ...s, image_provider: { ...(s.image_provider ?? {}), model: e.target.value } })} />
              <Input type="password" autoComplete="off" placeholder={s.image_provider?.vaultSecret ? '••••••••  (saved)' : 'API key'} value={imageKey} onChange={(e) => setImageKey(e.target.value)} />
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
