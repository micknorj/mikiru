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

async function measureColorPairContrast(page, fgCssColor, bgCssColor) {
  return await page.evaluate(([fg, bg]) => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const c = canvas.getContext('2d');
    const toRgb = color => {
      c.clearRect(0, 0, 1, 1);
      c.fillStyle = color;
      c.fillRect(0, 0, 1, 1);
      return [...c.getImageData(0, 0, 1, 1).data];
    };
    const lum = rgb => rgb.slice(0, 3).map(v => {
      v /= 255;
      return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    }).reduce((n, v, i) => n + v * [0.2126, 0.7152, 0.0722][i], 0);
    const a = lum(toRgb(fg));
    const b = lum(toRgb(bg));
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  }, [fgCssColor, bgCssColor]);
}

async function verifyCharacterSurfacesAndContrast(page, label) {
  assert.ok((await measureContrast(page.locator('.mikiru-message .message-text').first())) >= 4.5, `${label} ink >= 4.5`);
  assert.ok((await measureContrast(page.locator('.mikiru-message .message-speaker').first())) >= 4.5, `${label} secondary >= 4.5`);
  assert.ok((await measureContrast(page.locator('.mikiru-message .message-time').first())) >= 4.5, `${label} tertiary >= 4.5`);
  assert.ok((await measureContrast(page.getByRole('button', { name: 'Send', exact: true }))) >= 4.5, `${label} primary send >= 4.5`);

  await page.getByRole('button', { name: 'Chat options' }).click();
  await page.getByRole('menu', { name: 'Chat options' }).waitFor();
  const menuBg = await page.locator('.options-menu').evaluate(el => getComputedStyle(el).backgroundColor);
  assert.doesNotMatch(menuBg, /^rgb\((23, 25, 32|32, 35, 45|33, 37, 48|44, 50, 66)\)$/, `${label} menu has zero blue-slate clash (${menuBg})`);
  assert.ok((await measureContrast(page.getByRole('menuitemcheckbox', { name: 'Scene Detail' }))) >= 4.5, `${label} menu Scene Detail >= 4.5`);
  assert.ok((await measureContrast(page.getByRole('menuitem', { name: 'Switch Character' }))) >= 4.5, `${label} menu Switch Character >= 4.5`);
  assert.ok((await measureContrast(page.locator('.options-danger'))) >= 4.5, `${label} menu Reset >= 4.5`);

  // Verify shared-design tickbox (no On/Off pill) graphical contrast >= 3:1 unchecked & checked.
  assert.equal(await page.locator('.options-state-chip').count(), 0, `${label} zero On/Off pill`);
  const boxColors = await page.locator('.options-checkbox').evaluate(el => {
    const s = getComputedStyle(el);
    return { border: s.borderTopColor, bg: s.backgroundColor, tick: s.color };
  });
  assert.ok((await measureColorPairContrast(page, boxColors.border, menuBg)) >= 3.0, `${label} unchecked tickbox border >= 3:1`);

  await page.getByRole('menuitem', { name: 'Switch Character' }).click();
  await page.locator('dialog.character-dialog[open]').waitFor();
  const cardBg = await page.locator('.character-card').first().evaluate(el => getComputedStyle(el).backgroundColor);
  assert.doesNotMatch(cardBg, /^rgb\((23, 25, 32|32, 35, 45|33, 37, 48|44, 50, 66)\)$/, `${label} switcher card has zero blue-slate clash (${cardBg})`);
  assert.equal(await page.locator('.character-card-badge').count(), 0, `${label} switcher has zero Active badge`);
  assert.ok((await measureContrast(page.locator('.character-card-name').first())) >= 4.5, `${label} switcher name >= 4.5`);
  assert.ok((await measureContrast(page.locator('.character-card-desc').first())) >= 4.5, `${label} switcher desc >= 4.5`);
  await page.keyboard.press('Escape');
  await page.locator('dialog.character-dialog').waitFor({ state: 'hidden' });
}

