import { createRequire } from 'node:module';
import assert from 'node:assert/strict';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE ?? 'playwright');
const browser = await chromium.launch({ headless: true });
const base = process.env.MIKIRU_PREVIEW_URL ?? 'http://127.0.0.1:5173/';

async function measureContrast(locator) {
  return await locator.evaluate(el => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const c = canvas.getContext('2d');
    c.fillStyle = getComputedStyle(document.documentElement).backgroundColor;
    c.fillRect(0, 0, 1, 1);
    const chain = [];
    for (let node = el; node; node = node.parentElement) chain.unshift(getComputedStyle(node).backgroundColor);
    for (const fill of chain) { c.fillStyle = fill; c.fillRect(0, 0, 1, 1); }
    const bg = [...c.getImageData(0, 0, 1, 1).data];
    c.clearRect(0, 0, 1, 1);
    c.fillStyle = getComputedStyle(el).color;
    c.fillRect(0, 0, 1, 1);
    const fg = [...c.getImageData(0, 0, 1, 1).data];
    const lum = rgb => rgb.slice(0, 3).map(v => {
      v /= 255;
      return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    }).reduce((n, v, i) => n + v * [0.2126, 0.7152, 0.0722][i], 0);
    return (Math.max(lum(bg), lum(fg)) + 0.05) / (Math.min(lum(bg), lum(fg)) + 0.05);
  });
}

