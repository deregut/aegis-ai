import { useEffect, useState } from 'react';
import { api } from '../api/client';
import { t } from '../i18n';
import { Button, Input, Card, Select, PageHeader, Empty } from '../components/ui';

interface McpServer { id: string; name: string; transport: string; url: string; headersSecretId?: string | null; enabled: boolean; hasToken?: boolean; tokenMissing?: boolean }

export default function McpPage() {
  const [list, setList] = useState<McpServer[]>([]);
  const [form, setForm] = useState({ name: '', url: '', token: '' });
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
  useEffect(() => { load(); }, []);

  const add = async () => {
    if (!form.name || !form.url) return;
    setErr('');
    try {
      // The server saves the token encrypted in the Secrets Vault and attaches it to this server.
      await api('/mcp', { method: 'POST', body: JSON.stringify({ name: form.name.trim(), url: form.url.trim(), transport: 'http', token: form.token.trim() || undefined }) });
      setForm({ name: '', url: '', token: '' });
      load();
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
          <Input type="password" autoComplete="off" placeholder="Bearer token (optional)" value={form.token} onChange={(e) => setForm({ ...form, token: e.target.value })} />
          <Button onClick={add}>{t('common.add')}</Button>
        </div>
      </Card>
      {err && <div style={{ color: '#f87171', marginBottom: 8 }}>{err}</div>}
      <div style={{ fontSize: 12, color: '#6b7280', marginBottom: 12 }}>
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
          <div style={{ fontSize: 13, color: '#9ca3af' }}>{s.url}</div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', margin: '6px 0', flexWrap: 'wrap' }}>
            <span style={{ fontSize: 12, color: s.tokenMissing ? '#f87171' : '#6b7280' }}>
              {s.hasToken ? 'Token saved in Secrets Vault' : s.tokenMissing ? 'Token missing from Secrets Vault' : 'No token'}
            </span>
            <Input type="password" autoComplete="off" placeholder={s.hasToken ? 'replace token' : 'Bearer token'} value={newToken[s.id] ?? ''} onChange={(e) => setNewToken((p) => ({ ...p, [s.id]: e.target.value }))} style={{ width: 240 }} />
            <Button variant="ghost" disabled={!(newToken[s.id] ?? '').trim()} onClick={() => saveToken(s)}>Save token</Button>
          </div>
          {tools[s.id] && <pre style={{ fontSize: 12, color: tools[s.id].startsWith('error:') ? '#f87171' : '#cbd5e1', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{tools[s.id]}</pre>}
        </Card>
      ))}
    </div>
  );
}