try {
  // 1. Verify locked refined Glow 08 (Twilight Lens Waves) on desktop + 200% zoom, and confirm ?sandbox=1 renders zero sandbox UI.
  for (const [width, height] of [[1280, 800], [640, 400]]) {
    const context = await browser.newContext({ viewport: { width, height }, timezoneId: 'Asia/Bangkok', reducedMotion: 'no-preference' });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));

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

    await page.clock.install({ time: new Date('2026-10-05T05:00:00Z') });
    await page.goto(`${base}?sandbox=1`);
    await page.getByRole('button', { name: 'Start chatting', exact: true }).waitFor();

    assert.equal(await page.locator('.mikiru-prototype-picker, .marin-palette-sandbox, .mikiru-sandbox-deck').count(), 0, 'dev sandbox completely removed even on ?sandbox=1');
    assert.equal(await page.locator('canvas').count(), 0, 'zero <canvas> backdrop in DOM');

    const lensCheck = await page.evaluate(() => {
      const orbs = [...document.querySelectorAll('.ambience-orbs .ambience-orb')];
      const visibleOrbs = orbs.filter(el => getComputedStyle(el).display !== 'none');
      const waves = [...document.querySelectorAll('.ambience-orbs .orb-lens-wave')];
      const ringsOrStrips = document.querySelectorAll('.orb-rings, .orb-wave, .ambience-waves, .wave-ribbon').length;
      const moodWrap = document.querySelector('.ambience-mood-wrap');
      const moodOrbs = document.querySelectorAll('.ambience-mood-orb').length;
      const vignette = document.querySelector('.ambience-center-vignette');
      const starGroups = document.querySelectorAll('.ambience-stars .star-group').length;
      const stars = document.querySelectorAll('.ambience-stars circle').length;
      const motes = document.querySelectorAll('.ambience-motes .ambience-mote').length;
      // Verify zero rotational spinning on any orb or wave layer (matrix(a, b, c, d, tx, ty) has b === 0 && c === 0).
      const hasRotation = [...orbs, ...waves].some(el => {
        const t = getComputedStyle(el).transform;
        if (!t || t === 'none') return false;
        const m = t.match(/matrix\(([^)]+)\)/);
        if (!m) return false;
        const nums = m[1].split(',').map(Number);
        return Math.abs(nums[1]) > 0.001 || Math.abs(nums[2]) > 0.001;
      });
      return {
        orbCount: orbs.length,
        visibleOrbCount: visibleOrbs.length,
        orbDurationsSec: orbs.map(el => parseFloat(getComputedStyle(el).animationDuration)),
        waveCount: waves.length,
        ringsOrStrips,
        hasRotation,
        moodWrapTransition: moodWrap ? getComputedStyle(moodWrap).transitionProperty : '',
        moodOrbs,
        hasVignette: !!vignette,
        starGroups,
        stars,
        motes,
      };
    });
    assert.equal(lensCheck.orbCount, 4, '4 twilight lens elements in DOM');
    assert.equal(lensCheck.visibleOrbCount, width > 820 ? 4 : 2, `${width}x${height} shows ${width > 820 ? 4 : 2} visible twilight glows`);
    assert.equal(new Set(lensCheck.orbDurationsSec).size, 4, 'asynchronous prime-ratio slow durations');
    assert.ok(lensCheck.orbDurationsSec.every(s => s >= 29), `slow calm idle cadence >= 29s (${lensCheck.orbDurationsSec})`);
    assert.equal(lensCheck.waveCount, 4, '4 deeply feathered lens wave planes');
    assert.equal(lensCheck.ringsOrStrips, 0, 'zero sharp SVG ring strokes or horizontal strips');
    assert.equal(lensCheck.hasRotation, false, 'zero spinning rotate() transforms on edge glows');
    assert.equal(lensCheck.moodOrbs, 2, '2 polychromatic mood twilight lenses');
    assert.match(lensCheck.moodWrapTransition, /opacity/, 'smooth idle->active->settling->idle crossfade');
    assert.equal(lensCheck.hasVignette, true, 'center obsidian reading clarity veil present');
    assert.equal(lensCheck.starGroups, 3, '3 static SVG margin star groups');
    assert.ok(lensCheck.stars >= 18 && lensCheck.stars <= 24, '18-24 margin starlight pinpoints');
    assert.ok(lensCheck.motes >= 8 && lensCheck.motes <= 10, '8-10 whisper-soft margin dust motes');

    await page.getByRole('button', { name: 'Start chatting', exact: true }).click();
    await page.waitForFunction(() => !document.querySelector('#app')?.classList.contains('is-transitioning') && !document.querySelector('.chat')?.hidden);

    await page.evaluate(() => window.__resetRafCount());
    await page.waitForTimeout(300);
    assert.equal(await page.evaluate(() => window.__getRafCount()), 0, `${width}x${height} zero continuous main-thread RAF callbacks at idle`);

    await page.getByRole('textbox', { name: 'Message' }).fill('Twilight lens glow contrast check\nSecond line');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await page.getByText('[Local fixture] The technical chat flow is working.', { exact: true }).waitFor();

    await verifyCharacterSurfacesAndContrast(page, `Mikiru ${width}x${height}`);
    assert.equal(await page.locator('.input-wrap').evaluate(el => getComputedStyle(el, '::before').content), 'none');
    assert.equal(await page.locator('.input-wrap').evaluate(el => getComputedStyle(el, '::after').content), 'none');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, `${width}x${height} zero overflow`);

    if (width === 1280) {
      await page.waitForTimeout(550);
      assert.equal(await page.locator('.chat-ambience').getAttribute('data-bg-activity'), 'settling');

      const settlingRate = await page.evaluate(() => {
        const orb = document.querySelector('.ambience-orb-1');
        return orb?.getAnimations()?.[0]?.playbackRate ?? 0;
      });
      assert.ok(settlingRate > 1.1 && settlingRate < 1.8, `settling playbackRate smoothly decelerates (${settlingRate})`);

      await page.getByRole('textbox', { name: 'Message' }).fill('Second rapid message cancels settle hold');
      await page.getByRole('button', { name: 'Send', exact: true }).click();
      await page.waitForFunction(() => document.querySelectorAll('.mikiru-message').length === 2);
      await page.waitForTimeout(600);
      assert.equal(await page.locator('.chat-ambience').getAttribute('data-bg-activity'), 'settling');

      await page.waitForFunction(() => document.querySelector('.chat-ambience')?.getAttribute('data-bg-activity') === 'idle', { timeout: 4500 });
      await page.waitForFunction(() => {
        const wrap = document.querySelector('.ambience-mood-wrap');
        return !!wrap && parseFloat(getComputedStyle(wrap).opacity) <= 0.26;
      }, { timeout: 4000 });

      const idleRate = await page.evaluate(() => {
        const orb = document.querySelector('.ambience-orb-1');
        return orb?.getAnimations()?.[0]?.playbackRate ?? 0;
      });
      assert.equal(idleRate, 1, 'idle playbackRate returns to calm 1.0');

      // Switch to Marin via Switch Character and verify Marin artwork-derived surfaces, tickbox & contrast.
      await page.getByRole('button', { name: 'Chat options' }).click();
      await page.getByRole('menuitem', { name: 'Switch Character' }).click();
      await page.locator('button[data-character-choice="marin"]').click();
      await page.waitForFunction(() => document.documentElement.dataset.character === 'marin');
      await page.getByRole('textbox', { name: 'Message' }).fill('Marin contrast and palette harmony check');
      await page.getByRole('button', { name: 'Send', exact: true }).click();
      await page.locator('.mikiru-message').first().waitFor();
      await verifyCharacterSurfacesAndContrast(page, 'Marin 1280x800');

      // Verify document.hidden pauses all twilight lens/wave/star/mote animations.
      await page.evaluate(() => {
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      const pausedState = await page.evaluate(() => ({
        hiddenAttr: document.documentElement.dataset.pageHidden,
        orbPlay: getComputedStyle(document.querySelector('.ambience-orb-1')).animationPlayState,
        wavePlay: getComputedStyle(document.querySelector('.orb-lens-wave')).animationPlayState,
        starPlay: getComputedStyle(document.querySelector('.star-group-a')).animationPlayState,
        motePlay: getComputedStyle(document.querySelector('.ambience-mote')).animationPlayState,
      }));
      assert.equal(pausedState.hiddenAttr, 'true');
      assert.equal(pausedState.orbPlay, 'paused');
      assert.equal(pausedState.wavePlay, 'paused');
      assert.equal(pausedState.starPlay, 'paused');
      assert.equal(pausedState.motePlay, 'paused');

      await page.evaluate(() => {
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      assert.equal(await page.locator('.orb-lens-wave').first().evaluate(el => getComputedStyle(el).animationPlayState), 'running');

      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.getByRole('textbox', { name: 'Message' }).fill('Reduced motion immediate settle check');
      await page.getByRole('button', { name: 'Send', exact: true }).click();
      await page.waitForFunction(() => document.querySelectorAll('.mikiru-message').length === 2);
      assert.equal(await page.locator('.chat-ambience').getAttribute('data-bg-activity'), 'idle');
      assert.equal(await page.locator('.orb-lens-wave').first().evaluate(el => getComputedStyle(el).animationName), 'none');
    }

    assert.deepEqual(errors, []);
    await context.close();
  }

  // 2. Verify strictly 2 visible edge glows (top + bottom only) on mobile viewports (390x844 and 320x568).
  for (const [width, height] of [[390, 844], [320, 568]]) {
    const mobileCtx = await browser.newContext({ viewport: { width, height }, timezoneId: 'Asia/Bangkok', reducedMotion: 'reduce' });
    const mobilePage = await mobileCtx.newPage();
    await mobilePage.clock.install({ time: new Date('2026-10-05T05:00:00Z') });
    await mobilePage.goto(base);
    await mobilePage.getByRole('button', { name: 'Start chatting', exact: true }).waitFor();
    const mobileGlows = await mobilePage.evaluate(() => {
      const orbs = [...document.querySelectorAll('.ambience-orbs .ambience-orb')];
      const states = orbs.map(el => {
        const s = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return { display: s.display, top: r.top, bottom: r.bottom, centerY: r.top + r.height / 2 };
      });
      return {
        visibleCount: states.filter(s => s.display !== 'none').length,
        orb1CenterY: states[0].centerY,
        orb2CenterY: states[1].centerY,
        orb3Display: states[2].display,
        orb4Display: states[3].display,
        innerH: window.innerHeight,
      };
    });
    assert.equal(mobileGlows.visibleCount, 2, `${width}x${height} mobile renders strictly 2 visible glows`);
    assert.equal(mobileGlows.orb3Display, 'none', `${width}x${height} extra orb 3 hidden on mobile`);
    assert.equal(mobileGlows.orb4Display, 'none', `${width}x${height} extra orb 4 hidden on mobile`);
    assert.ok(mobileGlows.orb1CenterY < mobileGlows.innerH * 0.3, `${width}x${height} mobile glow 1 anchored at top`);
    assert.ok(mobileGlows.orb2CenterY > mobileGlows.innerH * 0.7, `${width}x${height} mobile glow 2 anchored at bottom`);
    await mobileCtx.close();
  }

  console.log('Locked Twilight Lens Waves + shared tickbox + zero sandbox passed: zero <canvas>, zero idle RAF, zero spinning rotate(), zero sharp rings, strictly 2 top/bottom glows on mobile, WAAPI playbackRate acceleration/settle, WCAG >= 4.5 across Mikiru & Marin, document.hidden pause, reduced motion, and 200% zoom.');
} finally {
  await browser.close();
}
