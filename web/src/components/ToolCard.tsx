import { useState } from 'react';
import { t } from '../i18n';

export interface ToolCallState {
  id: string;
  name: string;
  arguments: string;
  status: 'pending' | 'running' | 'done' | 'error';
  result?: string;
}

export function ToolCard({ call, onApprove }: { call: ToolCallState; onApprove?: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  const color = call.status === 'error' ? 'var(--danger)' : call.status === 'running' ? 'var(--warn)' : call.status === 'done' ? 'var(--ok)' : 'var(--muted-2)';
  return (
    <div style={{ border: '1px solid var(--border)', borderRadius: 8, margin: '6px 0', background: 'var(--panel-2)', overflow: 'hidden' }}>
      <button
        onClick={() => setOpen(!open)}
        style={{ width: '100%', textAlign: 'left', padding: '8px 12px', background: 'transparent', border: 'none', color: 'var(--text)', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}
      >
        <span style={{ width: 8, height: 8, borderRadius: 99, background: color, display: 'inline-block' }} />
        <span style={{ fontWeight: 600 }}>{call.name}</span>
        <span style={{ marginLeft: 'auto', color: 'var(--faint)' }}>{t('common.view')}</span>
      </button>
      {open && (
        <div style={{ padding: '0 12px 12px', fontSize: 12 }}>
          <div style={{ color: 'var(--muted)', marginBottom: 4 }}>input</div>
          <pre style={{ background: 'var(--panel)', padding: 8, borderRadius: 6, overflowX: 'auto', whiteSpace: 'pre-wrap' }}>{call.arguments}</pre>
          {call.result !== undefined && (
            <>
              <div style={{ color: 'var(--muted)', margin: '8px 0 4px' }}>output</div>
              <pre style={{ background: 'var(--panel)', padding: 8, borderRadius: 6, overflowX: 'auto', whiteSpace: 'pre-wrap', color: call.status === 'error' ? 'var(--danger)' : 'var(--text-2b)' }}>{call.result}</pre>
            </>
          )}
          {call.status === 'pending' && onApprove && (
            <button onClick={() => onApprove(call.id)} style={{ marginTop: 8, background: '#3730a3', color: '#fff', border: 'none', borderRadius: 6, padding: '6px 14px', cursor: 'pointer' }}>
              {t('common.approve')}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
