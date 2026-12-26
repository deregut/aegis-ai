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
  const color = call.status === 'error' ? '#f87171' : call.status === 'running' ? '#fbbf24' : call.status === 'done' ? '#4ade80' : '#94a3b8';
  return (
    <div style={{ border: '1px solid #1f2937', borderRadius: 8, margin: '6px 0', background: '#0f172a', overflow: 'hidden' }}>
      <button
        onClick={() => setOpen(!open)}
        style={{ width: '100%', textAlign: 'left', padding: '8px 12px', background: 'transparent', border: 'none', color: '#e5e7eb', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}
      >
        <span style={{ width: 8, height: 8, borderRadius: 99, background: color, display: 'inline-block' }} />
        <span style={{ fontWeight: 600 }}>{call.name}</span>
        <span style={{ marginLeft: 'auto', color: '#6b7280' }}>{t('common.view')}</span>
      </button>
      {open && (
        <div style={{ padding: '0 12px 12px', fontSize: 12 }}>
          <div style={{ color: '#9ca3af', marginBottom: 4 }}>input</div>
          <pre style={{ background: '#111827', padding: 8, borderRadius: 6, overflowX: 'auto', whiteSpace: 'pre-wrap' }}>{call.arguments}</pre>
          {call.result !== undefined && (
            <>
              <div style={{ color: '#9ca3af', margin: '8px 0 4px' }}>output</div>
              <pre style={{ background: '#111827', padding: 8, borderRadius: 6, overflowX: 'auto', whiteSpace: 'pre-wrap', color: call.status === 'error' ? '#f87171' : '#d1d5db' }}>{call.result}</pre>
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
