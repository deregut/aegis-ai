import { useEffect, useMemo, useState } from 'react';
import { api } from '../api/client';
import { Button, Card, Input, Select } from '../components/ui';

/** A provider as the server returns it (never with key material). */
export interface ChatProviderRow {
  id: string;
  provider: string;
  name: string;
  model: string;
  models?: string[];
  baseUrl?: string;
  vaultSecret?: string;
  enabled: boolean;
  hasKey?: boolean;
}
interface Draft extends ChatProviderRow {
  apiKey?: string;
}

const lbl: React.CSSProperties = { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 13, color: 'var(--muted)' };
const muted: React.CSSProperties = { fontSize: 12, color: 'var(--faint)' };
const ok = 'var(--ok)';
const bad = 'var(--danger)';

/** Chat providers carry no built-in vendors: the owner picks a wire format and supplies the endpoint. */
const CHAT_FORMATS = [
  { value: 'openai', label: 'Chat Completions (/chat/completions)' },
  { value: 'anthropic', label: 'Messages (/messages)' },
  { value: 'gemini', label: 'generateContent (/models/…:streamGenerateContent)' },
];
const formatLabel = (v: string) => CHAT_FORMATS.find((f) => f.value === v)?.label.split(' (')[0] ?? 'Chat Completions';
const chatFormatOf = (v: string) => (CHAT_FORMATS.some((f) => f.value === v) ? v : 'openai');
const hostOf = (u?: string) => {
  try {
    return u ? new URL(u).host : '';
  } catch {
    return '';
  }
};
const modelsOf = (p: ChatProviderRow) => (p.models?.length ? p.models : p.model ? [p.model] : []);

/** All models the owner enabled, for pickers elsewhere. */
export function allChatModels(list: ChatProviderRow[]): string[] {
  return [...new Set(list.filter((p) => p.enabled).flatMap(modelsOf))];
}

function toPayload(p: Draft) {
  const models = modelsOf(p);
  return {
    id: p.id,
    provider: chatFormatOf(p.provider),
    name: p.name.trim() || hostOf(p.baseUrl) || p.id,
    baseUrl: p.baseUrl?.trim() || undefined,
    models,
    model: models[0] ?? '',
    vaultSecret: p.vaultSecret || undefined,
    apiKey: p.apiKey?.trim() || undefined,
    enabled: p.enabled,
  };
}

function TestResult({ r }: { r: { ok: boolean; text: string } | null }) {
  if (!r) return null;
  return <div style={{ fontSize: 13, color: r.ok ? ok : bad, wordBreak: 'break-word' }}>{r.text}</div>;
}

// ── chat ────────────────────────────────────────────────────────────────────

