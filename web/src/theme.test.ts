import { describe, it, expect } from 'vitest';
import { resolveTheme, DEFAULT_THEME } from './theme';
import css from './styles.css?raw';
import indexHtml from '../index.html?raw';

const sources = import.meta.glob('./**/*.tsx', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;

/** `--name: value` declarations inside the block that starts with `selector`. */
function themeVars(selector: string): Set<string> {
  const start = css.indexOf(selector);
  expect(start).toBeGreaterThanOrEqual(0);
  const block = css.slice(start, css.indexOf('}', start));
  return new Set([...block.matchAll(/(--[a-z0-9-]+)\s*:/g)].map((m) => m[1]));
}

describe('theme', () => {
  it('resolves light / dark / system', () => {
    expect(resolveTheme('light', false)).toBe('light');
    expect(resolveTheme('dark', true)).toBe('dark');
    expect(resolveTheme('system', true)).toBe('light');
    expect(resolveTheme('system', false)).toBe('dark');
    expect(DEFAULT_THEME).toBe('dark'); // unchanged look until the owner picks another theme
  });

  it('defines every color variable the UI uses, in both themes', () => {
    const dark = themeVars(":root, :root[data-theme='dark']");
    const light = themeVars(":root[data-theme='light']");
    expect([...dark].sort()).toEqual([...light].sort());
    const used = new Set<string>();
    for (const src of [css, ...Object.values(sources)]) for (const m of src.matchAll(/var\((--[a-z0-9-]+)\)/g)) used.add(m[1]);
    expect(used.size).toBeGreaterThan(20);
    for (const v of used) expect(dark.has(v), `${v} missing from the themes`).toBe(true);
  });

  it('pages use theme variables, not fixed dark colors', () => {
    // Only white text on the accent/danger buttons and the accent backgrounds stay fixed.
    const allowed = new Set(['#fff', '#3730a3', '#b91c1c']);
    for (const [file, src] of Object.entries(sources)) {
      const fixed = [...src.matchAll(/'[^']*?(#[0-9a-fA-F]{3,8})\b/g)].map((m) => m[1].toLowerCase()).filter((h) => !allowed.has(h));
      expect(fixed, file).toEqual([]);
    }
  });

  it('index.html applies the saved theme before the app loads', () => {
    expect(indexHtml).toContain("localStorage.getItem('aegis.theme')");
    expect(indexHtml).toContain('prefers-color-scheme: light');
  });
});
