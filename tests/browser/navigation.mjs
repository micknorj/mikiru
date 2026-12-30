import { createRequire } from 'node:module';
import assert from 'node:assert/strict';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE ?? 'playwright');
const base = process.env.MIKIRU_PREVIEW_URL ?? 'http://127.0.0.1:5173/';
const browser = await chromium.launch({ headless: true });

try {
  // 1. Reduced-motion instant navigation, reload direct Chat resume, BFCache & corrupt-storage recovery.
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, timezoneId: 'Asia/Bangkok', reducedMotion: 'reduce' });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.clock.install({ time: new Date('2026-10-06T05:00:00Z') });

  // Fresh visit opens Landing with Start chatting.
  await page.goto(base);
  await page.getByRole('button', { name: 'Start chatting', exact: true }).waitFor();
  assert.equal(await page.locator('.chat').isVisible(), false);

  await page.getByRole('button', { name: 'Start chatting', exact: true }).click();
  await page.getByRole('textbox', { name: 'Message' }).waitFor();
  assert.equal(await page.locator('#app').evaluate(el => el.classList.contains('is-transitioning')), false, 'reduced motion skips transition overlay');
  assert.equal(await page.getByRole('textbox', { name: 'Message' }).evaluate(el => el === document.activeElement), true, 'composer focused on Chat arrival');

  await page.getByRole('textbox', { name: 'Message' }).fill('First persisted turn');
  await page.getByRole('textbox', { name: 'Message' }).press('Enter');
  await page.waitForFunction(() => document.querySelectorAll('.mikiru-message').length === 1);

  // Returning Home from header shows Continue chatting on Landing and focuses primary action.
  await page.getByRole('button', { name: 'Mikiru Home' }).click();
  await page.getByRole('button', { name: 'Continue chatting', exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Continue chatting', exact: true }).evaluate(el => el === document.activeElement), true, 'primary button focused on Landing arrival');

  // Reloading with saved history resumes straight into Chat.
  await page.reload();
  await page.getByRole('textbox', { name: 'Message' }).waitFor();
  assert.equal(await page.locator('.mikiru-message').count(), 1);

  // BFCache pageshow refreshes authoritative local state.
  await page.evaluate(() => {
    dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
    dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
  });
  await page.getByRole('textbox', { name: 'Message' }).waitFor();

  // Corrupt IndexedDB is recoverable via composer options menu Reset.
  await page.evaluate(async () => {
    const db = await new Promise(resolve => { const r = indexedDB.open('mikiru'); r.onsuccess = () => resolve(r.result); });
    const tx = db.transaction('memory', 'readwrite');
    tx.objectStore('memory').put({ version: 1, items: 'SYNTHETIC_CORRUPT_DATA' }, 'mikiru');
    await new Promise(resolve => { tx.oncomplete = resolve; });
    db.close();
  });
  await page.reload();
  await page.locator('.landing-error').waitFor();
  await page.getByRole('button', { name: 'Start chatting', exact: true }).click();
  await page.getByRole('button', { name: 'Chat options' }).click();
  await page.getByRole('menuitem', { name: 'Reset Mikiru…' }).click();
  await page.getByRole('button', { name: 'Reset', exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('.input').disabled && document.querySelector('#composer-status')?.textContent === '');
  await page.getByRole('button', { name: 'Mikiru Home' }).click();
  assert.equal(await page.locator('.landing-error').isVisible(), false);
  assert.deepEqual(errors, []);
  await context.close();

  // 2. Animated Landing <-> Chat transition + rapid mid-flight reversal under normal motion.
  const animContext = await browser.newContext({ viewport: { width: 1280, height: 800 }, timezoneId: 'Asia/Bangkok', reducedMotion: 'no-preference' });
  const animPage = await animContext.newPage();
  const animErrors = [];
  animPage.on('pageerror', e => animErrors.push(e.message));
  await animPage.goto(base);
  await animPage.getByRole('button', { name: 'Start chatting', exact: true }).waitFor();

  // Start animated Landing -> Chat, then immediately reverse mid-flight via Mikiru Home button!
  await animPage.getByRole('button', { name: 'Start chatting', exact: true }).click();
  await animPage.waitForFunction(() => document.querySelector('#app')?.classList.contains('is-transitioning'));
  await animPage.getByRole('button', { name: 'Mikiru Home' }).click();

  // Wait for reversal transition to finish cleanly back on Landing with zero stuck overlay/focus glitches.
  await animPage.waitForFunction(() => !document.querySelector('#app')?.classList.contains('is-transitioning'));
  assert.equal(await animPage.locator('.landing').isVisible(), true, 'mid-flight reversal lands cleanly on Landing');
  assert.equal(await animPage.locator('.chat').isVisible(), false, 'Chat hidden cleanly after reversal');
  assert.equal(await animPage.locator('.landing').evaluate(el => el.style.willChange), '', 'will-change cleared after reversal');
  assert.equal(await animPage.locator('.chat').evaluate(el => el.style.willChange), '', 'chat will-change cleared after reversal');
  assert.equal(await animPage.getByRole('button', { name: 'Start chatting', exact: true }).evaluate(el => el === document.activeElement), true, 'Landing primary focused after reversal');

  // Complete full animated Landing -> Chat transition and verify composer focus + zero post-transition blink.
  await animPage.getByRole('button', { name: 'Start chatting', exact: true }).click();
  await animPage.waitForFunction(() => !document.querySelector('#app')?.classList.contains('is-transitioning') && !document.querySelector('.chat')?.hidden);
  const chatPostOpacities = await animPage.evaluate(async () => {
    const samples = [];
    for (let i = 0; i < 10; i++) {
      samples.push(parseFloat(getComputedStyle(document.querySelector('.chat-header')).opacity));
      await new Promise(r => requestAnimationFrame(r));
    }
    return samples;
  });
  assert.ok(chatPostOpacities.every(v => v >= 0.99), `Chat header must not blink after transition: ${chatPostOpacities}`);
  assert.equal(await animPage.locator('.landing').isVisible(), false);
  assert.equal(await animPage.locator('.chat').evaluate(el => el.style.willChange), '', 'will-change cleared after completion');
  assert.equal(await animPage.getByRole('textbox', { name: 'Message' }).evaluate(el => el === document.activeElement), true, 'composer focused after animated Landing -> Chat');

  // Complete animated Chat -> Landing transition and assert zero post-transition blink on title/buttons.
  await animPage.getByRole('button', { name: 'Mikiru Home' }).click();
  await animPage.waitForFunction(() => !document.querySelector('#app')?.classList.contains('is-transitioning') && !document.querySelector('.landing')?.hidden);
  const landingPostOpacities = await animPage.evaluate(async () => {
    const samples = [];
    for (let i = 0; i < 10; i++) {
      samples.push({
        intro: parseFloat(getComputedStyle(document.querySelector('.intro')).opacity),
        title: parseFloat(getComputedStyle(document.querySelector('.landing-title')).opacity),
        btn: parseFloat(getComputedStyle(document.querySelector('.landing-actions .primary')).opacity),
      });
      await new Promise(r => requestAnimationFrame(r));
    }
    return samples;
  });
  assert.ok(
    landingPostOpacities.every(s => s.intro >= 0.99 && s.title >= 0.99 && s.btn >= 0.99),
    `Landing title/buttons must not blink after transition: ${JSON.stringify(landingPostOpacities)}`,
  );
  assert.deepEqual(animErrors, []);
  await animContext.close();

  console.log('Navigation passed: fresh Landing, animated Landing<->Chat transitions, mid-flight reversal + focus restoration, returning direct Chat resume, BFCache reopen, and corrupt-storage recovery.');
} finally {
  await browser.close();
}
