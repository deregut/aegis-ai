import { useEffect, useState } from 'react';
import { api } from '../api/client';
import { Card, Empty, PageHeader, Select } from '../components/ui';

export interface ToolInfo {
  name: string;
  description: string;
  source: 'builtin' | 'mcp';
  readonly: boolean;
  smart: 'auto' | 'ask' | 'depends';
  policy: 'default' | 'auto' | 'ask' | 'off';
}

const SMART: Record<ToolInfo['smart'], string> = {
  auto: 'Runs automatically',
  ask: 'Asks you first',
  depends: 'Asks only for risky calls',
};
const DEPENDS_NOTE: Record<string, string> = {
  http_request: 'GET/HEAD to public URLs run automatically; POST/PUT/DELETE or requests that use a vault secret ask first.',
};

export function useTools() {
  const [tools, setTools] = useState<ToolInfo[]>([]);
  const load = () => api<ToolInfo[]>('/tools').then(setTools).catch(() => {});
  useEffect(() => {
    load();
  }, []);
  return { tools, reload: load };
}

export default function ToolsPage() {
  const { tools, reload } = useTools();
  const [err, setErr] = useState('');

  const setPolicy = async (name: string, policy: string) => {
    setErr('');
    try {
      await api('/tools/policy', { method: 'PUT', body: JSON.stringify({ [name]: policy }) });
      reload();
    } catch (e: any) {
      setErr(e.message);
    }
  };

  const groups: [string, ToolInfo[]][] = [
    ['Built-in tools', tools.filter((t) => t.source === 'builtin')],
    ['MCP tools (from your MCP servers)', tools.filter((t) => t.source === 'mcp')],
  ];

  return (
    <div>
      <PageHeader title="Tools">
        Everything the assistant and agents can do. Permission modes: <b>Read-only</b> only offers tools that never change anything. <b>Smart</b> runs everyday work (reading, searching, writing files in the chat's own project, memory, code) without asking, and asks you only before risky actions. <b>Full access</b> never asks. Override any tool here: always run it, always ask, or switch it off. Each agent can also be limited to a subset of tools on the Agents page.
      </PageHeader>
      {err && <div style={{ color: '#f87171', fontSize: 13, marginBottom: 8 }}>{err}</div>}
      {!tools.length && <Empty>Loading tools…</Empty>}
      {groups.map(([title, list]) =>
        list.length ? (
          <Card key={title} title={title}>
            {list.map((t, i) => {
              const effective = t.policy === 'off' ? 'Switched off' : t.policy === 'auto' ? 'Runs automatically' : t.policy === 'ask' ? 'Asks you first' : SMART[t.smart];
              return (
                <div key={t.name} style={{ display: 'flex', gap: 12, alignItems: 'flex-start', padding: '10px 0', borderTop: i ? '1px solid #1f2937' : 'none', flexWrap: 'wrap' }}>
                  <div style={{ flex: '1 1 320px', minWidth: 0 }}>
                    <div style={{ fontFamily: 'ui-monospace, monospace', fontSize: 13, color: '#e5e7eb' }}>{t.name}</div>
                    <div style={{ fontSize: 13, color: '#94a3b8', marginTop: 2 }}>{t.description}</div>
                    {t.smart === 'depends' && t.policy === 'default' && DEPENDS_NOTE[t.name] && <div style={{ fontSize: 12, color: '#64748b', marginTop: 2 }}>{DEPENDS_NOTE[t.name]}</div>}
                  </div>
                  <div style={{ width: 220, fontSize: 12, color: '#94a3b8' }}>
                    <div>
                      Smart mode: <span style={{ color: t.policy === 'off' ? '#f87171' : effective.startsWith('Runs') ? '#34d399' : '#fbbf24' }}>{effective}</span>
                    </div>
                    <div>Read-only mode: {t.readonly && t.policy !== 'off' ? 'available' : 'not available'}</div>
                  </div>
                  <Select value={t.policy} onChange={(e) => setPolicy(t.name, e.target.value)} style={{ width: 170 }}>
                    <option value="default">Default</option>
                    <option value="auto">Always run (no asking)</option>
                    <option value="ask">Always ask first</option>
                    <option value="off">Off</option>
                  </Select>
                </div>
              );
            })}
          </Card>
        ) : null,
      )}
    </div>
  );
}