function ChatProviderForm(props: { initial: Draft; isNew: boolean; onSave: (d: Draft) => Promise<void>; onCancel: () => void }) {
  const [d, setD] = useState<Draft>(props.initial);
  const [available, setAvailable] = useState<string[]>([]);
  const [filter, setFilter] = useState('');
  const [manual, setManual] = useState('');
  const [busy, setBusy] = useState<'' | 'fetch' | 'test' | 'save'>('');
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [testModel, setTestModel] = useState('');
  const selected = modelsOf(d);
  const set = (patch: Partial<Draft>) => setD((x) => ({ ...x, ...patch }));
  const setModels = (models: string[]) => set({ models, model: models[0] ?? '' });
  const toggle = (m: string) => setModels(selected.includes(m) ? selected.filter((x) => x !== m) : [...selected, m]);

  const fetchModels = async () => {
    if (!d.baseUrl?.trim()) return setResult({ ok: false, text: 'Enter the Base URL first.' });
    setBusy('fetch');
    setResult(null);
    try {
      const r = await api<{ models: { id: string }[]; error?: string }>('/providers/chat/models', { method: 'POST', body: JSON.stringify({ provider: toPayload(d) }) });
      if (r.error) setResult({ ok: false, text: `Could not list models: ${r.error}` });
      else if (!r.models.length) setResult({ ok: false, text: 'The endpoint returned no models. Add model ids by hand below.' });
      else setResult({ ok: true, text: `${r.models.length} models available. Tick the ones you want to use.` });
      setAvailable([...new Set(r.models.map((m) => m.id))].sort());
    } catch (e: any) {
      setResult({ ok: false, text: e.message });
    } finally {
      setBusy('');
    }
  };

  const test = async () => {
    const model = testModel || selected[0];
    if (!d.baseUrl?.trim()) return setResult({ ok: false, text: 'Enter the Base URL first.' });
    if (!model) return setResult({ ok: false, text: 'Select at least one model to test.' });
    setBusy('test');
    setResult(null);
    try {
      const r = await api<{ ok: boolean; detail?: string; error?: string; ms: number }>('/providers/chat/test', { method: 'POST', body: JSON.stringify({ provider: toPayload(d), model }) });
      setResult(r.ok ? { ok: true, text: `Works (${r.ms} ms) — ${r.detail}` } : { ok: false, text: `Failed: ${r.error}` });
    } catch (e: any) {
      setResult({ ok: false, text: e.message });
    } finally {
      setBusy('');
    }
  };

  const save = async () => {
    if (!d.name.trim()) return setResult({ ok: false, text: 'Give the provider a name.' });
    if (!d.baseUrl?.trim()) return setResult({ ok: false, text: 'Base URL is required.' });
    if (!hostOf(d.baseUrl)) return setResult({ ok: false, text: 'Base URL is not a valid URL.' });
    if (!d.hasKey && !d.apiKey?.trim()) return setResult({ ok: false, text: 'Enter the API key.' });
    if (!selected.length) return setResult({ ok: false, text: 'Select or add at least one model.' });
    setBusy('save');
    try {
      await props.onSave(d);
    } catch (e: any) {
      setResult({ ok: false, text: e.message });
      setBusy('');
    }
  };

  const shown = useMemo(() => {
    const f = filter.trim().toLowerCase();
    return available.filter((m) => !f || m.toLowerCase().includes(f));
  }, [available, filter]);

  return (
    <div style={{ border: '1px solid #3730a3', borderRadius: 10, padding: 14, marginBottom: 12, display: 'grid', gap: 12 }}>
      <div style={{ fontWeight: 600, color: 'var(--text)' }}>{props.isNew ? 'New provider' : `Edit ${props.initial.name}`}</div>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
        <label style={lbl}>
          Name
          <Input placeholder="anything you like" value={d.name} onChange={(e) => set({ name: e.target.value })} />
        </label>
        <label style={lbl}>
          API format
          <Select value={chatFormatOf(d.provider)} onChange={(e) => set({ provider: e.target.value })}>
            {CHAT_FORMATS.map((f) => <option key={f.value} value={f.value}>{f.label}</option>)}
          </Select>
        </label>
      </div>
      <label style={lbl}>
        Base URL
        <Input placeholder="https://your-endpoint/v1" value={d.baseUrl ?? ''} onChange={(e) => set({ baseUrl: e.target.value })} />
        <span style={muted}>The API root (…/v1) or the full endpoint URL — both work.</span>
      </label>
      <label style={lbl}>
        API key {d.hasKey && !d.apiKey ? <span style={{ color: ok }}>· saved — leave empty to keep it</span> : null}
        <Input type="password" autoComplete="new-password" placeholder={d.hasKey ? '•••••••• (saved)' : 'paste your key'} value={d.apiKey ?? ''} onChange={(e) => set({ apiKey: e.target.value })} />
      </label>

      <div style={{ display: 'grid', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span style={{ fontSize: 13, color: 'var(--muted)' }}>Models ({selected.length} selected)</span>
          <Button variant="ghost" onClick={fetchModels} disabled={!!busy} style={{ marginLeft: 'auto' }}>{busy === 'fetch' ? 'Loading…' : 'Fetch models'}</Button>
        </div>
        {selected.length > 0 && (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            {selected.map((m) => (
              <span key={m} style={{ background: 'var(--chip-bg)', color: 'var(--chip-text)', borderRadius: 999, padding: '2px 10px', fontSize: 12, display: 'inline-flex', gap: 6, alignItems: 'center' }}>
                {m}
                <button onClick={() => toggle(m)} style={{ background: 'none', border: 0, color: 'var(--accent-text)', cursor: 'pointer', padding: 0 }} aria-label={`remove ${m}`}>×</button>
              </span>
            ))}
          </div>
        )}
        {available.length > 0 && (
          <div style={{ border: '1px solid var(--border)', borderRadius: 8, padding: 8 }}>
            <div style={{ display: 'flex', gap: 8, marginBottom: 6 }}>
              <Input placeholder="filter models" value={filter} onChange={(e) => setFilter(e.target.value)} style={{ flex: 1 }} />
              <Button variant="ghost" onClick={() => setModels([...new Set([...selected, ...shown])])}>Select shown</Button>
              <Button variant="ghost" onClick={() => setModels(selected.filter((m) => !shown.includes(m)))}>Clear shown</Button>
            </div>
            <div style={{ maxHeight: 220, overflowY: 'auto', display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(240px, 1fr))', gap: 2 }}>
              {shown.map((m) => (
                <label key={m} style={{ fontSize: 13, color: 'var(--text-2)', display: 'flex', gap: 6, alignItems: 'center', padding: '2px 4px' }}>
                  <input type="checkbox" checked={selected.includes(m)} onChange={() => toggle(m)} /> {m}
                </label>
              ))}
            </div>
          </div>
        )}
        <div style={{ display: 'flex', gap: 8 }}>
          <Input
            placeholder="or type a model id and press Add"
            value={manual}
            onChange={(e) => setManual(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && manual.trim()) {
                setModels([...new Set([...selected, manual.trim()])]);
                setManual('');
              }
            }}
            style={{ flex: 1 }}
          />
          <Button variant="ghost" disabled={!manual.trim()} onClick={() => { setModels([...new Set([...selected, manual.trim()])]); setManual(''); }}>Add</Button>
        </div>
      </div>

      <TestResult r={result} />
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        {selected.length > 1 && (
          <Select value={testModel || selected[0]} onChange={(e) => setTestModel(e.target.value)} style={{ maxWidth: 260 }}>
            {selected.map((m) => <option key={m} value={m}>{m}</option>)}
          </Select>
        )}
        <Button variant="ghost" onClick={test} disabled={!!busy}>{busy === 'test' ? 'Testing…' : 'Test'}</Button>
        <div style={{ marginLeft: 'auto', display: 'flex', gap: 8 }}>
          <Button variant="ghost" onClick={props.onCancel} disabled={busy === 'save'}>Cancel</Button>
          <Button onClick={save} disabled={!!busy}>{busy === 'save' ? 'Saving…' : 'Save provider'}</Button>
        </div>
      </div>
    </div>
  );
}

export function ChatProviders({ onChanged }: { onChanged?: (list: ChatProviderRow[]) => void }) {
  const [list, setList] = useState<ChatProviderRow[]>([]);
  const [editing, setEditing] = useState<Draft | null>(null);
  const [isNew, setIsNew] = useState(false);
  const [msg, setMsg] = useState('');

  const load = async () => {
    const l = await api<ChatProviderRow[]>('/providers/chat').catch(() => [] as ChatProviderRow[]);
    setList(l);
    onChanged?.(l);
  };
  useEffect(() => { load(); }, []);

  const persist = async (next: Draft[]) => {
    await api('/providers/chat', { method: 'PUT', body: JSON.stringify({ list: next.map(toPayload) }) });
    await load();
  };

  const saveDraft = async (d: Draft) => {
    const others = list.filter((p) => p.id !== d.id);
    const next = isNew ? [...list, d] : list.map((p) => (p.id === d.id ? d : p));
    if (others.some((p) => p.name.trim().toLowerCase() === d.name.trim().toLowerCase())) throw new Error('Another provider already has this name.');
    await persist(next);
    setEditing(null);
    setMsg(`Saved ${d.name}.`);
  };

  const remove = async (p: ChatProviderRow) => {
    if (!confirm(`Delete provider "${p.name}"?`)) return;
    await persist(list.filter((x) => x.id !== p.id)).catch((e) => setMsg(e.message));
  };
  const toggleEnabled = async (p: ChatProviderRow) => {
    await persist(list.map((x) => (x.id === p.id ? { ...x, enabled: !x.enabled } : x))).catch((e) => setMsg(e.message));
  };

  return (
    <Card
      title="Chat models"
      actions={
        !editing && (
          <Button onClick={() => { setIsNew(true); setMsg(''); setEditing({ id: `chat-${Date.now().toString(36)}`, provider: 'openai', name: '', model: '', models: [], baseUrl: '', enabled: true }); }}>
            Add provider
          </Button>
        )
      }
    >
      {editing && <ChatProviderForm key={editing.id} initial={editing} isNew={isNew} onSave={saveDraft} onCancel={() => setEditing(null)} />}
      {!list.length && !editing && <div style={{ fontSize: 13, color: 'var(--faint)' }}>No chat provider yet. Add one with your endpoint, key and models.</div>}
      {list.map((p) => (
        <div key={p.id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 0', borderTop: '1px solid var(--border)', opacity: p.enabled ? 1 : 0.55 }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ color: 'var(--text)', fontWeight: 600 }}>{p.name}</div>
            <div style={muted}>
              {formatLabel(chatFormatOf(p.provider))} · {hostOf(p.baseUrl) || 'no Base URL'} · {modelsOf(p).length} model{modelsOf(p).length === 1 ? '' : 's'} · {p.hasKey ? 'key saved' : <span style={{ color: bad }}>no key</span>}
            </div>
            {modelsOf(p).length > 0 && <div style={{ ...muted, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{modelsOf(p).join(', ')}</div>}
          </div>
          <label style={{ fontSize: 13, color: 'var(--text-2)', display: 'flex', gap: 4, alignItems: 'center' }}>
            <input type="checkbox" checked={p.enabled} onChange={() => toggleEnabled(p)} /> Enabled
          </label>
          <Button variant="ghost" disabled={!!editing} onClick={() => { setIsNew(false); setMsg(''); setEditing({ ...p, models: modelsOf(p) }); }}>Edit</Button>
          <Button variant="danger" disabled={!!editing} onClick={() => remove(p)}>Delete</Button>
        </div>
      ))}
      {msg && <div style={{ fontSize: 13, color: msg.startsWith('Saved') ? ok : bad, marginTop: 8 }}>{msg}</div>}
    </Card>
  );
}

// ── embedding / rerank (one service each) ──────────────────────────────────

const SERVICES = {
  embedding: [
    { value: 'cohere', label: 'Cohere', url: 'https://api.cohere.com/v2/embed', model: 'embed-multilingual-v3.0' },
    { value: 'voyage', label: 'Voyage AI', url: 'https://api.voyageai.com/v1/embeddings', model: 'voyage-3' },
    { value: 'jina', label: 'Jina AI', url: 'https://api.jina.ai/v1/embeddings', model: 'jina-embeddings-v3' },
    { value: 'custom', label: 'Custom (/embeddings format)', url: '', model: '' },
  ],
  rerank: [
    { value: 'cohere', label: 'Cohere', url: 'https://api.cohere.com/v2/rerank', model: 'rerank-v3.5' },
    { value: 'jina', label: 'Jina AI', url: 'https://api.jina.ai/v1/rerank', model: 'jina-reranker-v2-base-multilingual' },
    { value: 'custom', label: 'Custom (/rerank format)', url: '', model: '' },
  ],
} as const;

interface ServiceCfg {
  id: string;
  provider: string;
  name: string;
  model: string;
  baseUrl?: string;
  dim?: number;
  vaultSecret?: string;
  enabled: boolean;
  hasKey?: boolean;
  apiKey?: string;
}

export function SingleService({ kind }: { kind: 'embedding' | 'rerank' }) {
  const services = SERVICES[kind];
  const blank: ServiceCfg = { id: kind, provider: services[0].value, name: services[0].label, model: '', baseUrl: '', enabled: true };
  const [cfg, setCfg] = useState<ServiceCfg>(blank);
  const [configured, setConfigured] = useState(false);
  const [busy, setBusy] = useState<'' | 'test' | 'save'>('');
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);

  const load = async () => {
    const l = await api<ServiceCfg[]>(`/providers/${kind}`).catch(() => [] as ServiceCfg[]);
    const first = l[0];
    setConfigured(!!first);
    const known = first && services.some((s) => s.value === first.provider);
    setCfg(first ? { ...first, provider: known ? first.provider : 'custom', apiKey: '' } : blank);
  };
  useEffect(() => { load(); }, [kind]);

  const svc = services.find((s) => s.value === cfg.provider) ?? services[services.length - 1];
  const isCustom = !svc.url;
  const set = (patch: Partial<ServiceCfg>) => setCfg((c) => ({ ...c, ...patch }));
  const payload = () => ({
    id: cfg.id || kind,
    provider: cfg.provider,
    name: svc.label,
    model: cfg.model.trim(),
    baseUrl: cfg.baseUrl?.trim() || undefined,
    dim: kind === 'embedding' && cfg.dim ? Number(cfg.dim) : undefined,
    vaultSecret: cfg.vaultSecret || undefined,
    apiKey: cfg.apiKey?.trim() || undefined,
    enabled: true,
  });
  const check = () => {
    if (isCustom && !cfg.baseUrl?.trim()) return 'Base URL is required for a custom service.';
    if (cfg.baseUrl?.trim() && !hostOf(cfg.baseUrl)) return 'Base URL is not a valid URL.';
    if (isCustom && !cfg.model.trim()) return 'Model id is required for a custom service.';
    if (!cfg.hasKey && !cfg.apiKey?.trim()) return 'Enter the API key.';
    return '';
  };

  const test = async () => {
    const err = check();
    if (err) return setResult({ ok: false, text: err });
    setBusy('test');
    setResult(null);
    try {
      const r = await api<{ ok: boolean; detail?: string; error?: string; ms: number }>(`/providers/${kind}/test`, { method: 'POST', body: JSON.stringify({ provider: payload() }) });
      setResult(r.ok ? { ok: true, text: `Works (${r.ms} ms) — ${r.detail}` } : { ok: false, text: `Failed: ${r.error}` });
    } catch (e: any) {
      setResult({ ok: false, text: e.message });
    } finally {
      setBusy('');
    }
  };
  const save = async () => {
    const err = check();
    if (err) return setResult({ ok: false, text: err });
    setBusy('save');
    try {
      await api(`/providers/${kind}`, { method: 'PUT', body: JSON.stringify({ list: [payload()] }) });
      await load();
      setResult({ ok: true, text: 'Saved.' });
    } catch (e: any) {
      setResult({ ok: false, text: e.message });
    } finally {
      setBusy('');
    }
  };
  const disable = async () => {
    if (!confirm(`Turn off ${kind === 'embedding' ? 'embeddings' : 'reranking'}?`)) return;
    await api(`/providers/${kind}`, { method: 'PUT', body: JSON.stringify({ list: [] }) });
    await load();
    setResult({ ok: true, text: 'Turned off.' });
  };

  return (
    <Card title={kind === 'embedding' ? 'Embeddings — used by memory and the knowledge base' : 'Rerank — optional, improves knowledge-base search'}>
      <div style={{ display: 'grid', gap: 10, maxWidth: 720 }}>
        <div style={{ ...muted, marginTop: -6 }}>{configured ? `Active: ${svc.label}${cfg.model ? ` · ${cfg.model}` : ''}` : 'Not configured.'}</div>
        <label style={lbl}>
          Service
          <Select value={cfg.provider} onChange={(e) => set({ provider: e.target.value, model: '', baseUrl: '', dim: undefined })}>
            {services.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
          </Select>
        </label>
        <label style={lbl}>
          {isCustom ? 'Base URL' : 'Base URL (optional — only to use a proxy)'}
          <Input placeholder={svc.url || 'https://your-endpoint/v1'} value={cfg.baseUrl ?? ''} onChange={(e) => set({ baseUrl: e.target.value })} />
        </label>
        <label style={lbl}>
          API key {cfg.hasKey && !cfg.apiKey ? <span style={{ color: ok }}>· saved — leave empty to keep it</span> : null}
          <Input type="password" autoComplete="new-password" placeholder={cfg.hasKey ? '•••••••• (saved)' : 'paste your key'} value={cfg.apiKey ?? ''} onChange={(e) => set({ apiKey: e.target.value })} />
        </label>
        <div style={{ display: 'grid', gridTemplateColumns: kind === 'embedding' ? '1fr 180px' : '1fr', gap: 10 }}>
          <label style={lbl}>
            {isCustom ? 'Model' : 'Model (optional)'}
            <Input placeholder={svc.model ? `default: ${svc.model}` : 'model id'} value={cfg.model} onChange={(e) => set({ model: e.target.value })} />
          </label>
          {kind === 'embedding' && (
            <label style={lbl}>
              Dimensions (optional)
              <Input placeholder="model default" value={cfg.dim ?? ''} onChange={(e) => set({ dim: Number(e.target.value.replace(/\D/g, '')) || undefined })} />
            </label>
          )}
        </div>
        {kind === 'embedding' && <div style={muted}>Leave Dimensions empty unless the model supports shortened vectors. Changing the model later means re-indexing stored memories and documents.</div>}
        <TestResult r={result} />
        <div style={{ display: 'flex', gap: 8 }}>
          <Button variant="ghost" onClick={test} disabled={!!busy}>{busy === 'test' ? 'Testing…' : 'Test'}</Button>
          <Button onClick={save} disabled={!!busy}>{busy === 'save' ? 'Saving…' : 'Save'}</Button>
          {configured && <Button variant="danger" onClick={disable} disabled={!!busy} style={{ marginLeft: 'auto' }}>Turn off</Button>}
        </div>
      </div>
    </Card>
  );
}
