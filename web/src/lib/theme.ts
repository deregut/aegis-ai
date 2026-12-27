/** Light/dark appearance, stored per browser. Light mode inverts the dark palette and flips media back. */
export type Theme = 'dark' | 'light' | 'system';
const KEY = 'aegis.theme';

export function getTheme(): Theme {
  const v = localStorage.getItem(KEY);
  return v === 'light' || v === 'system' ? v : 'dark';
}

export function applyTheme(theme: Theme = getTheme()) {
  const light = theme === 'light' || (theme === 'system' && window.matchMedia?.('(prefers-color-scheme: light)').matches);
  document.documentElement.classList.toggle('theme-light', !!light);
}

export function setTheme(theme: Theme) {
  localStorage.setItem(KEY, theme);
  applyTheme(theme);
}

window.matchMedia?.('(prefers-color-scheme: light)').addEventListener?.('change', () => applyTheme());
