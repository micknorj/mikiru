import { createRequire } from 'node:module';
import { writeFile } from 'node:fs/promises';
import assert from 'node:assert/strict';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE ?? 'playwright');
const browser = await chromium.launch({ headless: true });
const base = process.env.MIKIRU_PREVIEW_URL ?? 'http://127.0.0.1:5173/';

try {
  // Cover narrow mobile, tablet, 200%-zoom effective viewport (640x400), laptop, and desktop.
  for (const [width, height] of [[320, 568], [390, 844], [640, 400], [820, 700], [1024, 768], [1440, 900], [1920, 1080]]) {
    const context = await browser.newContext({ viewport: { width, height }, timezoneId: 'Asia/Bangkok', reducedMotion: 'reduce' });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.clock.install({ time: new Date('2026-10-05T05:00:00Z') });
    await page.goto(base);
    await page.getByRole('button', { name: 'Start chatting' }).waitFor();
    await page.waitForFunction(() => document.querySelector('.portrait')?.naturalWidth > 0);

    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, `${width}x${height} landing overflow`);

    // Verify monospace strictly on Mikiru wordmark, system sans on body/buttons/About.
    const landingAudit = await page.evaluate(() => {
      const landing = document.querySelector('.landing');
      const scrimBg = getComputedStyle(landing, '::after').backgroundImage;
      const secondaryBtn = document.querySelector('.landing-actions .secondary');
      return {
        titleFont: getComputedStyle(document.querySelector('.landing-title')).fontFamily,
        bodyFont: getComputedStyle(document.body).fontFamily,
        btnFont: getComputedStyle(document.querySelector('.landing-actions .primary')).fontFamily,
        layoutView: getComputedStyle(landing).getPropertyValue('--layout-view').trim(),
        scrimBg,
        secondaryBg: getComputedStyle(secondaryBtn).backgroundColor,
      };
    });
    assert.match(landingAudit.titleFont, /monospace|Consolas|Menlo|Monaco/i, 'Mikiru Landing title uses monospace');
    assert.doesNotMatch(landingAudit.bodyFont, /monospace/i, 'body uses system sans');
    assert.doesNotMatch(landingAudit.btnFont, /monospace/i, 'buttons use system sans');
    if (landingAudit.layoutView === 'mobile') {
      assert.match(landingAudit.scrimBg, /0\.98/, `${width}x${height} mobile Landing has darker high-contrast scrim`);
      assert.match(landingAudit.scrimBg, /0\.86/, `${width}x${height} mobile Landing dims mid/lower text zone`);
      assert.notEqual(landingAudit.secondaryBg, 'rgba(0, 0, 0, 0)', `${width}x${height} mobile About button has dark backing`);
    }

    // Verify About uses shared ../design/src/base.css properties only (no visible heading, aria-label="About").
    await page.getByRole('button', { name: 'About', exact: true }).click();
    const aboutCheck = await page.evaluate(() => {
      const dialog = document.querySelector('dialog.about');
      const copy = dialog?.querySelector('.about-copy');
      const close = dialog?.querySelector('.about-close');
      const style = dialog ? getComputedStyle(dialog) : null;
      const backdrop = dialog ? getComputedStyle(dialog, '::backdrop') : null;
      const fonts = [...(copy?.querySelectorAll('h2, h3, p, strong, a') ?? [])].map(el => getComputedStyle(el).fontFamily);
      return {
        hasSharedClass: !!dialog && !!copy && !!close,
        hasCustomOverrideClass: dialog?.classList.contains('about-dialog') ?? true,
        ariaLabel: dialog?.getAttribute('aria-label') ?? '',
        headingCount: copy?.querySelectorAll('h2').length ?? -1,
        subheadingCount: copy?.querySelectorAll('h3').length ?? -1,
        paragraphCount: copy?.querySelectorAll('p').length ?? 0,
        fontSize: style ? parseFloat(style.fontSize) : 0,
        textAlign: style?.textAlign ?? '',
        backdropBg: backdrop?.backgroundColor ?? '',
        text: copy?.textContent ?? '',
        anyMonoInsideAbout: fonts.some(f => /monospace/i.test(f)),
      };
    });
    assert.equal(aboutCheck.hasSharedClass, true, 'About adopts shared base.css dialog.about');
    assert.equal(aboutCheck.hasCustomOverrideClass, false, 'About has zero custom .about-dialog override class');
    assert.equal(aboutCheck.ariaLabel, 'About', 'About dialog has accessible aria-label');
    assert.equal(aboutCheck.headingCount, 0, 'About opens cleanly without visible "About Mikiru" heading');
    assert.equal(aboutCheck.subheadingCount, 0, 'About has no cramped bold h3 subheadings');
    assert.equal(aboutCheck.paragraphCount, 4, 'About has 3 concise paragraphs + credit line');
    assert.equal(aboutCheck.fontSize, 14, 'About matches base.css var(--small) 14px');
    assert.equal(aboutCheck.textAlign, 'left', 'About is left-aligned per base.css');
    assert.equal(aboutCheck.backdropBg, 'rgba(0, 0, 0, 0.8)', 'About backdrop uses exact base.css rgb(0 0 0 / 80%)');
    assert.equal(aboutCheck.anyMonoInsideAbout, false, 'monospace is strictly on Mikiru wordmark, never inside About');
    assert.doesNotMatch(aboutCheck.text, /About Mikiru/);
    assert.match(aboutCheck.text, /Groq/);
    assert.match(aboutCheck.text, /Cloudflare Workers AI/);
    assert.match(aboutCheck.text, /Cloudflare Turnstile/);
    await page.keyboard.press('Escape');
    await page.getByRole('dialog').waitFor({ state: 'hidden' });

    await page.getByRole('button', { name: 'Start chatting' }).click();
    assert.equal(await page.locator('.pre-send-disclosure').count(), 0, 'zero inline chat disclaimer');
    assert.equal(await page.locator('.chat .portrait').count(), 0, 'no character art inside Chat');

    // Send 1 turn and check right-aligned user turn, no left bar, balanced non-dangling divider, composer hairline fade & options menu.
    await page.getByRole('textbox', { name: 'Message' }).fill('Alignment and divider check');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await page.getByText('[Local fixture] The technical chat flow is working.', { exact: true }).waitFor();

    // Open options menu briefly to audit flat borderless elevated surface, nested corners & subtle divider above Reset.
    await page.getByRole('button', { name: 'Chat options' }).click();
    const menuAudit = await page.evaluate(() => {
      const menu = document.querySelector('.options-menu');
      const item = document.querySelector('.options-item');
      const divider = document.querySelector('.options-divider');
      const ms = getComputedStyle(menu);
      const is = getComputedStyle(item);
      const ds = divider ? getComputedStyle(divider) : null;
      return {
        boxShadow: ms.boxShadow,
        borderWidth: ms.borderTopWidth,
        menuRadius: parseFloat(ms.borderTopLeftRadius),
        itemRadius: parseFloat(is.borderTopLeftRadius),
        itemMinHeight: parseFloat(is.minHeight),
        itemFontSize: parseFloat(is.fontSize),
        hasDivider: !!divider && divider.getAttribute('role') === 'separator',
        dividerHeight: ds ? parseFloat(ds.height) : 0,
      };
    });
    assert.equal(menuAudit.boxShadow, 'none', 'options menu uses flat shared-design surface without shadow bloat');
    assert.equal(menuAudit.borderWidth, '0px', 'options menu has zero decorative outer border');
    assert.equal(menuAudit.menuRadius, 20, 'options menu outer radius = var(--radius) + var(--space-2)');
    assert.equal(menuAudit.itemRadius, 12, 'options menu item radius = var(--radius)');
    assert.ok(menuAudit.itemMinHeight >= 44, 'options menu item has >= 44px touch target');
    assert.equal(menuAudit.itemFontSize, 14, 'options menu item uses base.css var(--small) 14px');
    assert.equal(menuAudit.hasDivider, true, 'options menu renders subtle hairline divider above Reset');
    assert.equal(menuAudit.dividerHeight, 1, 'options divider is a crisp 1px hairline');

    // Open promoted Editorial Split Sheet Switch Character dialog and verify full-bleed portrait cards, 2-line descriptions & zero Active badge.
    await page.getByRole('menuitem', { name: 'Switch Character' }).click();
    await page.locator('dialog.character-dialog[open]').waitFor();
    const switcherAudit = await page.evaluate(() => {
      const dialog = document.querySelector('dialog.character-dialog');
      const cards = [...dialog.querySelectorAll('.character-card')];
      const firstCard = cards[0];
      const firstArt = firstCard?.querySelector('.character-card-art');
      const cardRect = firstCard?.getBoundingClientRect();
      const artRect = firstArt?.getBoundingClientRect();
      const names = cards.map(c => c.querySelector('.character-card-name').getBoundingClientRect());
      const descs = cards.map(c => {
        const el = c.querySelector('.character-card-desc');
        const r = el.getBoundingClientRect();
        const lh = parseFloat(getComputedStyle(el).lineHeight);
        return { height: r.height, lines: r.height / lh };
      });
      return {
        cardCount: cards.length,
        badgeCount: dialog.querySelectorAll('.character-card-badge').length,
        hasActiveText: /\bActive\b/.test(dialog.textContent ?? ''),
        cardBorderWidth: firstCard ? getComputedStyle(firstCard).borderTopWidth : '',
        cardScrimBg: firstCard ? getComputedStyle(firstCard, '::after').backgroundImage : '',
        artObjectFit: firstArt ? getComputedStyle(firstArt).objectFit : '',
        artFullBleed: !!cardRect && !!artRect && Math.abs(cardRect.width - artRect.width) <= 2 && Math.abs(cardRect.height - artRect.height) <= 2,
        titleBaselineDelta: names.length === 2 ? Math.abs(names[0].top - names[1].top) : 0,
        descLines: descs.map(d => d.lines),
      };
    });
    assert.equal(switcherAudit.cardCount, 2, 'switcher shows Mikiru & Marin cards');
    assert.equal(switcherAudit.badgeCount, 0, 'zero badge element on switcher cards');
    assert.equal(switcherAudit.hasActiveText, false, 'zero visible "Active" badge text');
    assert.equal(switcherAudit.cardBorderWidth, '0px', 'switcher cards have zero decorative borders');
    assert.match(switcherAudit.cardScrimBg, /linear-gradient/, 'switcher cards have smooth dark fade scrim');
    assert.equal(switcherAudit.artObjectFit, 'cover', 'switcher portraits use edge-to-edge cover framing');
    assert.equal(switcherAudit.artFullBleed, true, 'switcher portrait fills 100% of card');
    if (width >= 1024) {
      assert.ok(switcherAudit.titleBaselineDelta <= 1.5, `${width}x${height} switcher card titles sit on same baseline (delta=${switcherAudit.titleBaselineDelta.toFixed(2)})`);
      for (const lines of switcherAudit.descLines) {
        assert.ok(lines <= 2.25, `${width}x${height} switcher card description fits cleanly in 2 lines (${lines.toFixed(2)})`);
      }
    }
    await page.keyboard.press('Escape');
    await page.locator('dialog.character-dialog').waitFor({ state: 'hidden' });

    // Focus composer to check smooth focus hairline fade (zero ::after expanding bar, zero glow).
    await page.getByRole('textbox', { name: 'Message' }).focus();
    const chatCheck = await page.evaluate(() => {
      const user = document.querySelector('.user-message');
      const mikiru = document.querySelector('.mikiru-message');
      const wrap = document.querySelector('.input-wrap');
      const userStyle = getComputedStyle(user);
      const mikiruStyle = getComputedStyle(mikiru);
      const wrapStyle = getComputedStyle(wrap);
      const brandStyle = getComputedStyle(document.querySelector('.brand-home'));
      const textStyle = getComputedStyle(mikiru.querySelector('.message-text'));
      return {
        overflow: document.documentElement.scrollWidth > innerWidth,
        transcriptOverflow: document.querySelector('.transcript').scrollWidth > document.querySelector('.transcript').clientWidth,
        minFontSize: Math.min(...[...document.querySelectorAll('button, .message-text, .message-meta, .input')].map(el => parseFloat(getComputedStyle(el).fontSize))),
        userAlign: userStyle.textAlign,
        userBorderLeft: userStyle.borderLeftWidth,
        userBorderTop: userStyle.borderTopWidth,
        userBorderBottom: userStyle.borderBottomWidth,
        mikiruAlign: mikiruStyle.textAlign,
        mikiruBorderTop: mikiruStyle.borderTopWidth,
        mikiruBorderBottom: mikiruStyle.borderBottomWidth,
        brandFont: brandStyle.fontFamily,
        messageFont: textStyle.fontFamily,
        messageSize: parseFloat(textStyle.fontSize),
        composerBeforeContent: getComputedStyle(wrap, '::before').content,
        composerAfterContent: getComputedStyle(wrap, '::after').content,
        composerBorderTop: wrapStyle.borderTopWidth,
        composerBorderBottom: wrapStyle.borderBottomWidth,
        composerFocusBottomColor: wrapStyle.borderBottomColor,
        composerRadius: wrapStyle.borderRadius,
      };
    });

    assert.equal(chatCheck.overflow, false, `${width}x${height} chat overflow`);
    assert.equal(chatCheck.transcriptOverflow, false, `${width}x${height} transcript overflow`);
    assert.ok(chatCheck.minFontSize >= 13, `${width}x${height} readable font sizes >= 13px`);
    assert.equal(chatCheck.messageSize, 16, 'chat body matches base.css 16px');
    assert.match(chatCheck.brandFont, /monospace|Consolas|Menlo|Monaco/i, 'Chat Mikiru title uses monospace');
    assert.doesNotMatch(chatCheck.messageFont, /monospace/i, 'chat messages use system sans');
    assert.equal(chatCheck.userAlign, 'right', 'user turns right-aligned');
    assert.equal(chatCheck.userBorderLeft, '0px', 'no left color bar on user turns');
    assert.equal(chatCheck.userBorderTop, '0px', 'no divider above first message');
    assert.equal(chatCheck.mikiruAlign, 'left', 'Mikiru turns left-aligned');
    assert.equal(chatCheck.mikiruBorderTop, '1px', 'divider appears between messages when reply is added');
    assert.equal(chatCheck.mikiruBorderBottom, '0px', 'no dangling divider beneath latest reply');
    assert.equal(chatCheck.composerBeforeContent, 'none', 'zero glow ::before on composer');
    assert.equal(chatCheck.composerAfterContent, 'none', 'zero expanding ::after bar on composer');
    assert.equal(chatCheck.composerBorderTop, '0px', 'open editorial rule has no top border');
    assert.equal(chatCheck.composerBorderBottom, '1px', 'open editorial rule has bottom hairline');
    assert.equal(chatCheck.composerFocusBottomColor, 'rgb(229, 178, 190)', 'focused hairline fades cleanly to --color-focus');
    assert.equal(chatCheck.composerRadius, '0px', 'open editorial rule stays borderless/flat');
    assert.deepEqual(errors, []);
    await context.close();
  }

  // Verify Vite dev private-file isolation.
  const isoContext = await browser.newContext({ reducedMotion: 'reduce' });
  await writeFile('.local/browser-isolation-probe.txt', 'SYNTHETIC_PRIVATE_BOUNDARY_TEST');
  for (const path of ['.private/character-spec.md', '.private/character.webp', 'src/backend/worker.ts', '.local/browser-isolation-probe.txt']) {
    const response = await isoContext.request.get(new URL(path, base).href);
    if (response.status() !== 403) {
      assert.notEqual(path, '.local/browser-isolation-probe.txt');
      assert.equal(response.status(), 200, path);
      assert.match(response.headers()['content-type'] ?? '', /text\/html/);
    }
  }
  await isoContext.close();
  console.log('Passed 7 responsive/200%-zoom layouts: darker mobile Landing scrim, open-editorial-rule smooth focus fade, pure base.css About dialog, base.css font & --space scale, flat shared-design options menu, monospace strictly on Mikiru, right-aligned user turns, non-dangling dividers, and private-file isolation.');
} finally {
  await browser.close();
}
