import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, access } from 'node:fs/promises';
import { sleepInterval, sleepState, sleepStatusMessage } from '../src/frontend/sleep.ts';
import { moodGlowFromState } from '../src/shared/mood-tint.ts';
import { initialMood } from '../src/shared/state.ts';
import { now } from './fixtures.ts';

test('locked intimate-evening + artwork-derived Marin + split-sheet Switcher + shared tickbox + Twilight Lens Waves (no spin, no sandbox)', async () => {
  const html = await readFile('index.html', 'utf8');
  const css = await readFile('src/frontend/style.css', 'utf8');
  const baseCss = await readFile('src/frontend/styles/base.css', 'utf8');
  const mainTs = await readFile('src/frontend/main.ts', 'utf8');

  assert.doesNotMatch(html, /Caveat|caveat|preload|data-appearance-init|mikiru\.appearance/i);
  assert.match(html, /theme-color" content="#100e13"/);
  assert.doesNotMatch(css, /Caveat|Georgia|Times New Roman|appearance-select|blur\(20px\)|\.input-wrap::before|ambience-canvas|ambience-waves|wave-ribbon|orb-wave|orb-rings|options-state-chip|character-card-badge|#171920|#20232d|#313646|rotate\(/i);
  assert.doesNotMatch(css, /@layer[^;]*sandbox/i);
  assert.match(css, /--color-ground:\s*#100e13/);
  assert.match(css, /:root\[data-character="marin"\]/);
  assert.match(css, /--color-ground:\s*#120f10/);
  assert.match(css, /\.brand\s*\{\s*font-family:\s*var\(--font-mono\)/);
  assert.match(css, /\.ambience-orb-1/);
  assert.match(css, /\.orb-lens-core/);
  assert.match(css, /\.orb-lens-wave/);
  assert.match(css, /\.ambience-mood-wrap/);
  assert.match(css, /\.options-checkbox/);
  assert.match(css, /\.options-divider/);
  assert.match(css, /\.character-card-art/);
  assert.match(css, /animation-play-state:\s*paused/);
  assert.doesNotMatch(mainTs, /background-engine|sandbox|prototypes/i);
  assert.match(baseCss, /dialog\.about/);
  assert.match(baseCss, /dialog::backdrop/);
  await assert.rejects(access('assets/fonts/caveat-regular.woff2'));
  await assert.rejects(access('assets/public/licenses/caveat-ofl.txt'));
  await assert.rejects(access('src/frontend/background-engine.ts'));
  await assert.rejects(access('src/frontend/modal.ts'));
  await assert.rejects(access('src/frontend/prototypes'));
  await assert.rejects(access('scripts/wrangler-local-env.mjs'));
});

test('mood glow stays subtle neutral at baseline per character and tints cleanly per dominant previous-turn mood channel', () => {
  const base = initialMood(now);
  const mikiruBaseline = moodGlowFromState(base, 'mikiru');
  const marinBaseline = moodGlowFromState(base, 'marin');
  assert.equal(mikiruBaseline.tone, 'baseline');
  assert.equal(marinBaseline.tone, 'baseline');
  assert.ok(mikiruBaseline.intensity <= 0.45);
  assert.notEqual(marinBaseline.stopA, mikiruBaseline.stopA);

  const positiveGlow = moodGlowFromState({ ...base, positive: 55 }, 'mikiru');
  assert.equal(positiveGlow.tone, 'positive');
  assert.ok(positiveGlow.intensity > mikiruBaseline.intensity && positiveGlow.intensity <= 0.85);
  assert.notEqual(positiveGlow.stopA, mikiruBaseline.stopA);

  const irritationGlow = moodGlowFromState({ ...base, irritation: 48 });
  assert.equal(irritationGlow.tone, 'irritation');

  const sadnessGlow = moodGlowFromState({ ...base, sadness: 35 });
  assert.equal(sadnessGlow.tone, 'sadness');

  const embarrassmentGlow = moodGlowFromState({ ...base, embarrassment: 40 });
  assert.equal(embarrassmentGlow.tone, 'embarrassment');
});

test('sleep jitter, just-woke context, Marin night-owl window (~01:30-09:30), and 20-minute app-managed awake window behave deterministically', () => {
  const date = new Date(2026, 9, 5);
  const mikiruInterval = sleepInterval('seed', date, 'mikiru');
  assert.deepEqual(sleepInterval('seed', date, 'mikiru'), mikiruInterval);
  assert.equal(sleepState('seed', mikiruInterval.start, null, 'mikiru').asleep, true);
  assert.deepEqual(sleepState('seed', mikiruInterval.wake, null, 'mikiru'), { asleep: false, justWoke: true, forcedAwake: false });

  // At 00:30 AM local time: Mikiru (~23:00-08:30) is asleep, while night-owl Marin (~01:30-09:30) is still awake.
  const lateNight = new Date(2026, 9, 6, 0, 30, 0);
  assert.equal(sleepState('seed', lateNight, null, 'mikiru').asleep, true);
  assert.equal(sleepState('seed', lateNight, null, 'marin').asleep, false);

  // At 02:00 AM local time: both Mikiru and Marin are asleep; 20-min awake window overrides cleanly.
  const deepNight = new Date(2026, 9, 6, 2, 0, 0);
  assert.equal(sleepState('seed', deepNight, null, 'mikiru').asleep, true);
  assert.equal(sleepState('seed', deepNight, null, 'marin').asleep, true);

  // At 09:00 AM local time: Mikiru (~08:30 wake) is awake, while Marin (~09:30 wake) is still asleep.
  const morning = new Date(2026, 9, 6, 9, 0, 0);
  assert.equal(sleepState('seed', morning, null, 'mikiru').asleep, false);
  assert.equal(sleepState('seed', morning, null, 'marin').asleep, true);

  const marinInterval = sleepInterval('seed', new Date(2026, 9, 6), 'marin');
  assert.deepEqual(sleepState('seed', marinInterval.wake, null, 'marin'), { asleep: false, justWoke: true, forcedAwake: false });

  const awakeUntil = new Date(deepNight.getTime() + 20 * 60_000).toISOString();
  assert.deepEqual(sleepState('seed', new Date(deepNight.getTime() + 10 * 60_000), awakeUntil, 'marin'), {
    asleep: false,
    justWoke: false,
    forcedAwake: true,
  });
  assert.deepEqual(sleepState('seed', new Date(deepNight.getTime() + 20 * 60_000), awakeUntil, 'marin'), {
    asleep: true,
    justWoke: false,
    forcedAwake: false,
  });

  assert.match(sleepStatusMessage(1, 'mikiru'), /^Mikiru is asleep/i);
  assert.match(sleepStatusMessage(4, 'mikiru'), /one more message/i);
  assert.match(sleepStatusMessage(1, 'marin'), /^Marin is asleep/i);
  assert.match(sleepStatusMessage(4, 'marin'), /^Marin is asleep.*one more message/i);
});
