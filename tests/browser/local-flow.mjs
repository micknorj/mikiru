import { createRequire } from 'node:module';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { Core } from '../../src/backend/core.ts';
import { GroqProvider } from '../../src/backend/providers/groq.ts';
import { modelConfig } from '../../src/backend/config.ts';
import { LocalMetrics } from '../../src/backend/local-metrics.ts';
import { createLocalServer } from '../helpers/local-server.ts';
import { newFact, zeroMood } from '../fixtures.ts';
import { artworkFixture } from '../artwork-fixture.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE ?? 'playwright');
const base = process.env.MIKIRU_PREVIEW_URL ?? 'http://127.0.0.1:5173/';
const origin = new URL(base).origin;
const calls = [];
const measurements = [];
const browserErrors = [];
const hosts = new Set();
let mode = 'success';
let badBackend = false;
let networkFailure = false;
let releaseTurn;
let enteredTurn;

const proposal = {
  memoryOps: [newFact()],
  relationshipDelta: { familiarity: 1, trust: 1, closeness: 1, significance: 'meaningful' },
  moodDelta: { ...zeroMood, positive: 20 },
};

const provider = new GroqProvider(async () => 'LOCAL_TEST_KEY', modelConfig({}), async (url, init) => {
  assert.equal(url, 'https://api.groq.com/openai/v1/chat/completions');
  const body = JSON.parse(init.body);
  calls.push(body);
  if (mode === 'rate-limit') return new Response('private provider error', { status: 429, headers: { 'Retry-After': '12' } });
  if (mode === 'gated') {
    const gate = new Promise(resolve => { releaseTurn = resolve; });
    enteredTurn();
    await gate;
    init.signal.throwIfAborted();
  }
  const text = mode === 'invalid-state'
    ? 'invalid JSON'
    : JSON.stringify({ ...proposal, reply: 'Local test reply. <b>Keep this literal.</b>' });
  return new Response(JSON.stringify({
    choices: [{ message: { content: text }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 100, completion_tokens: 40 },
  }));
});

const metrics = new LocalMetrics(async measurement => { measurements.push(measurement); });
const core = new Core(metrics.provider(provider), {
  runtime: async () => 'PRIVATE_TEST_RUNTIME',
  artwork: async () => new Response(artworkFixture, { headers: { 'Content-Type': 'image/webp', ETag: '"synthetic-art"' } }),
});
const server = createLocalServer(core, origin, metrics);
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const api = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ headless: true });

