import { useEffect, useState } from 'react';
import { NavLink, Outlet, useLocation } from 'react-router-dom';
import { t } from '../i18n';
import { useMobile, usePersistedFlag } from './useMobile';
import { api } from '../api/client';
import { notify } from '../lib/notify';

const NAV: { group: string; items: [string, string][] }[] = [
  { group: 'Workspace', items: [['chat', 'nav.chat'], ['projects', 'nav.projects'], ['agents', 'nav.agents'], ['files', 'nav.files'], ['kb', 'nav.kb'], ['memory', 'nav.memory']] },
  { group: 'Automation', items: [['console', 'nav.console'], ['schedules', 'nav.schedules'], ['tools', 'nav.tools'], ['skills', 'nav.skills'], ['mcp', 'nav.mcp']] },
  { group: 'System', items: [['settings', 'nav.settings'], ['vault', 'nav.vault'], ['usage', 'nav.usage'], ['panel', 'nav.panel'], ['backup', 'nav.backup']] },
];

export const iconBtn: React.CSSProperties = {
  background: 'transparent',
  border: '1px solid #1f2937',
  borderRadius: 8,
  color: '#cbd5e1',
  cursor: 'pointer',
  padding: '6px 10px',
  fontSize: 15,
  lineHeight: 1,
};

export default function Layout() {
  const mobile = useMobile();
  const loc = useLocation();
  const [deskOpen, setDeskOpen] = usePersistedFlag('aegis.nav.open', true);
  const [mobileOpen, setMobileOpen] = useState(false);
  const open = mobile ? mobileOpen : deskOpen;
  const setOpen = (v: boolean) => (mobile ? setMobileOpen(v) : setDeskOpen(v));

  // On phones the menu closes after choosing a page.
  useEffect(() => { setMobileOpen(false); }, [loc.pathname]);
  // pending approvals: badge in the nav + a desktop notification when a new one arrives in the background
  const [pendingApprovals, setPendingApprovals] = useState(0);
  useEffect(() => {
    let last = -1;
    const poll = () =>
      api<{ items: unknown[]; total?: number }>('/approvals')
        .then((r) => {
          const n = r.total ?? r.items.length;
          if (last >= 0 && n > last) notify('Aegis AI: approval needed', 'An agent is waiting for your approval.');
          last = n;
          setPendingApprovals(n);
        })
        .catch(() => {});
    poll();
    const iv = setInterval(poll, 15_000);
    return () => clearInterval(iv);
  }, []);

  const current = NAV.flatMap((g) => g.items).find(([p]) => loc.pathname.startsWith(`/${p}`));

  const sidebar = (
    <aside
      style={{
        width: 220,
        background: '#0d1526',
        borderRight: '1px solid #1f2937',
        padding: '12px 8px',
        overflowY: 'auto',
        flexShrink: 0,
        ...(mobile ? { position: 'fixed', top: 0, bottom: 0, left: 0, zIndex: 40, boxShadow: '0 0 40px rgba(0,0,0,0.6)' } : {}),
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', padding: '4px 6px 12px 10px' }}>
        <div style={{ fontWeight: 700, fontSize: 16, color: '#a5b4fc', flex: 1 }}>{t('app.name')}</div>
        <button onClick={() => setOpen(false)} style={iconBtn} title="Hide menu" aria-label="Hide menu">
          {mobile ? '✕' : '«'}
        </button>
      </div>
      {NAV.map((g) => (
        <div key={g.group} style={{ marginBottom: 10 }}>
          <div style={{ fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.6, color: '#475569', padding: '6px 10px 4px' }}>{g.group}</div>
          {g.items.map(([path, key]) => (
            <NavLink
              key={path}
              to={`/${path}`}
              style={({ isActive }) => ({
                display: 'block',
                padding: mobile ? '10px 10px' : '7px 10px',
                borderRadius: 6,
                marginBottom: 2,
                textDecoration: 'none',
                color: isActive ? '#fff' : '#94a3b8',
                background: isActive ? '#3730a3' : 'transparent',
                fontSize: 14,
              })}
            >
              {t(key)}
              {key === 'nav.console' && pendingApprovals > 0 && (
                <span title="Waiting for your approval" style={{ marginLeft: 6, background: '#b45309', color: '#fff', borderRadius: 999, fontSize: 11, padding: '0 6px' }}>{pendingApprovals}</span>
              )}
            </NavLink>
          ))}
        </div>
      ))}
    </aside>
  );

  return (
    <div style={{ display: 'flex', height: '100%' }}>
      {open && sidebar}
      {mobile && open && <div onClick={() => setOpen(false)} style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.5)', zIndex: 30 }} />}
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', minWidth: 0 }}>
        {(mobile || !open) && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: mobile ? '8px 12px' : '10px 20px 0', borderBottom: mobile ? '1px solid #1f2937' : 'none' }}>
            <button onClick={() => setOpen(true)} style={iconBtn} title="Show menu" aria-label="Show menu">☰</button>
            {mobile && <span style={{ fontWeight: 600, color: '#e5e7eb' }}>{current ? t(current[1]) : t('app.name')}</span>}
          </div>
        )}
        <main style={{ flex: 1, overflowY: 'auto', padding: mobile ? 12 : 20, minHeight: 0 }}>
          <Outlet />
        </main>
      </div>
    </div>
  );
}
