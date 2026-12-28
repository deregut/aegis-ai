import { useState } from 'react';
import { api } from '../api/client';
import { Button, Input } from './ui';

export interface Approval {
  id: string;
  kind: 'tool' | 'question';
  tool: string;
  input: any;
  status: string;
  conversationId?: string | null;
  projectId?: string | null;
  agentId?: string | null;
  createdAt: string;
}

/** One pending approval (tool call) or question from ask_user, with its decision controls. */
export function ApprovalItem({ a, onDone }: { a: Approval; onDone?: () => void }) {
  const [answer, setAnswer] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const decide = async (decision: 'approve' | 'deny', text?: string) => {
    setBusy(true);
    setErr('');
    try {
      await api(`/approvals/${a.id}/decide`, { method: 'POST', body: JSON.stringify({ decision, ...(text !== undefined ? { answer: text } : {}) }) });
      onDone?.();
    } catch (e: any) {
      setErr(String(e?.message ?? e));
    } finally {
      setBusy(false);
    }
  };
  const isQuestion = a.kind === 'question';
  const choices: string[] = Array.isArray(a.input?.choices) ? a.input.choices : [];
  return (
    <div style={{ border: '1px solid var(--warn-border)', background: 'var(--warn-bg)', borderRadius: 8, padding: 12, margin: '8px 0', fontSize: 13 }}>
      <div style={{ color: 'var(--warn)', fontWeight: 600, marginBottom: 6 }}>
        {isQuestion ? 'The agent asks:' : `Approve tool "${a.tool}"?`}
      </div>
      {isQuestion ? (
        <div style={{ color: 'var(--text)', marginBottom: 8, whiteSpace: 'pre-wrap' }}>{a.input?.question}</div>
      ) : (
        <pre style={{ background: 'var(--panel)', padding: 8, borderRadius: 6, whiteSpace: 'pre-wrap', maxHeight: 220, overflow: 'auto', color: 'var(--text-2b)' }}>{JSON.stringify(a.input, null, 2)}</pre>
      )}
      {isQuestion && (
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 8 }}>
          {choices.map((c) => (
            <Button key={c} variant="ghost" disabled={busy} onClick={() => decide('approve', c)}>{c}</Button>
          ))}
          <Input placeholder="Your answer…" value={answer} onChange={(e) => setAnswer(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && answer.trim() && decide('approve', answer.trim())} style={{ flex: 1, minWidth: 200 }} />
        </div>
      )}
      <div style={{ display: 'flex', gap: 8 }}>
        {isQuestion ? (
          <Button disabled={busy || !answer.trim()} onClick={() => decide('approve', answer.trim())}>Answer</Button>
        ) : (
          <Button disabled={busy} onClick={() => decide('approve')}>Approve</Button>
        )}
        <Button variant="danger" disabled={busy} onClick={() => decide('deny')}>{isQuestion ? 'Decline' : 'Deny'}</Button>
      </div>
      {err && <div style={{ color: 'var(--danger)', marginTop: 6 }}>{err}</div>}
    </div>
  );
}
