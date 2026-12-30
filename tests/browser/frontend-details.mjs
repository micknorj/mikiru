import { createRequire } from 'node:module';
import assert from 'node:assert/strict';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE ?? 'playwright');
const browser = await chromium.launch({ headless: true });
const base = process.env.MIKIRU_PREVIEW_URL ?? 'http://127.0.0.1:5173/';

try {
  for (const [width, height] of [[390, 560], [1280, 800]]) {
    for (const reducedMotion of ['no-preference', 'reduce']) {
      const context = await browser.newContext({ viewport: { width, height }, timezoneId: 'Asia/Bangkok', reducedMotion });
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', e => errors.push(e.message));
      await page.clock.install({ time: new Date('2026-10-06T05:00:00Z') });
      await page.goto(base);
      await page.getByRole('button', { name: 'Start chatting' }).click();

      // Verify shared dialog.about opens without visible "About Mikiru" heading, uses aria-label="About" & system sans.
      await page.getByRole('button', { name: 'About Mikiru' }).click();
      assert.equal(await page.locator('dialog.about h2').count(), 0);
      assert.equal(await page.locator('dialog.about').getAttribute('aria-label'), 'About');
      const bodyFont = await page.locator('dialog.about p').first().evaluate(el => getComputedStyle(el).fontFamily);
      assert.doesNotMatch(bodyFont, /Georgia|monospace/i);
      await page.getByRole('button', { name: 'Close', exact: true }).click();
      await page.getByRole('dialog').waitFor({ state: 'hidden' });

      // Verify left-of-Send options menu placement, touch target, keyboard navigation, Scene Detail toggle & Reset.
      const optionsBtn = page.getByRole('button', { name: 'Chat options' });
      const sendBtn = page.getByRole('button', { name: 'Send', exact: true });
      const optBox = await optionsBtn.boundingBox();
      const sendBox = await sendBtn.boundingBox();
      assert.ok(optBox.x + optBox.width <= sendBox.x + 2, 'options button is directly to the left of Send');
      assert.ok(optBox.width >= 40 && optBox.height >= 40, 'options button has touch-friendly target');

      await optionsBtn.click();
      const menu = page.getByRole('menu', { name: 'Chat options' });
      await menu.waitFor();
      const sceneItem = page.getByRole('menuitemcheckbox', { name: 'Scene Detail' });
      assert.equal(await sceneItem.locator('.options-state-chip').count(), 0, 'zero On/Off pill chip');
      assert.equal(await sceneItem.locator('.options-checkbox').count(), 1, 'shared-design tickbox renders');
      assert.equal(await sceneItem.getAttribute('aria-checked'), 'false');
      assert.equal(await sceneItem.locator('.options-checkbox-tick').evaluate(el => getComputedStyle(el).opacity), '0');
      await sceneItem.click();
      assert.equal(await sceneItem.getAttribute('aria-checked'), 'true');
      assert.equal(await sceneItem.evaluate(el => el.classList.contains('is-checked')), true);
      assert.equal(await menu.isVisible(), true, 'toggling Scene Detail does not abruptly close menu');
      await page.keyboard.press('Escape');
      assert.equal(await menu.isVisible(), false);
      assert.equal(await optionsBtn.evaluate(el => el === document.activeElement), true, 'Escape restores focus to options trigger');

      // Send one turn with Scene Detail On and verify sceneDetail: true reaches /api/chat and visibly changes reply.
      let seenSceneDetail = null;
      page.on('request', req => {
        if (req.url().includes('/api/chat') && req.method() === 'POST') {
          try { seenSceneDetail = req.postDataJSON().sceneDetail; } catch { /* ignore */ }
        }
      });
      await page.getByRole('textbox', { name: 'Message' }).fill('Verify Scene Detail live');
      await sendBtn.click();
      await page.locator('.mikiru-message').first().waitFor();
      assert.equal(seenSceneDetail, true, 'POST /api/chat includes sceneDetail: true');
      assert.match(await page.locator('.mikiru-message .message-text').first().innerText(), /Scene Detail On/);

      // Reload and confirm Scene Detail stays persisted as On.
      await page.reload();
      await page.locator('.mikiru-message').first().waitFor();
      await optionsBtn.click();
      assert.equal(await page.getByRole('menuitemcheckbox', { name: 'Scene Detail' }).getAttribute('aria-checked'), 'true');
      await page.keyboard.press('Escape');

      // Confirm Landing has zero character switcher button (hidden strictly inside Chat options menu).
      assert.equal(await page.getByRole('button', { name: /Switch Character/i }).count(), 0);

      // Reopen menu, navigate with ArrowDown to Switch Character, open/close switcher dialog,
      // then navigate to Reset Mikiru… and open Reset dialog (never instant reset).
      await optionsBtn.click();
      await page.keyboard.press('ArrowDown');
      await page.keyboard.press('Enter');
      await page.locator('dialog.character-dialog[open]').waitFor();
      await page.keyboard.press('Escape');
      await page.locator('dialog.character-dialog').waitFor({ state: 'hidden' });

      await optionsBtn.click();
      await page.keyboard.press('ArrowDown');
      await page.keyboard.press('ArrowDown');
      await page.keyboard.press('Enter');
      await page.getByRole('button', { name: 'Cancel', exact: true }).waitFor();
      await page.keyboard.press('Escape');
      await page.getByRole('dialog').waitFor({ state: 'hidden' });

      // Verify failed-reply error is shown once in the failure card (not duplicated in #composer-status)
      // and typing does not wipe the request failure state.
      const input = page.getByRole('textbox', { name: 'Message' });
      await page.route('**/api/chat', route => route.abort('failed'));
      await input.fill('Trigger network error');
      await sendBtn.click();
      await page.getByRole('button', { name: 'Retry message' }).waitFor();
      assert.equal(await page.locator('.failed-reply .message-text').innerText(), 'Connection lost. Try again.');
      assert.equal(await page.locator('#composer-status').innerText(), '');
      await input.fill('Editing draft while error visible');
      assert.equal(await page.locator('.failed-reply .message-text').innerText(), 'Connection lost. Try again.');
      assert.equal(await page.locator('#composer-status').innerText(), '');

      assert.deepEqual(errors, []);
      await context.close();
    }
  }
  console.log('Frontend details passed: shared dialog.about, left-of-Send options menu (touch sizing, keyboard nav, Scene Detail toggle, Reset confirmation), reduced motion, and preserved non-input error state.');
} finally {
  await browser.close();
}
