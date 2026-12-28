/**
 * Color theme: 'light', 'dark' or 'system' (follow the OS), remembered in
 * localStorage. The resolved theme is set as <html data-theme="light|dark">;
 * every color comes from the CSS variables in styles.css. index.html applies
 * the saved theme before the first paint with the same rules.
 */
export type ThemePref = 'light' | 'dark' | 'system';

const KEY = 'aegis.theme';
/** Without a saved choice the app stays dark, as it always was. */
export const DEFAULT_THEME: ThemePref = 'dark';
const LIGHT_QUERY = '(prefers-color-scheme: light)';

export function getThemePref(): ThemePref {
  try {
    const v = localStorage.getItem(KEY);
    return v === 'light' || v === 'dark' || v === 'system' ? v : DEFAULT_THEME;
  } catch {
    return DEFAULT_THEME;
  }
}

export function resolveTheme(pref: ThemePref, systemLight: boolean): 'light' | 'dark' {
  return pref === 'system' ? (systemLight ? 'light' : 'dark') : pref;
}

export function currentTheme(): 'light' | 'dark' {
  return document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
}

export function applyTheme(pref: ThemePref = getThemePref()): void {
  const theme = resolveTheme(pref, window.matchMedia?.(LIGHT_QUERY).matches ?? false);
  document.documentElement.setAttribute('data-theme', theme);
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', theme === 'light' ? '#f8fafc' : '#0b0f1a');
  window.dispatchEvent(new CustomEvent('aegis-theme', { detail: theme }));
}

export function setThemePref(pref: ThemePref): void {
  try {
    localStorage.setItem(KEY, pref);
  } catch {
    /* private mode: applies for this visit only */
  }
  applyTheme(pref);
}

/** Apply the saved theme and follow OS changes while the preference is 'system'. */
export function initTheme(): void {
  applyTheme();
  window.matchMedia?.(LIGHT_QUERY).addEventListener('change', () => {
    if (getThemePref() === 'system') applyTheme('system');
  });
}
