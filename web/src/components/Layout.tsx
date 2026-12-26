import { NavLink, Outlet } from 'react-router-dom';
import { t } from '../i18n';

const NAV: { group: string; items: [string, string][] }[] = [
  { group: 'Workspace', items: [['chat', 'nav.chat'], ['projects', 'nav.projects'], ['agents', 'nav.agents'], ['files', 'nav.files'], ['kb', 'nav.kb'], ['memory', 'nav.memory']] },
  { group: 'Automation', items: [['console', 'nav.console'], ['schedules', 'nav.schedules'], ['skills', 'nav.skills'], ['mcp', 'nav.mcp']] },
  { group: 'System', items: [['settings', 'nav.settings'], ['vault', 'nav.vault'], ['usage', 'nav.usage'], ['panel', 'nav.panel'], ['backup', 'nav.backup']] },
];

export default function Layout() {
  return (
    <div style={{ display: 'flex', height: '100%' }}>
      <aside style={{ width: 200, background: '#0d1526', borderRight: '1px solid #1f2937', padding: '12px 8px', overflowY: 'auto' }}>
        <div style={{ fontWeight: 700, fontSize: 16, padding: '4px 10px 12px', color: '#a5b4fc' }}>{t('app.name')}</div>
        {NAV.map((g) => (
          <div key={g.group} style={{ marginBottom: 10 }}>
            <div style={{ fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.6, color: '#475569', padding: '6px 10px 4px' }}>{g.group}</div>
            {g.items.map(([path, key]) => (
              <NavLink
                key={path}
                to={`/${path}`}
                style={({ isActive }) => ({
                  display: 'block',
                  padding: '7px 10px',
                  borderRadius: 6,
                  marginBottom: 2,
                  textDecoration: 'none',
                  color: isActive ? '#fff' : '#94a3b8',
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
      <main style={{ flex: 1, overflowY: 'auto', padding: 20 }}>
        <Outlet />
      </main>
    </div>
  );
}