const readState = (page, characterId = 'mikiru') => page.evaluate(async (charId) => {
  const db = await new Promise((resolve, reject) => {
    const r = indexedDB.open('mikiru');
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  try {
    const tx = db.transaction(['meta', 'turns', 'memory', 'characterState'], 'readonly');
    const read = (store, all = false) => new Promise((resolve, reject) => {
      const r = all
        ? tx.objectStore(store).getAll(IDBKeyRange.bound([charId, 0], [charId, Number.MAX_SAFE_INTEGER]))
        : tx.objectStore(store).get(charId);
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
    const [meta, turns, memory, character] = await Promise.all([read('meta'), read('turns', true), read('memory'), read('characterState')]);
    return { meta, turns, memory, ...character };
  } finally {
    db.close();
  }
}, characterId);

const input = page => page.getByRole('textbox', { name: 'Message' });
const send = async (page, text) => { await input(page).fill(text); await input(page).press('Enter'); };
const replies = async (page, count) => page.waitForFunction(n => document.querySelectorAll('.mikiru-message').length === n, count);
const reset = async page => {
  await send(page, 'reset yourself');
  await page.getByRole('button', { name: 'Reset', exact: true }).click();
  await page.waitForFunction(() => document.querySelectorAll('.transcript .message').length === 0 && !document.querySelector('.input').disabled);
};
const gateNextTurn = () => { mode = 'gated'; return new Promise(resolve => { enteredTurn = resolve; }); };

try {
  const context = await browser.newContext({ timezoneId: 'Asia/Bangkok', reducedMotion: 'reduce' });
  await context.route('**/api/**', async route => {
    const req = route.request();
    if (req.url().endsWith('/api/chat') && req.method() === 'POST') {
      if (networkFailure) return route.abort('failed');
      if (badBackend) return route.fulfill({ status: 200, headers: { 'Access-Control-Allow-Origin': origin, 'Content-Type': 'application/json' }, body: '{"invalid":true}' });
    }
    const u = new URL(req.url());
    const target = `${api}${u.pathname}${u.search}`;
    if (u.protocol === 'http:') return route.continue({ url: target });
    const headers = { ...req.headers(), origin };
    const upstream = await fetch(target, { method: req.method(), headers, ...(req.postDataBuffer() ? { body: req.postDataBuffer() } : {}) });
    return route.fulfill({
      status: upstream.status,
      headers: Object.fromEntries(upstream.headers),
      body: Buffer.from(await upstream.arrayBuffer()),
    });
  });

  const open = async () => {
    const page = await context.newPage();
    page.on('pageerror', error => browserErrors.push(error.message));
    page.on('request', req => hosts.add(new URL(req.url()).hostname));
    await page.clock.install({ time: new Date('2026-10-05T05:00:00Z') });
    await page.goto(base);
    return page;
  };

  const page = await open();
  await page.getByRole('button', { name: 'Start chatting' }).click();
  // Chat opens clean with zero inline disclaimer (disclaimer lives in shared About dialog).
  assert.equal(await page.locator('.pre-send-disclosure').count(), 0);

  await send(page, 'My name is Pat.');
  await replies(page, 1);
  assert.equal(await page.locator('.message-text b').count(), 0, 'strict textContent literal rendering');

  let state = await readState(page);
  assert.equal(state.meta.schemaVersion, 3);
  assert.equal(state.meta.characterId, 'mikiru');
  assert.equal(state.meta.revision, 1);
  assert.equal(state.memory.items[0].text, 'The user is called Pat');
  assert.equal(state.relationship.familiarity, 1);
  assert.equal(state.mood.positive, 30);

  // Returning user with saved history resumes straight into Chat on reload.
  await page.reload();
  await replies(page, 1);
  assert.equal(await input(page).isVisible(), true);
  assert.deepEqual(await readState(page), state);

  // Background-only mood glow intensifies during send (zero glow on text box) & Stop preserves draft.
  let entered = gateNextTurn();
  await send(page, 'Draft to keep on stop.');
  await entered;
  assert.deepEqual(await readState(page), state);
  assert.equal(await page.locator('.chat-ambience').getAttribute('data-bg-activity'), 'active');
  assert.equal(await page.locator('.chat-ambience').getAttribute('data-mood-tone'), 'positive');
  assert.equal(await page.locator('.input-wrap').getAttribute('data-sending'), null, 'zero glow state on text box');
  await page.getByRole('button', { name: 'Stop generating' }).click();
  releaseTurn();
  mode = 'success';
  assert.equal(await input(page).inputValue(), 'Draft to keep on stop.');
  assert.equal(await page.locator('.chat-ambience').getAttribute('data-bg-activity'), 'idle');
  assert.deepEqual(await readState(page), state);

  // Failure modes + Retry recovery.
  for (const failure of ['invalid-state', 'rate-limit', 'malformed-backend', 'network']) {
    mode = failure;
    badBackend = failure === 'malformed-backend';
    networkFailure = failure === 'network';
    await send(page, `Recover safely from ${failure}.`);
    await page.getByRole('button', { name: 'Retry message', exact: true }).waitFor();
    assert.deepEqual(await readState(page), state, failure);
    const failedText = await page.locator('.failed-reply .message-text').innerText();
    if (failure === 'rate-limit') assert.match(failedText, /12s/);
    if (failure === 'network') assert.equal(failedText, 'Connection lost. Try again.');
    assert.equal(await page.locator('#composer-status').innerText(), '', 'request error is not duplicated above composer');
    mode = 'success';
    badBackend = false;
    networkFailure = false;
    await page.getByRole('button', { name: 'Retry message', exact: true }).click();
    await replies(page, state.turns.length + 1);
    assert.equal(await page.locator('.chat-ambience').getAttribute('data-bg-activity'), 'idle');
    state = await readState(page);
  }

  // Centered iMessage-style sleep status & 5-attempt app-managed wake-up!
  await page.clock.setSystemTime(new Date('2026-10-05T19:00:00Z')); // 02:00 AM Bangkok (asleep)
  const asleepCalls = calls.length;
  for (let attempt = 1; attempt <= 4; attempt++) {
    await send(page, `Sleep poke ${attempt}`);
    await page.locator('.sleep-notice').waitFor();
    assert.equal(await input(page).inputValue(), `Sleep poke ${attempt}`, 'sleep preserves user draft');
    assert.equal(calls.length, asleepCalls, 'attempts 1-4 stay strictly offline');
  }
  // 5th attempt wakes Mikiru up and sends wokenFromSleep: true!
  await send(page, 'Wake up please!');
  await replies(page, state.turns.length + 1);
  assert.equal(calls.length, asleepCalls + 1);
  assert.match(calls.at(-1).messages[0].content, /"wokenFromSleep":true/);
  state = await readState(page);
  assert.ok(state.meta.awakeUntil, '20-minute app-managed awakeUntil saved');

  // Left-of-Send options menu: toggle Scene Detail & Reset via menu confirmation dialog.
  await page.getByRole('button', { name: 'Chat options' }).click();
  const sceneToggle = page.getByRole('menuitemcheckbox', { name: 'Scene Detail' });
  await sceneToggle.click();
  assert.equal(await sceneToggle.getAttribute('aria-checked'), 'true');
  await page.getByRole('menuitem', { name: 'Reset Mikiru…' }).click();
  await page.getByRole('button', { name: 'Reset', exact: true }).click();
  await page.waitForFunction(() => document.querySelectorAll('.transcript .message').length === 0 && !document.querySelector('.input').disabled);
  state = await readState(page);
  assert.equal(state.meta.revision, 0);
  assert.equal(state.meta.awakeUntil, null);

  // Multi-character switching via left-of-Send options menu: Marin Kitagawa isolation, draft preservation,
  // per-character Reset Marin (Mikiru stays intact), Landing swap, and reload persistence.
  await page.clock.setSystemTime(new Date('2026-10-06T05:00:00Z'));
  await send(page, 'Awake turn for Mikiru.');
  await replies(page, 1);
  await input(page).fill('Mikiru saved draft');

  await page.getByRole('button', { name: 'Chat options' }).click();
  await page.getByRole('menuitem', { name: 'Switch Character' }).click();
  await page.locator('dialog.character-dialog[open]').waitFor();
  await page.locator('button[data-character-choice="marin"]').click();
  await page.waitForFunction(() => document.documentElement.dataset.character === 'marin' && document.querySelectorAll('.mikiru-message').length === 0);
  assert.equal(await input(page).inputValue(), '', 'Marin starts with clean composer');
  assert.equal(await page.locator('.brand-home').innerText(), 'Marin');

  await send(page, 'Hey Marin, talking cosplay!');
  await replies(page, 1);
  assert.equal(await page.locator('.mikiru-message .message-speaker').first().innerText(), 'Marin');

  // Reload remembers Marin directly without losing Mikiru's saved chat.
  await page.reload();
  await replies(page, 1);
  assert.equal(await page.evaluate(() => document.documentElement.dataset.character), 'marin');
  assert.equal(await page.locator('.brand-home').innerText(), 'Marin');

  // Visiting Landing from Marin header shows Marin. title & Marin art.
  await page.getByRole('button', { name: 'Marin Home' }).click();
  await page.locator('.landing-title').waitFor();
  assert.equal(await page.locator('.landing-title').innerText(), 'Marin.');
  assert.match(await page.locator('.portrait').getAttribute('src') ?? '', /\/api\/art\/marin\?size=/);
  await page.getByRole('button', { name: 'Continue chatting' }).click();
  await replies(page, 1);

  // Reset Marin clears ONLY Marin; Mikiru's turn stays 100% intact.
  await page.getByRole('button', { name: 'Chat options' }).click();
  await page.getByRole('menuitem', { name: 'Reset Marin…' }).click();
  await page.getByRole('heading', { name: 'Reset Marin?' }).waitFor();
  await page.getByRole('button', { name: 'Reset', exact: true }).click();
  await page.waitForFunction(() => document.querySelectorAll('.transcript .message').length === 0 && !document.querySelector('.input').disabled);
  const marinAfterReset = await readState(page, 'marin');
  const mikiruStillIntact = await readState(page, 'mikiru');
  assert.equal(marinAfterReset.turns.length, 0);
  assert.equal(mikiruStillIntact.turns.length, 1);

  // Switch back to Mikiru and continue multi-tab Web Locks + BroadcastChannel coordination.
  await page.getByRole('button', { name: 'Chat options' }).click();
  await page.getByRole('menuitem', { name: 'Switch Character' }).click();
  await page.locator('button[data-character-choice="mikiru"]').click();
  await page.waitForFunction(() => document.documentElement.dataset.character === 'mikiru' && document.querySelectorAll('.mikiru-message').length === 1);

  const second = await open();
  await second.clock.setSystemTime(new Date('2026-10-06T05:00:00Z'));
  await replies(second, 1);
  const beforeTabs = calls.length;
  await Promise.all([send(page, 'First tab turn.'), send(second, 'Second tab turn.')]);
  await replies(page, 3);
  await replies(second, 3);
  assert.deepEqual(await readState(page), await readState(second));
  assert.equal(calls.length, beforeTabs + 2);
  await reset(second);
  await replies(page, 0);
  assert.deepEqual(browserErrors, []);
  assert.ok([...hosts].every(host => host === '127.0.0.1'));
  console.log('Local browser flow passed: zero inline disclaimer, background mood glow lifecycle, Stop+draft retention, failure/retry, 5-attempt sleep wake-up, left-of-Send options menu (Scene Detail + Reset), and multi-tab sync.');
  await context.close();
} finally {
  releaseTurn?.();
  await browser.close();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}
