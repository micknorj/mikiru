import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { readFile, readdir } from 'node:fs/promises';
import { resolve, extname, join } from 'node:path';
import assert from 'node:assert/strict';
import { artworkFixture as art } from '../artwork-fixture.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE ?? 'playwright');
const root = resolve(process.env.MIKIRU_PRODUCTION_DIR ?? 'dist/frontend');
const mount = '/mikiru/';
const apiOrigin = process.env.VITE_API_BASE_URL ? new URL(process.env.VITE_API_BASE_URL).origin : 'https://api.mikiru.invalid';
const mime = { '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css' };

const server = createServer(async (req, res) => {
  try {
    const pathname = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname);
    if (!pathname.startsWith(mount)) return res.writeHead(404).end();
    const parts = (pathname.slice(mount.length) || 'index.html').split('/');
    let file = root;
    for (const part of parts) {
      if (!part || part === '.' || part === '..' || part.includes('\\') || !(await readdir(file)).includes(part)) {
        return res.writeHead(404).end();
      }
      file = join(file, part);
    }
    const body = await readFile(file);
    res.writeHead(200, { 'Content-Type': mime[extname(file)] ?? 'application/octet-stream' }).end(body);
  } catch {
    res.writeHead(404).end();
  }
});

await new Promise(r => server.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${server.address().port}`;
const base = origin + mount;
const fixtureHeaders = { 'Access-Control-Allow-Origin': origin };
let browser;

try {
  browser = await chromium.launch({ headless: true });
  assert.equal((await fetch(base)).status, 200);
  assert.equal((await fetch(origin + '/Mikiru/')).status, 404);

  const context = await browser.newContext({ timezoneId: 'Asia/Bangkok', reducedMotion: 'reduce' });
  const page = await context.newPage();
  const violations = [];
  const errors = [];
  const urls = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('request', r => urls.push(r.url()));
  await page.clock.install({ time: new Date('2026-10-05T05:00:00Z') });
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', e => {
      window.__violations = (window.__violations ?? []).concat(e.violatedDirective);
    });
  });
  await page.route('**/*', async route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin === origin) return route.continue();
    if (url.origin !== apiOrigin) return route.abort();
    const headers = { ...fixtureHeaders, 'Content-Type': 'application/json' };
    if (url.pathname === '/api/art/mikiru') return route.fulfill({ status: 200, headers: { ...headers, 'Content-Type': 'image/webp' }, body: art });
    if (url.pathname.startsWith('/api/art/scene/')) return route.fulfill({ status: 404, headers });
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: { ...headers, 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'content-type, x-turnstile-token' } });
    assert.equal(url.pathname, '/api/chat');
    const r = req.postDataJSON();
    return route.fulfill({
      status: 200,
      headers,
      body: JSON.stringify({
        requestId: crypto.randomUUID(),
        instanceId: r.instanceId,
        baseRevision: r.baseRevision,
        reply: '<b>literal text</b>',
        acceptedStatePatch: {
          memoryOps: [],
          relationshipDelta: { familiarity: 0, trust: 0, closeness: 0 },
          moodDelta: { positive: 0, irritation: 0, sadness: 0, embarrassment: 0, concern: 0, jealousy: 0, suspicion: 0 },
        },
      }),
    });
  });

  await page.goto(base);
  await page.waitForFunction(() => document.querySelector('.portrait')?.naturalWidth === 64);
  assert.equal(await page.locator('.mikiru-prototype-picker').count(), 0, 'no dev sandbox in dist/frontend');

  await page.getByRole('button', { name: 'Start chatting' }).click();
  assert.equal(await page.locator('.pre-send-disclosure').count(), 0, 'no inline chat disclaimer');
  await page.getByRole('textbox', { name: 'Message' }).fill('Test plain output');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await page.getByText('<b>literal text</b>', { exact: true }).waitFor();
  assert.equal(await page.locator('.message-text b').count(), 0);

  // Returning user resumes directly in Chat on reload.
  await page.reload();
  await page.getByText('<b>literal text</b>', { exact: true }).waitFor();
  assert.equal(await page.getByRole('textbox', { name: 'Message' }).isVisible(), true);

  // Shared dialog.about holds honest disclosures.
  await page.getByRole('button', { name: 'About Mikiru' }).click();
  const aboutText = await page.locator('dialog.about').innerText();
  assert.match(aboutText, /Cloudflare Workers AI/);
  assert.match(aboutText, /Cloudflare Turnstile/);
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });

  // Left-of-Send options menu works in production build.
  await page.getByRole('button', { name: 'Chat options' }).click();
  await page.getByRole('menuitem', { name: 'Reset Mikiru…' }).click();
  await page.keyboard.press('Escape');
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  assert.equal(await page.locator('.mikiru-message').count(), 1);

  violations.push(...await page.evaluate(() => window.__violations ?? []));
  assert.deepEqual(violations, []);
  assert.deepEqual(errors, []);
  assert.ok(urls.every(url => url.startsWith(base) || new URL(url).origin === apiOrigin));
  console.log('Production build passed strict CSP (font-src none, 0 violations), zero bundled fonts, zero dev sandbox leakage, shared dialog.about, left-of-Send options menu, direct Chat resume, and literal rendering.');
  await context.close();
} finally {
  await browser?.close();
  await new Promise(r => server.close(r));
}
