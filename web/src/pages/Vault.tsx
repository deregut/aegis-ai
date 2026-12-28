import { useEffect, useState } from 'react';
import { api } from '../api/client';
import { t } from '../i18n';
import { Button, Input, Card, PageHeader, Empty } from '../components/ui';

interface Secret { id: string; name: string; kind: string; allowedDomains: string[] }
interface Token { id: string; name: string; prefix: string; lastUsedAt?: string | null; createdAt: string }

export default function VaultPage() {
  const [list, setList] = useState<Secret[]>([]);
  const [tokens, setTokens] = useState<Token[]>([]);
  const [form, setForm] = useState({ name: '', kind: 'api_key', value: '', allowedDomains: '' });
  const [tokenName, setTokenName] = useState('');
  const [newToken, setNewToken] = useState('');
  const [err, setErr] = useState('');

  const load = () => {
    api<Secret[]>('/secrets').then(setList).catch(() => {});
    api<Token[]>('/tokens').then(setTokens).catch(() => {});
  };
  useEffect(load, []);

  const add = async () => {
    setErr('');
    try {
      await api('/secrets', { method: 'POST', body: JSON.stringify(form) });
      setForm({ name: '', kind: 'api_key', value: '', allowedDomains: '' });
      load();
    } catch (e: any) {
      setErr(e.message);
    }
  };
  const createToken = async () => {
    const r = await api<{ token: string }>('/tokens', { method: 'POST', body: JSON.stringify({ name: tokenName }) });
    setNewToken(r.token);
    setTokenName('');
    load();
  };

  return (
    <div>
      <PageHeader title={t('nav.vault')}>
        Encrypted keys and tokens for services the assistant calls on your behalf (for example a GitHub token for the http_request tool). A secret is only ever sent to the domains you list. Model provider keys are set in Settings and stored here automatically.
      </PageHeader>
      <Card title={t('vault.newSecret')}>
        <div style={{ display: 'grid', gap: 10 }}>
          <div style={{ display: 'flex', gap: 8 }}>
            <Input placeholder={t('vault.name')} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
            <Input placeholder="kind (free text, e.g. api_key, token)" value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value })} />
          </div>
          <Input type="password" autoComplete="off" placeholder={t('vault.value')} value={form.value} onChange={(e) => setForm({ ...form, value: e.target.value })} />
          <Input placeholder={`${t('vault.allowedDomains')} — required for tools, e.g. api.example.com`} value={form.allowedDomains} onChange={(e) => setForm({ ...form, allowedDomains: e.target.value })} />
          <div style={{ fontSize: 12, color: 'var(--faint)' }}>
            The value is encrypted and never shown again. The model can only use a secret (via {'{{secret:name}}'} in http_request) for the hosts listed here; a secret without domains can only be attached explicitly to a provider or MCP server.
          </div>
          <Button onClick={add} disabled={!form.name || !form.value}>{t('common.add')}</Button>
          {err && <div style={{ color: 'var(--danger)' }}>{err}</div>}
        </div>
      </Card>
      {list.map((s) => (
        <Card key={s.id} title={s.name}
          actions={<Button variant="danger" onClick={async () => { if (confirm(`Delete secret ${s.name}?`)) { await api(`/secrets/${s.id}`, { method: 'DELETE' }); load(); } }}>{t('common.delete')}</Button>}
        >
          <div style={{ fontSize: 13, color: 'var(--muted)' }}>{s.kind} · {s.allowedDomains?.length ? s.allowedDomains.join(', ') : 'no domains (explicit provider/MCP use only)'}</div>
        </Card>
      ))}

      <h3 style={{ color: 'var(--text-strong)' }}>API tokens</h3>
      <Card title="Bearer tokens for MCP clients, A2A agents and scripts">
        <div style={{ display: 'flex', gap: 8 }}>
          <Input placeholder="token name" value={tokenName} onChange={(e) => setTokenName(e.target.value)} />
          <Button onClick={createToken} disabled={!tokenName.trim()}>Create</Button>
        </div>
        {newToken && (
          <div style={{ marginTop: 10, fontSize: 13, color: 'var(--warn)' }}>
            Copy it now, it won't be shown again: <code style={{ userSelect: 'all', color: 'var(--text)' }}>{newToken}</code>
          </div>
        )}
        {tokens.map((tk) => (
          <div key={tk.id} style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 13, color: 'var(--text-2)', borderTop: '1px solid var(--border)', padding: '6px 0', marginTop: 6 }}>
            <strong style={{ width: 160 }}>{tk.name}</strong>
            <code style={{ flex: 1, color: 'var(--muted)' }}>{tk.prefix}…</code>
            <span style={{ color: 'var(--faint)' }}>{tk.lastUsedAt ? `used ${new Date(tk.lastUsedAt).toLocaleString()}` : 'never used'}</span>
            <Button variant="danger" onClick={async () => { if (confirm(`Revoke token "${tk.name}"? Clients using it stop working.`)) { await api(`/tokens/${tk.id}`, { method: 'DELETE' }); load(); } }}>Revoke</Button>
          </div>
        ))}
      </Card>
    </div>
  );
}
