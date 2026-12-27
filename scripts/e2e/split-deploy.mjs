// End-to-end check of a split deployment: static front end on FRONT, API on API.
import { chromium } from 'playwright';
const FRONT = process.env.FRONT, API = process.env.API;
const b = await chromium.launch({ args: ['--host-resolver-rules=MAP *.aegis.test 127.0.0.1, MAP aegis-front.dev 127.0.0.1', '--no-proxy-server', '--proxy-server=direct://', '--proxy-bypass-list=*'] });
const ctx = await b.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 760 } });
const p = await ctx.newPage();
const problems = [];
p.on('pageerror', (e) => problems.push('PAGEERROR ' + e.message));
p.on('console', (m) => m.type() === 'error' && problems.push('CONSOLE ' + m.text().slice(0, 200)));
p.on('requestfailed', (r) => problems.push('FAILED ' + r.method() + ' ' + r.url().slice(0, 120) + ' ' + r.failure()?.errorText));
p.on('response', (r) => r.status() >= 400 && problems.push('HTTP ' + r.status() + ' ' + r.request().method() + ' ' + r.url().slice(0, 120)));
const step = (s) => console.log('\n## ' + s);

step('login');
await p.goto(FRONT + '/'); await p.waitForTimeout(1200);
await p.fill('input[type=password]', 'correct-horse-battery'); await p.keyboard.press('Enter'); await p.waitForTimeout(2000);
console.log('url after login:', p.url().replace(FRONT, ''), '| nav visible:', await p.locator('text=Knowledge Base').count());
const cookies = await ctx.cookies(API);
console.log('session cookie on API:', cookies.map((c) => `${c.name} sameSite=${c.sameSite} secure=${c.secure}`).join(', ') || 'NONE');

step('chat streaming');
await p.goto(FRONT + '/chat'); await p.waitForTimeout(1200);
await p.fill('textarea', 'hello'); await p.keyboard.press('Enter');
const seen = [];
for (let i = 0; i < 10; i++) { await p.waitForTimeout(500); const t = (await p.locator('.markdown-body').allInnerTexts()).join(' '); seen.push((t.match(/word\d+/g) || []).length); }
console.log('words visible every 0.5s:', seen.join(','));
await p.waitForTimeout(1500);
await p.reload(); await p.waitForTimeout(1500);
console.log('after reload, answer saved:', ((await p.locator('.markdown-body').allInnerTexts()).join(' ').match(/word10/) ? 'yes' : 'NO'));

step('attachment upload + thumbnail');
await p.goto(FRONT + '/chat'); await p.waitForTimeout(1000);
await p.setInputFiles('input[type=file]:not([accept])', [process.env.IMG || 'red.png', process.env.PDF || 'sample.pdf']); await p.waitForTimeout(2500);
const chipErr = await p.locator('span[title]').evaluateAll((els) => els.map((e) => e.getAttribute('title')).filter(Boolean));
console.log('upload errors:', chipErr.length ? chipErr : 'none');
await p.fill('textarea', 'look'); await p.keyboard.press('Enter'); await p.waitForTimeout(6000);
const imgOk = await p.locator('img[alt="red.png"]').evaluateAll((els) => els.map((e) => e.naturalWidth));
console.log('thumbnail naturalWidth:', imgOk);

step('file preview');
await p.goto(FRONT + '/files'); await p.waitForTimeout(1200);
await p.locator('text=📁 attachments').first().click(); await p.waitForTimeout(800);
await p.locator('text=📄 red.png').first().click(); await p.waitForTimeout(1200);
console.log('preview image naturalWidth:', await p.locator('img[alt="red.png"]').last().evaluate((e) => e.naturalWidth));
await p.keyboard.press('Escape'); await p.waitForTimeout(300);
await p.locator('text=📄 t.pdf').first().click(); await p.waitForTimeout(2500);
const pdfResp = await p.evaluate(async (src) => { const r = await fetch(src, { credentials: 'include' }); return r.status + ' ' + r.headers.get('content-type') + ' csp=' + (r.headers.get('content-security-policy') ? 'yes' : 'none'); }, await p.locator('iframe').getAttribute('src'));
console.log('pdf iframe src from API:', pdfResp, '(headless Chromium has no PDF viewer, so it can only check the response)');
await p.screenshot({ path: 'split-pdf.png' });
await p.keyboard.press('Escape');

step('zip download (new tab)');
const [dl] = await Promise.all([p.waitForEvent('download', { timeout: 8000 }).catch(() => null), p.locator('button', { hasText: /zip/i }).first().click()]);
const fs = await import('node:fs');
if (dl) { const f = await dl.path(); console.log('zip download:', dl.suggestedFilename(), fs.statSync(f).size, 'bytes, still on', p.url().replace(FRONT, '')); } else console.log('zip download: NO DOWNLOAD');
const [md] = await Promise.all([p.waitForEvent('download', { timeout: 8000 }).catch(() => null), (async () => { await p.goto(FRONT + '/chat'); await p.waitForTimeout(1200); await p.locator('.conv-item').first().click(); await p.waitForTimeout(1000); await p.locator('button', { hasText: 'Export .md' }).click(); })()]);
console.log('chat export:', md ? md.suggestedFilename() : 'NO DOWNLOAD');

step('other pages');
for (const path of ['/settings', '/tools', '/agents', '/kb', '/usage']) {
  await p.goto(FRONT + path); await p.waitForTimeout(900);
}
console.log('visited settings/tools/agents/kb/usage');

step('logout');
const out = await p.evaluate(async (api) => {
  const h = { 'Content-Type': 'application/json' };
  const lo = await fetch(api + '/api/auth/logout', { method: 'POST', credentials: 'include', headers: h, body: '{}' });
  const me = await fetch(api + '/api/auth/me', { credentials: 'include' });
  return lo.status + ' then /auth/me ' + me.status;
}, API);
console.log('logout:', out);
console.log('\nPROBLEMS:\n' + ([...new Set(problems)].join('\n') || 'none'));
await b.close();
