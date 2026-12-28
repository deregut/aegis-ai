import { useEffect, useState } from 'react';
import { NavLink, Outlet, useLocation } from 'react-router-dom';
import { t } from '../i18n';
import { useMobile, usePersistedFlag } from './useMobile';

const NAV: { group: string; items: [string, string][] }[] = [
  { group: 'Workspace', items: [['chat', 'nav.chat'], ['projects', 'nav.projects'], ['agents', 'nav.agents'], ['files', 'nav.files'], ['kb', 'nav.kb'], ['memory', 'nav.memory']] },
  { group: 'Automation', items: [['console', 'nav.console'], ['schedules', 'nav.schedules'], ['tools', 'nav.tools'], ['skills', 'nav.skills'], ['mcp', 'nav.mcp']] },
  { group: 'System', items: [['settings', 'nav.settings'], ['vault', 'nav.vault'], ['usage', 'nav.usage'], ['panel', 'nav.panel'], ['backup', 'nav.backup']] },
];

export const iconBtn: React.CSSProperties = {
  background: 'transparent',
  border: '1px solid var(--border)',
  borderRadius: 8,
  color: 'var(--text-2)',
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

  const current = NAV.flatMap((g) => g.items).find(([p]) => loc.pathname.startsWith(`/${p}`));

  const sidebar = (
    <aside
      style={{
        width: 220,
        background: 'var(--bg-sidebar)',
        borderRight: '1px solid var(--border)',
        padding: '12px 8px',
        overflowY: 'auto',
        flexShrink: 0,
        ...(mobile ? { position: 'fixed', top: 0, bottom: 0, left: 0, zIndex: 40, boxShadow: '0 0 40px rgba(0,0,0,0.6)' } : {}),
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', padding: '4px 6px 12px 10px' }}>
        <div style={{ fontWeight: 700, fontSize: 16, color: 'var(--accent-text)', flex: 1 }}>{t('app.name')}</div>
        <button onClick={() => setOpen(false)} style={iconBtn} title="Hide menu" aria-label="Hide menu">
          {mobile ? '✕' : '«'}
        </button>
      </div>
      {NAV.map((g) => (
        <div key={g.group} style={{ marginBottom: 10 }}>
          <div style={{ fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.6, color: 'var(--fainter)', padding: '6px 10px 4px' }}>{g.group}</div>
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
                color: isActive ? '#fff' : 'var(--muted-2)',
                background: isActive ? '#3730a3' : 'transparent',
                fontSize: 14,
              })}
            >
              {t(key)}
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
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: mobile ? '8px 12px' : '10px 20px 0', borderBottom: mobile ? '1px solid var(--border)' : 'none' }}>
            <button onClick={() => setOpen(true)} style={iconBtn} title="Show menu" aria-label="Show menu">☰</button>
            {mobile && <span style={{ fontWeight: 600, color: 'var(--text)' }}>{current ? t(current[1]) : t('app.name')}</span>}
          </div>
        )}
        <main style={{ flex: 1, overflowY: 'auto', padding: mobile ? 12 : 20, minHeight: 0 }}>
          <Outlet />
        </main>
      </div>
    </div>
  );
}
