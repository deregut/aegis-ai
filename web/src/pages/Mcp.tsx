import { useEffect, useState } from 'react';
import { api, apiUrl } from '../api/client';
import { t } from '../i18n';
import { Button, Input, Card, Select, PageHeader, Empty } from '../components/ui';

interface McpServer { id: string; name: string; transport: string; url: string; headersSecretId?: string | null; enabled: boolean; hasToken?: boolean; tokenMissing?: boolean; authType?: 'token' | 'oauth'; oauthConnected?: boolean }

/** Where the provider sends the browser back: this API's callback, as an absolute URL. */
const callbackUrl = () => new URL(apiUrl('/mcp/oauth/callback'), location.origin).toString();

export default function McpPage() {
  const [list, setList] = useState<McpServer[]>([]);
  const [form, setForm] = useState({ name: '', url: '', token: '', authType: 'token' as 'token' | 'oauth', clientId: '', clientSecret: '' });
  const [client, setClient] = useState<Record<string, { clientId: string; clientSecret: string }>>({});
  const [notice, setNotice] = useState('');
  const [tools, setTools] = useState<Record<string, string>>({});
  const [newToken, setNewToken] = useState<Record<string, string>>({});
  const [err, setErr] = useState('');

  const load = () =>
    api<McpServer[]>('/mcp')
      .then((l) => {
        setList(l);
        // Connect to every enabled server right away and show its tools or the error.
        for (const s of l) if (s.enabled) listTools(s);
        return l;
      })
      .catch(() => [] as McpServer[]);
  useEffect(() => {
    load();
    // Back from an OAuth sign-in (the server's callback redirects here).
    const q = new URLSearchParams(location.search);
    if (q.get('oauth') === 'connected') setNotice(t('mcp.oauth.done'));
    else if (q.get('oauth') === 'error') setErr(`${t('mcp.oauth.failed')} ${q.get('message') ?? ''}`);
    if (q.get('oauth')) history.replaceState(null, '', location.pathname);
  }, []);

  /** Start the OAuth flow: the server discovers the provider, registers a client, and answers the sign-in URL. */
  const connect = async (id: string, manual?: { clientId: string; clientSecret: string }) => {
    setErr('');
    try {
      const r = await api<{ authorizationUrl: string }>(`/mcp/servers/${id}/oauth/start`, {
        method: 'POST',
        body: JSON.stringify({
          redirectUri: callbackUrl(),
          returnTo: location.origin,
          ...(manual?.clientId.trim() ? { clientId: manual.clientId.trim(), clientSecret: manual.clientSecret || undefined } : {}),
        }),
      });
      location.href = r.authorizationUrl;
    } catch (e: any) {
      setErr(e.message);
      load();
    }
  };
  const disconnect = async (s: McpServer) => {
    await api(`/mcp/servers/${s.id}/oauth`, { method: 'DELETE' }).catch((e) => setErr(e.message));
    setTools((p) => { const n = { ...p }; delete n[s.id]; return n; });
    load();
  };

  const add = async () => {
    if (!form.name || !form.url) return;
    setErr('');
    try {
      // The server saves the token encrypted in the Secrets Vault and attaches it to this server.
      const oauth = form.authType === 'oauth';
      const row = await api<McpServer>('/mcp', {
        method: 'POST',
        body: JSON.stringify({ name: form.name.trim(), url: form.url.trim(), transport: 'http', authType: form.authType, token: !oauth ? form.token.trim() || undefined : undefined }),
      });
      const manual = { clientId: form.clientId, clientSecret: form.clientSecret };
      setForm({ name: '', url: '', token: '', authType: 'token', clientId: '', clientSecret: '' });
      if (oauth) await connect(row.id, manual);
      else load();
    } catch (e: any) {
      setErr(e.message);
    }
  };
  const listTools = async (s: McpServer) => {
    setTools((p) => ({ ...p, [s.id]: 'Connecting…' }));
    try {
      const r = await api<{ name: string; description?: string }[]>(`/mcp/servers/${s.id}/tools`);
      setTools((p) => ({ ...p, [s.id]: `Connected · ${r.length} tool${r.length === 1 ? '' : 's'}\n` + (r.map((x) => `• ${x.name}${x.description ? ` — ${x.description.split('\n')[0]}` : ''}`).join('\n') || '(no tools)') }));
    } catch (e: any) {
      setTools((p) => ({ ...p, [s.id]: `error: ${e.message}` }));
    }
  };
  const saveToken = async (s: McpServer) => {
    setErr('');
    try {
      await api(`/mcp/servers/${s.id}`, { method: 'PATCH', body: JSON.stringify({ token: (newToken[s.id] ?? '').trim() }) });
      setNewToken((p) => ({ ...p, [s.id]: '' }));
      load();
    } catch (e: any) {
      setErr(e.message);
    }
  };
  const toggle = async (s: McpServer) => {
    await api(`/mcp/servers/${s.id}`, { method: 'PATCH', body: JSON.stringify({ enabled: !s.enabled }) });
    if (s.enabled) setTools((p) => { const n = { ...p }; delete n[s.id]; return n; });
    load();
  };

  return (
    <div>
      <PageHeader title={t('nav.mcp')}>
        Connect external tool servers over the Model Context Protocol (Streamable HTTP). Their tools become available to the assistant, subject to the chat's permission mode.
      </PageHeader>
      <Card title={t('mcp.addServer')}>
        <div style={{ display: 'grid', gap: 10 }}>
          <Input placeholder="name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          <Input placeholder={`${t('mcp.url')} (Streamable HTTP endpoint)`} value={form.url} onChange={(e) => setForm({ ...form, url: e.target.value })} />
          <Select value={form.authType} onChange={(e) => setForm({ ...form, authType: e.target.value as 'token' | 'oauth' })} title={t('mcp.auth')}>
            <option value="token">{t('mcp.auth')}: {t('mcp.auth.token')}</option>
            <option value="oauth">{t('mcp.auth')}: {t('mcp.auth.oauth')}</option>
          </Select>
          {form.authType === 'token' ? (
            <Input type="password" autoComplete="off" placeholder="Bearer token (optional)" value={form.token} onChange={(e) => setForm({ ...form, token: e.target.value })} />
          ) : (
            <>
              <Input autoComplete="off" placeholder={t('mcp.oauth.clientId')} value={form.clientId} onChange={(e) => setForm({ ...form, clientId: e.target.value })} />
              {form.clientId.trim() && <Input type="password" autoComplete="off" placeholder={t('mcp.oauth.clientSecret')} value={form.clientSecret} onChange={(e) => setForm({ ...form, clientSecret: e.target.value })} />}
              <div style={{ fontSize: 12, color: 'var(--faint)', overflowWrap: 'anywhere' }}>{t('mcp.oauth.redirectHint')} <code>{callbackUrl()}</code></div>
            </>
          )}
          <Button onClick={add}>{t('common.add')}</Button>
        </div>
      </Card>
      {notice && <div style={{ color: 'var(--ok)', marginBottom: 8 }}>{notice}</div>}
      {err && <div style={{ color: 'var(--danger)', marginBottom: 8, overflowWrap: 'anywhere' }}>{err}</div>}
      <div style={{ fontSize: 12, color: 'var(--faint)', marginBottom: 12 }}>
        Tools of enabled servers are offered to the model as mcp__server__tool and always require approval in smart mode.
      </div>
      {list.map((s) => (
        <Card key={s.id} title={s.name}
          actions={
            <>
              <Button variant="ghost" onClick={() => toggle(s)}>{s.enabled ? 'enabled' : 'disabled'}</Button>
              <Button variant="danger" onClick={async () => { if (confirm(`Remove MCP server "${s.name}"?`)) { await api(`/mcp/${s.id}`, { method: 'DELETE' }); load(); } }}>{t('common.delete')}</Button>
            </>
          }
        >
          <div style={{ fontSize: 13, color: 'var(--muted)' }}>{s.url}</div>
          {s.authType === 'oauth' ? (
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', margin: '6px 0', flexWrap: 'wrap' }}>
              <span style={{ fontSize: 12, color: s.oauthConnected ? 'var(--ok)' : 'var(--warn)' }}>{s.oauthConnected ? t('mcp.oauth.connected') : t('mcp.oauth.notConnected')}</span>
              {!s.oauthConnected && (
                <>
                  <Input autoComplete="off" placeholder={t('mcp.oauth.clientId')} value={client[s.id]?.clientId ?? ''} onChange={(e) => setClient((p) => ({ ...p, [s.id]: { clientSecret: p[s.id]?.clientSecret ?? '', clientId: e.target.value } }))} style={{ width: 260 }} />
                  {client[s.id]?.clientId?.trim() && <Input type="password" autoComplete="off" placeholder={t('mcp.oauth.clientSecret')} value={client[s.id]?.clientSecret ?? ''} onChange={(e) => setClient((p) => ({ ...p, [s.id]: { clientId: p[s.id]?.clientId ?? '', clientSecret: e.target.value } }))} style={{ width: 200 }} />}
                </>
              )}
              <Button onClick={() => connect(s.id, client[s.id])}>{s.oauthConnected ? t('mcp.oauth.reconnect') : t('mcp.oauth.connect')}</Button>
              {s.oauthConnected && <Button variant="ghost" onClick={() => disconnect(s)}>{t('mcp.oauth.disconnect')}</Button>}
            </div>
          ) : (
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', margin: '6px 0', flexWrap: 'wrap' }}>
              <span style={{ fontSize: 12, color: s.tokenMissing ? 'var(--danger)' : 'var(--faint)' }}>
                {s.hasToken ? 'Token saved in Secrets Vault' : s.tokenMissing ? 'Token missing from Secrets Vault' : 'No token'}
              </span>
              <Input type="password" autoComplete="off" placeholder={s.hasToken ? 'replace token' : 'Bearer token'} value={newToken[s.id] ?? ''} onChange={(e) => setNewToken((p) => ({ ...p, [s.id]: e.target.value }))} style={{ width: 240 }} />
              <Button variant="ghost" disabled={!(newToken[s.id] ?? '').trim()} onClick={() => saveToken(s)}>Save token</Button>
              {!s.hasToken && <Button variant="ghost" onClick={() => connect(s.id)}>{t('mcp.oauth.useOAuth')}</Button>}
            </div>
          )}
          {tools[s.id] && <pre style={{ fontSize: 12, color: tools[s.id].startsWith('error:') ? 'var(--danger)' : 'var(--text-2)', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{tools[s.id]}</pre>}
        </Card>
      ))}
    </div>
  );
}