try {
  // Verify on desktop + 200%-zoom effective viewport (640x400).
  for (const [width, height] of [[1280, 800], [640, 400]]) {
    const context = await browser.newContext({ viewport: { width, height }, timezoneId: 'Asia/Bangkok', reducedMotion: 'no-preference' });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));

    // Instrument requestAnimationFrame before navigation to prove zero continuous main-thread RAF loop at idle.
    await page.addInitScript(() => {
      let count = 0;
      const orig = window.requestAnimationFrame.bind(window);
      window.__getRafCount = () => count;
      window.__resetRafCount = () => { count = 0; };
      window.requestAnimationFrame = cb => {
        count++;
        return orig(cb);
      };
    });

    await page.goto(base);
    await page.getByRole('button', { name: 'Start chatting', exact: true }).waitFor();

    // Confirm dev sandbox is completely removed and zero <canvas> backdrop exists.
    assert.equal(await page.locator('.mikiru-prototype-picker').count(), 0, 'dev sandbox removed');
    assert.equal(await page.locator('canvas').count(), 0, 'zero <canvas> backdrop in DOM');

    // Confirm organic multi-stop elliptical perimeter mesh + center vignette + 3 SVG star groups + soft margin motes.
    const veilCheck = await page.evaluate(() => {
      const meshA = document.querySelector('.ambience-mesh-a');
      const meshB = document.querySelector('.ambience-mesh-b');
      const meshMood = document.querySelector('.ambience-mesh-mood');
      const moodWrap = document.querySelector('.ambience-mood-wrap');
      const vignette = document.querySelector('.ambience-center-vignette');
      const starGroups = document.querySelectorAll('.ambience-stars .star-group').length;
      const stars = document.querySelectorAll('.ambience-stars circle').length;
      const motes = document.querySelectorAll('.ambience-motes .ambience-mote').length;
      return {
        meshABg: meshA ? getComputedStyle(meshA).backgroundImage : '',
        meshBBg: meshB ? getComputedStyle(meshB).backgroundImage : '',
        meshMoodBg: meshMood ? getComputedStyle(meshMood).backgroundImage : '',
        meshAAnim: meshA ? getComputedStyle(meshA).animationName : '',
        meshBAnim: meshB ? getComputedStyle(meshB).animationName : '',
        moodWrapTransition: moodWrap ? getComputedStyle(moodWrap).transitionProperty : '',
        hasVignette: !!vignette,
        starGroups,
        stars,
        motes,
      };
    });
    assert.match(veilCheck.meshABg, /radial-gradient\(\d+% \d+% at/, 'organic feathered elliptical mesh plane A');
    assert.match(veilCheck.meshBBg, /radial-gradient\(\d+% \d+% at/, 'organic feathered elliptical mesh plane B');
    assert.match(veilCheck.meshMoodBg, /radial-gradient\(\d+% \d+% at/, 'organic feathered mood perimeter plane');
    assert.equal(veilCheck.meshAAnim, 'mesh-drift-a', 'plane A gently drifts at idle');
    assert.equal(veilCheck.meshBAnim, 'mesh-drift-b', 'plane B gently counter-drifts at idle');
    assert.match(veilCheck.moodWrapTransition, /opacity/, 'smooth idle->active->settling->idle crossfade');
    assert.equal(veilCheck.hasVignette, true, 'center obsidian reading clarity veil present');
    assert.equal(veilCheck.starGroups, 3, '3 static SVG margin star groups');
    assert.ok(veilCheck.stars >= 18 && veilCheck.stars <= 24, '18-24 margin starlight pinpoints');
    assert.ok(veilCheck.motes >= 8 && veilCheck.motes <= 10, '8-10 whisper-soft margin dust motes');

    // Navigate via smoothed 03-cinematic-depth-push into Chat.
    await page.getByRole('button', { name: 'Start chatting', exact: true }).click();
    await page.waitForFunction(() => !document.querySelector('#app')?.classList.contains('is-transitioning') && !document.querySelector('.chat')?.hidden);

    // Verify zero continuous background RAF loop at idle over 300ms.
    await page.evaluate(() => window.__resetRafCount());
    await page.waitForTimeout(300);
    assert.equal(await page.evaluate(() => window.__getRafCount()), 0, `${width}x${height} zero continuous main-thread RAF callbacks at idle`);

    // Send a multi-line turn and verify WCAG contrast >= 4.5:1 + zero composer glow + zero overflow.
    await page.getByRole('textbox', { name: 'Message' }).fill('Organic twilight framing veil check\nSecond line for multi-line ergonomics');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await page.getByText('[Local fixture] The technical chat flow is working.', { exact: true }).waitFor();

    assert.ok((await measureContrast(page.locator('.mikiru-message .message-text').first())) >= 4.5);
    assert.ok((await measureContrast(page.locator('.user-message .message-text').first())) >= 4.5);
    assert.equal(await page.locator('.input-wrap').evaluate(el => getComputedStyle(el, '::before').content), 'none');
    assert.equal(await page.locator('.input-wrap').evaluate(el => getComputedStyle(el, '::after').content), 'none');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, `${width}x${height} zero overflow`);

    if (width === 1280) {
      // Verify glow lingers in `settling` after reply reveal (2800ms non-blocking hold).
      await page.waitForTimeout(550);
      assert.equal(await page.locator('.chat-ambience').getAttribute('data-bg-activity'), 'settling', 'glow holds in settling after reply reveal');

      // Rapid back-to-back send cancels the pending settle timer cleanly without blocking typing/sending.
      await page.getByRole('textbox', { name: 'Message' }).fill('Second rapid message cancels settle hold');
      await page.getByRole('button', { name: 'Send', exact: true }).click();
      await page.waitForFunction(() => document.querySelectorAll('.mikiru-message').length === 2);
      await page.waitForTimeout(600);
      assert.equal(await page.locator('.chat-ambience').getAttribute('data-bg-activity'), 'settling', 'fresh settle hold active after second reply');

      // After the 2800ms hold window elapses, data-bg-activity returns cleanly to `idle` and eases gently down.
      await page.waitForFunction(() => document.querySelector('.chat-ambience')?.getAttribute('data-bg-activity') === 'idle', { timeout: 4500 });
      await page.waitForFunction(() => {
        const wrap = document.querySelector('.ambience-mood-wrap');
        return !!wrap && parseFloat(getComputedStyle(wrap).opacity) <= 0.28;
      }, { timeout: 4000 });

      // Verify document.hidden sets animation-play-state: paused across all background layers.
      await page.evaluate(() => {
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      const pausedState = await page.evaluate(() => ({
        hiddenAttr: document.documentElement.dataset.pageHidden,
        meshAPlay: getComputedStyle(document.querySelector('.ambience-mesh-a')).animationPlayState,
        meshBPlay: getComputedStyle(document.querySelector('.ambience-mesh-b')).animationPlayState,
        meshMoodPlay: getComputedStyle(document.querySelector('.ambience-mesh-mood')).animationPlayState,
        starPlay: getComputedStyle(document.querySelector('.star-group-a')).animationPlayState,
        motePlay: getComputedStyle(document.querySelector('.ambience-mote')).animationPlayState,
      }));
      assert.equal(pausedState.hiddenAttr, 'true');
      assert.equal(pausedState.meshAPlay, 'paused');
      assert.equal(pausedState.meshBPlay, 'paused');
      assert.equal(pausedState.meshMoodPlay, 'paused');
      assert.equal(pausedState.starPlay, 'paused');
      assert.equal(pausedState.motePlay, 'paused');

      await page.evaluate(() => {
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      assert.equal(await page.locator('.ambience-mesh-a').evaluate(el => getComputedStyle(el).animationPlayState), 'running');

      // Verify prefers-reduced-motion skips the 2800ms hold (settles immediately to idle) and disables animations.
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.getByRole('textbox', { name: 'Message' }).fill('Reduced motion immediate settle check');
      await page.getByRole('button', { name: 'Send', exact: true }).click();
      await page.waitForFunction(() => document.querySelectorAll('.mikiru-message').length === 3);
      assert.equal(await page.locator('.chat-ambience').getAttribute('data-bg-activity'), 'idle', 'reduced motion skips multi-second settle hold');

      const reducedState = await page.evaluate(() => {
        const amb = document.querySelector('.chat-ambience');
        const wrap = document.querySelector('.ambience-mood-wrap');
        amb.dataset.bgActivity = 'idle';
        const idleOp = parseFloat(getComputedStyle(wrap).opacity);
        amb.dataset.bgActivity = 'active';
        const activeOp = parseFloat(getComputedStyle(wrap).opacity);
        amb.dataset.bgActivity = 'idle';
        return {
          meshAAnim: getComputedStyle(document.querySelector('.ambience-mesh-a')).animationName,
          meshBAnim: getComputedStyle(document.querySelector('.ambience-mesh-b')).animationName,
          meshMoodAnim: getComputedStyle(document.querySelector('.ambience-mesh-mood')).animationName,
          starAnim: getComputedStyle(document.querySelector('.star-group-a')).animationName,
          moteAnim: getComputedStyle(document.querySelector('.ambience-mote')).animationName,
          idleOp,
          activeOp,
        };
      });
      assert.equal(reducedState.meshAAnim, 'none');
      assert.equal(reducedState.meshBAnim, 'none');
      assert.equal(reducedState.meshMoodAnim, 'none');
      assert.equal(reducedState.starAnim, 'none');
      assert.equal(reducedState.moteAnim, 'none');
      assert.ok(reducedState.activeOp > reducedState.idleOp + 0.25, 'reduced motion keeps calm static idle->active tint shift');
    }

    assert.deepEqual(errors, []);
    await context.close();
  }
  console.log('Organic twilight framing veil passed: zero <canvas>, zero idle RAF loop, multi-stop feathered elliptical perimeter mesh + center vignette, 3 SVG star groups, feathered margin motes, smooth idle->active->settling->idle mood bloom, WCAG contrast >= 4.5, document.hidden pause, prefers-reduced-motion, and 200% zoom.');
} finally {
  await browser.close();
}
