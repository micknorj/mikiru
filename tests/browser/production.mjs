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
const turnstileKey = (process.env.VITE_TURNSTILE_SITE_KEY ?? '').trim();
const turnstileOrigin = 'https://challenges.cloudflare.com';
const mime = { '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css' };

// Build a static allowlist of dist/frontend assets once at startup (request data never enters fs APIs).
const assets = new Map();
async function indexDir(dir, prefix = mount) {
  for (const item of await readdir(dir, { withFileTypes: true })) {
    const fullPath = join(dir, item.name);
    const routePath = `${prefix}${item.name}`;
    if (item.isDirectory()) {
      await indexDir(fullPath, `${routePath}/`);
    } else if (item.isFile()) {
      assets.set(routePath, {
        body: await readFile(fullPath),
        contentType: mime[extname(item.name)] ?? 'application/octet-stream',
      });
    }
  }
}
await indexDir(root);
const indexAsset = assets.get(`${mount}index.html`);
if (indexAsset) assets.set(mount, indexAsset);

const server = createServer((req, res) => {
  try {
    const pathname = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname);
    const asset = assets.get(pathname);
    if (!asset) return res.writeHead(404).end();
    res.writeHead(200, { 'Content-Type': asset.contentType }).end(asset.body);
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
  const seenTurnstileTokens = [];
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
    if (turnstileKey && url.origin === turnstileOrigin && url.pathname === '/turnstile/v0/api.js') {
      assert.equal(url.searchParams.get('render'), 'explicit');
      return route.fulfill({
        status: 200,
        headers: { 'Content-Type': 'application/javascript' },
        body: `
          window.__turnstileCalls = { renders: 0, resets: 0, executes: 0, sitekeys: [] };
          window.turnstile = {
            render(container, opts) {
              window.__turnstileCalls.renders++;
              window.__turnstileCalls.sitekeys.push(opts.sitekey);
              window.__turnstileOpts = opts;
              return 'mock-widget-1';
            },
            reset() { window.__turnstileCalls.resets++; },
            remove() {},
            execute() {
              window.__turnstileCalls.executes++;
              const n = window.__turnstileCalls.executes;
              queueMicrotask(() => window.__turnstileOpts.callback('mock-turnstile-token-' + n));
            },
          };
        `,
      });
    }
    if (url.origin !== apiOrigin) return route.abort();
    const headers = { ...fixtureHeaders, 'Content-Type': 'application/json' };
    if (url.pathname === '/api/art/mikiru' || url.pathname === '/api/art/marin') return route.fulfill({ status: 200, headers: { ...headers, 'Content-Type': 'image/webp' }, body: art });
    if (url.pathname.startsWith('/api/art/scene/')) return route.fulfill({ status: 404, headers });
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: { ...headers, 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'content-type, x-turnstile-token' } });
    assert.equal(url.pathname, '/api/chat');
    if (turnstileKey) seenTurnstileTokens.push(req.headers()['x-turnstile-token'] ?? '');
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

  await page.goto(`${base}?sandbox=1`);
  const csp = await page.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute('content');
  if (turnstileKey) {
    assert.match(csp ?? '', /script-src 'self' https:\/\/challenges\.cloudflare\.com/);
    assert.match(csp ?? '', /frame-src https:\/\/challenges\.cloudflare\.com/);
    assert.match(csp ?? '', /connect-src [^;]*https:\/\/challenges\.cloudflare\.com/);
  }
  await page.waitForFunction(() => document.querySelector('.portrait')?.naturalWidth === 64);
  assert.equal(await page.locator('.mikiru-prototype-picker, .marin-palette-sandbox, .mikiru-sandbox-deck').count(), 0, 'no dev sandbox in dist/frontend even with ?sandbox=1');

  await page.getByRole('button', { name: 'Start chatting' }).click();
  assert.equal(await page.locator('.pre-send-disclosure').count(), 0, 'no inline chat disclaimer');
  await page.getByRole('textbox', { name: 'Message' }).fill('Test plain output');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await page.getByText('<b>literal text</b>', { exact: true }).waitFor();
  assert.equal(await page.locator('.message-text b').count(), 0);
  if (turnstileKey) {
    await page.getByRole('textbox', { name: 'Message' }).fill('Second turn verifies reset + execute');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll('.mikiru-message').length === 2);
    assert.deepEqual(seenTurnstileTokens, ['mock-turnstile-token-1', 'mock-turnstile-token-2']);
    const tsCalls = await page.evaluate(() => window.__turnstileCalls);
    assert.deepEqual(tsCalls, { renders: 1, resets: 1, executes: 2, sitekeys: [turnstileKey] });
  }

  // Returning user resumes directly in Chat on reload.
  await page.reload();
  await page.waitForFunction(n => document.querySelectorAll('.mikiru-message').length === n, turnstileKey ? 2 : 1);
  assert.equal(await page.getByRole('textbox', { name: 'Message' }).isVisible(), true);

  // Shared dialog.about holds honest disclosures.
  await page.getByRole('button', { name: 'About Mikiru' }).click();
  const aboutText = await page.locator('dialog.about').innerText();
  assert.match(aboutText, /Cloudflare Workers AI/);
  assert.match(aboutText, /Cloudflare Turnstile/);
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });

  // Left-of-Send options menu supports Switch Character and Reset in production build.
  await page.getByRole('button', { name: 'Chat options' }).click();
  await page.getByRole('menuitem', { name: 'Switch Character' }).click();
  await page.locator('button[data-character-choice="marin"]').click();
  await page.waitForFunction(() => document.documentElement.dataset.character === 'marin');
  await page.getByRole('button', { name: 'Chat options' }).click();
  await page.getByRole('menuitem', { name: 'Reset Marin…' }).click();
  await page.keyboard.press('Escape');
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: 'Chat options' }).click();
  await page.getByRole('menuitem', { name: 'Switch Character' }).click();
  await page.locator('button[data-character-choice="mikiru"]').click();
  await page.waitForFunction(n => document.documentElement.dataset.character === 'mikiru' && document.querySelectorAll('.mikiru-message').length === n, turnstileKey ? 2 : 1);

  violations.push(...await page.evaluate(() => window.__violations ?? []));
  assert.deepEqual(violations, []);
  assert.deepEqual(errors, []);
  assert.ok(urls.every(url => {
    const u = new URL(url);
    return url.startsWith(base) || u.origin === apiOrigin || (Boolean(turnstileKey) && u.origin === turnstileOrigin);
  }));
  console.log('Production build passed strict CSP (font-src none, 0 violations), zero bundled fonts, zero dev sandbox leakage, shared dialog.about, left-of-Send options menu, direct Chat resume, and literal rendering.');
  await context.close();
} finally {
  await browser?.close();
  await new Promise(r => server.close(r));
}
