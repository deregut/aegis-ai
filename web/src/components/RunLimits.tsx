import { useEffect, useState } from 'react';
import { api } from '../api/client';
import { Button, Card, Input } from './ui';

const MODES: [string, string, number][] = [
  ['readonly', 'Read-only', 50],
  ['smart', 'Smart', 300],
  ['root', 'Full access', 2000],
];

/** Settings card: tool steps per permission mode, default reply length, context window per model. */
export default function RunLimits({ models }: { models: string[] }) {
  const [steps, setSteps] = useState<Record<string, string>>({});
  const [maxOut, setMaxOut] = useState('');
  const [ctx, setCtx] = useState<Record<string, string>>({});
  const [msg, setMsg] = useState('');

  useEffect(() => {
    api<Record<string, any>>('/settings')
      .then((s) => {
        const rl = s.run_limits ?? {};
        setSteps(Object.fromEntries(MODES.map(([k]) => [k, rl.steps?.[k] ? String(rl.steps[k]) : ''])));
        setMaxOut(rl.maxOutputTokens ? String(rl.maxOutputTokens) : '');
        setCtx(Object.fromEntries(Object.entries(s.model_context ?? {}).map(([k, v]) => [k, String(v)])));
      })
      .catch(() => {});
  }, []);

  const int = (v: string) => (v.trim() ? Math.floor(Number(v)) : undefined);
  const save = async () => {
    setMsg('');
    try {
      const st: Record<string, number> = {};
      for (const [k, label] of MODES) {
        const n = int(steps[k] ?? '');
        if (n === undefined) continue;
        if (!(n >= 1 && n <= 10000)) throw new Error(`${label}: steps must be 1–10000`);
        st[k] = n;
      }
      const mo = int(maxOut);
      if (mo !== undefined && !(mo >= 1)) throw new Error('Max output tokens must be a positive number');
      const mc: Record<string, number> = {};
      for (const [k, v] of Object.entries(ctx)) {
        const n = int(v);
        if (n === undefined) continue;
        if (!(n >= 1000)) throw new Error(`Context window for ${k} must be at least 1000`);
        mc[k] = n;
      }
      await api('/settings', { method: 'PUT', body: JSON.stringify({ run_limits: { steps: st, ...(mo ? { maxOutputTokens: mo } : {}) }, model_context: mc }) });
      setMsg('Saved. Applies from the next message.');
    } catch (e: any) {
      setMsg(e.message);
    }
  };

  const ctxModels = [...new Set([...models, ...Object.keys(ctx)])];
  return (
    <Card title="Run limits" actions={<Button onClick={save}>Save</Button>}>
      <div style={{ display: 'grid', gap: 14, maxWidth: 720, fontSize: 13, color: 'var(--muted)' }}>
        <div>
          <div style={{ color: 'var(--text)', marginBottom: 4 }}>Max tool steps per message</div>
          How many tool calls the assistant may chain in one answer before it stops. Empty = built-in value.
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 10, marginTop: 8 }}>
            {MODES.map(([k, label, def]) => (
              <label key={k} style={lbl}>
                {label}
                <Input inputMode="numeric" placeholder={String(def)} value={steps[k] ?? ''} onChange={(e) => setSteps({ ...steps, [k]: e.target.value.replace(/\D/g, '') })} />
              </label>
            ))}
          </div>
        </div>
        <label style={lbl}>
          <span style={{ color: 'var(--text)' }}>Max output tokens per reply</span>
          Default length cap sent to the model. An agent's own setting wins. Empty = model default.
          <Input inputMode="numeric" placeholder="model default" value={maxOut} onChange={(e) => setMaxOut(e.target.value.replace(/\D/g, ''))} style={{ maxWidth: 240 }} />
        </label>
        <div>
          <div style={{ color: 'var(--text)', marginBottom: 4 }}>Context window per model (tokens)</div>
          How much history is sent before older messages are summarised. Set it to what your endpoint actually allows. Empty = 128,000 or the known size for that model.
          {ctxModels.length ? (
            <div style={{ display: 'grid', gap: 6, marginTop: 8 }}>
              {ctxModels.map((m) => (
                <div key={m} style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  <span style={{ flex: 1, minWidth: 0, color: 'var(--text-2)', overflow: 'hidden', textOverflow: 'ellipsis' }}>{m}</span>
                  <Input inputMode="numeric" placeholder="auto" value={ctx[m] ?? ''} onChange={(e) => setCtx({ ...ctx, [m]: e.target.value.replace(/\D/g, '') })} style={{ width: 160 }} />
                </div>
              ))}
            </div>
          ) : (
            <div style={{ marginTop: 6 }}>Add a chat provider first.</div>
          )}
        </div>
        {msg && <div style={{ color: msg.startsWith('Saved') ? 'var(--ok-2)' : 'var(--danger)' }}>{msg}</div>}
      </div>
    </Card>
  );
}

const lbl: React.CSSProperties = { display: 'flex', flexDirection: 'column', gap: 4 };
