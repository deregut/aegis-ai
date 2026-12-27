import { useEffect, useState } from 'react';
import { api } from '../api/client';
import { t } from '../i18n';
import { Button, Card, Input, PageHeader, Select } from '../components/ui';
import RunLimits from '../components/RunLimits';
import PromptLibrary from '../components/PromptLibrary';
import { getTheme, setTheme, type Theme } from '../lib/theme';
import { ChatProviders, SingleService, allChatModels, type ChatProviderRow } from './ProviderSettings';

interface Secret { id: string; name: string; allowedDomains: string[] }

export default function SettingsPage() {
  const [secrets, setSecrets] = useState<Secret[]>([]);
  const [s, setS] = useState<Record<string, any>>({});
  const [msg, setMsg] = useState('');
  const [pw, setPw] = useState({ current: '', next: '' });
  const [pwMsg, setPwMsg] = useState('');
  const [searchKey, setSearchKey] = useState('');
  const [imageKey, setImageKey] = useState('');
  const [chatList, setChatList] = useState<ChatProviderRow[]>([]);
  const modelChoices = allChatModels(chatList);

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
      <PageHeader title={t('nav.settings')}>Models, search and image services, permissions for outside clients, and your account.</PageHeader>
      <ChatProviders onChanged={setChatList} />
      <SingleService kind="embedding" />
      <SingleService kind="rerank" />

      <RunLimits models={modelChoices} />

      <Card title="General" actions={<Button onClick={saveGeneral}>{t('common.save')}</Button>}>
        <div style={{ display: 'grid', gap: 10, maxWidth: 720 }}>
          <label style={lbl}>
            Default chat model
            <Select value={s.default_model ?? ''} onChange={(e) => setS({ ...s, default_model: e.target.value })}>
              <option value="">{modelChoices.length ? `first model of the first provider (${modelChoices[0]})` : 'add a chat provider first'}</option>
              {modelChoices.map((m) => <option key={m} value={m}>{m}</option>)}
              {s.default_model && !modelChoices.includes(s.default_model) && <option value={s.default_model}>{s.default_model} (not in any provider)</option>}
            </Select>
          </label>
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

      <PromptLibrary />

      <Card title="Appearance">
        <label style={{ display: 'flex', gap: 10, alignItems: 'center', fontSize: 14, color: '#cbd5e1' }}>
          Theme
          <select defaultValue={getTheme()} onChange={(e) => setTheme(e.target.value as Theme)} style={{ background: '#111827', color: '#e5e7eb', border: '1px solid #1f2937', borderRadius: 8, padding: '6px 10px' }}>
            <option value="dark">Dark</option>
            <option value="light">Light</option>
            <option value="system">Match system</option>
          </select>
          <span style={{ fontSize: 12, color: '#6b7280' }}>Saved in this browser.</span>
        </label>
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
