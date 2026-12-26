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

const PROVIDERS: Record<Kind, { value: string; label: string; baseUrl?: string }[]> = {
  chat: [
    { value: 'openai', label: 'OpenAI' },
    { value: 'anthropic', label: 'Anthropic (Claude)' },
    { value: 'gemini', label: 'Google Gemini' },
    { value: 'openrouter', label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1' },
    { value: 'deepseek', label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1' },
    { value: 'xai', label: 'xAI (Grok)', baseUrl: 'https://api.x.ai/v1' },
    { value: 'mistral', label: 'Mistral', baseUrl: 'https://api.mistral.ai/v1' },
    { value: 'groq', label: 'Groq', baseUrl: 'https://api.groq.com/openai/v1' },
    { value: 'together', label: 'Together AI', baseUrl: 'https://api.together.xyz/v1' },
    { value: 'fireworks', label: 'Fireworks AI', baseUrl: 'https://api.fireworks.ai/inference/v1' },
    { value: 'perplexity', label: 'Perplexity', baseUrl: 'https://api.perplexity.ai' },
    { value: 'moonshot', label: 'Moonshot (Kimi)', baseUrl: 'https://api.moonshot.ai/v1' },
    { value: 'qwen', label: 'Alibaba Qwen (DashScope)', baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1' },
    { value: 'zhipu', label: 'Zhipu GLM', baseUrl: 'https://open.bigmodel.cn/api/paas/v4' },
    { value: 'siliconflow', label: 'SiliconFlow', baseUrl: 'https://api.siliconflow.cn/v1' },
    { value: 'ollama', label: 'Ollama (self-hosted)', baseUrl: 'http://localhost:11434/v1' },
    { value: 'custom', label: 'Other OpenAI-compatible (relay / proxy)' },
  ],
  embedding: [
    { value: 'openai', label: 'OpenAI' },
    { value: 'cohere', label: 'Cohere' },
    { value: 'voyage', label: 'Voyage' },
    { value: 'jina', label: 'Jina' },
    { value: 'custom', label: 'OpenAI-compatible' },
  ],
  rerank: [
    { value: 'cohere', label: 'Cohere' },
    { value: 'jina', label: 'Jina' },
    { value: 'custom', label: 'Custom' },
  ],
};
const TITLE: Record<Kind, string> = { chat: 'Chat models', embedding: 'Embeddings (memory & knowledge base)', rerank: 'Rerank (optional)' };
const presetBase = (kind: Kind, provider: string) => PROVIDERS[kind].find((x) => x.value === provider)?.baseUrl;
const BASE_HINT: Record<string, string> = {
  openai: 'https://api.openai.com/v1 (leave empty for default)',
  anthropic: 'https://api.anthropic.com/v1 (leave empty for default)',
  gemini: 'leave empty for default',
  custom: 'https://your-relay.example.com/v1 (required)',
  cohere: 'leave empty for default',
  voyage: 'leave empty for default',
  jina: 'leave empty for default',
};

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
          Provider
          <Select
            value={p.provider}
            onChange={(e) => {
              const next = e.target.value;
              // Fill the preset's Base URL unless the user typed their own.
              const typedOwn = p.baseUrl && p.baseUrl !== presetBase(kind, p.provider);
              onChange({ provider: next, ...(typedOwn ? {} : { baseUrl: presetBase(kind, next) ?? '' }) });
            }}
          >
            {PROVIDERS[kind].map((x) => <option key={x.value} value={x.value}>{x.label}</option>)}
          </Select>
        </label>
        <label style={{ fontSize: 13, color: '#cbd5e1', alignSelf: 'flex-end', paddingBottom: 8 }}>
          <input type="checkbox" checked={p.enabled} onChange={(e) => onChange({ enabled: e.target.checked })} /> Enabled
        </label>
        <Button variant="danger" onClick={props.onRemove} style={{ alignSelf: 'flex-end' }}>Remove</Button>
      </div>
      <label style={lbl}>
        Base URL
        <Input placeholder={BASE_HINT[p.provider] ?? presetBase(kind, p.provider) ?? ''} value={p.baseUrl ?? ''} onChange={(e) => onChange({ baseUrl: e.target.value })} />
      </label>
      <label style={lbl}>
        API key {p.hasKey && !p.apiKey ? <span style={{ color: '#4ade80' }}>· saved (leave empty to keep)</span> : null}
        <Input type="password" autoComplete="off" placeholder={p.hasKey ? '••••••••  (saved)' : 'sk-…'} value={p.apiKey ?? ''} onChange={(e) => onChange({ apiKey: e.target.value })} />
      </label>
      <label style={lbl}>
        Model
        <div style={{ display: 'flex', gap: 8 }}>
          <Input list={`models-${p.id}`} placeholder={kind === 'chat' ? 'e.g. gpt-5.1 — or fetch the list' : 'model id'} value={p.model} onChange={(e) => onChange({ model: e.target.value })} style={{ flex: 1 }} />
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
  const add = () => setList((l) => [...l, { id: `${kind}-${Date.now().toString(36)}`, provider: PROVIDERS[kind][0].value, name: '', model: '', enabled: true, baseUrl: PROVIDERS[kind][0].baseUrl }]);
  const save = async () => {
    setMsg('');
    setSaving(true);
    try {
      await api(`/providers/${kind}`, {
        method: 'PUT',
        body: JSON.stringify({
          list: list.map(({ hasKey: _h, ...p }) => ({
            ...p,
            name: p.name || PROVIDERS[kind].find((x) => x.value === p.provider)?.label || p.provider,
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
  const SEARCH_HOSTS: Record<string, string> = { tavily: 'api.tavily.com', brave: 'api.search.brave.com', serper: 'google.serper.dev' };

  const saveGeneral = async () => {
    setMsg('');
    try {
      if (searchKey.trim() && s.search_provider?.provider) {
        s.search_provider.vaultSecret = await storeKey('search-provider-key', searchKey.trim(), SEARCH_HOSTS[s.search_provider.provider]);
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
              <Input type="password" autoComplete="off" placeholder={s.search_provider?.vaultSecret ? '••••••••  (saved, leave empty to keep)' : 'API key'} value={searchKey} onChange={(e) => setSearchKey(e.target.value)} />
            </div>
          </label>
          <label style={lbl}>
            Image generation (OpenAI Images-compatible)
            <div style={{ display: 'flex', gap: 8 }}>
              <Input placeholder="base URL (default OpenAI)" value={s.image_provider?.baseUrl ?? ''} onChange={(e) => setS({ ...s, image_provider: { ...(s.image_provider ?? {}), baseUrl: e.target.value } })} />
              <Input placeholder="model (gpt-image-1)" value={s.image_provider?.model ?? ''} onChange={(e) => setS({ ...s, image_provider: { ...(s.image_provider ?? {}), model: e.target.value } })} />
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
