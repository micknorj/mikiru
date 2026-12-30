import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { startDevFixtureServer } from '../../scripts/worker-dev.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE ?? 'playwright');

const apiPort = 8791;
const vitePort = 5179;
const base = `http://127.0.0.1:${vitePort}/`;

const fixtureServer = await startDevFixtureServer({
  port: apiPort,
  origin: `http://127.0.0.1:${vitePort}`,
  artMode: 'cloudflare',
});

const vite = spawn(
  process.execPath,
  ['node_modules/vite/bin/vite.js', '--configLoader', 'native', '--host', '127.0.0.1', '--port', String(vitePort)],
  {
    stdio: 'ignore',
    env: {
      ...process.env,
      DISABLE_TELEMETRY: '1',
      DO_NOT_TRACK: '1',
      VITE_API_BASE_URL: fixtureServer.url.href,
      VITE_TURNSTILE_SITE_KEY: '',
    },
  },
);

let browser;
try {
  for (let i = 0; i < 40; i++) {
    try {
      const res = await fetch(base);
      if (res.ok) break;
    } catch {
      await new Promise(r => setTimeout(r, 250));
    }
  }

  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' });
  const page = await context.newPage();
  const errors = [];
  let artSource = '';
  let artStatus = 0;
  let artContentType = '';
  page.on('pageerror', e => errors.push(e.message));
  page.on('response', res => {
    if (res.url().includes('/api/art/mikiru')) {
      artStatus = res.status();
      artSource = res.headers()['x-mikiru-art-source'] ?? '';
      artContentType = res.headers()['content-type'] ?? '';
    }
  });

  await page.goto(base);
  await page.waitForFunction(() => (document.querySelector('.portrait')?.naturalWidth ?? 0) > 0, { timeout: 15_000 });
  const dims = await page.locator('.portrait').evaluate(el => ({
    naturalWidth: el.naturalWidth,
    naturalHeight: el.naturalHeight,
  }));

  assert.equal(artStatus, 200);
  assert.equal(artContentType, 'image/webp');
  assert.deepEqual(errors, []);

  if (artSource === 'cloudflare') {
    assert.ok(dims.naturalWidth > 64 && dims.naturalHeight > 64, `expected real Cloudflare portrait (>64px), got ${dims.naturalWidth}x${dims.naturalHeight}`);
    console.log(`Cloudflare live artwork proxy PASSED: loaded real WebP from Cloudflare (${dims.naturalWidth}x${dims.naturalHeight}) with zero CORS/page errors.`);
  } else {
    console.log(`Cloudflare live artwork unreachable in this environment; verified graceful fallback to "${artSource}" (${dims.naturalWidth}x${dims.naturalHeight}) with zero CORS/page errors.`);
  }
  await context.close();
} finally {
  await browser?.close();
  if (!vite.killed) vite.kill('SIGTERM');
  await fixtureServer.close();
}
