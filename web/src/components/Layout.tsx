import { NavLink, Outlet } from 'react-router-dom';
import { t } from '../i18n';

const NAV = [
  ['chat', 'nav.chat'],
  ['projects', 'nav.projects'],
  ['files', 'nav.files'],
  ['kb', 'nav.kb'],
  ['memory', 'nav.memory'],
  ['skills', 'nav.skills'],
  ['mcp', 'nav.mcp'],
  ['console', 'nav.console'],
  ['schedules', 'nav.schedules'],
  ['usage', 'nav.usage'],
  ['vault', 'nav.vault'],
  ['panel', 'nav.panel'],
  ['backup', 'nav.backup'],
  ['settings', 'nav.settings'],
] as const;

export default function Layout() {
  return (
    <div style={{ display: 'flex', height: '100%' }}>
      <aside style={{ width: 200, background: '#0d1526', borderRight: '1px solid #1f2937', padding: '12px 8px', overflowY: 'auto' }}>
        <div style={{ fontWeight: 700, fontSize: 16, padding: '4px 10px 12px', color: '#a5b4fc' }}>{t('app.name')}</div>
        {NAV.map(([path, key]) => (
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
      </aside>
      <main style={{ flex: 1, overflowY: 'auto', padding: 20 }}>
        <Outlet />
      </main>
    </div>
  );
}
