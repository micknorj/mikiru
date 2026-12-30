import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, access } from 'node:fs/promises';
import { sleepInterval, sleepState, sleepStatusMessage } from '../src/frontend/sleep.ts';
import { moodGlowFromState } from '../src/shared/mood-tint.ts';
import { initialMood } from '../src/shared/state.ts';
import { now } from './fixtures.ts';

test('intimate-evening baseline promoted, Caveat removed, monospace strictly on Mikiru, zero canvas/sandbox, and zero composer glow', async () => {
  const html = await readFile('index.html', 'utf8');
  const css = await readFile('src/frontend/style.css', 'utf8');
  const baseCss = await readFile('src/frontend/styles/base.css', 'utf8');
  const mainTs = await readFile('src/frontend/main.ts', 'utf8');

  assert.doesNotMatch(html, /Caveat|caveat|preload|data-appearance-init|mikiru\.appearance/i);
  assert.match(html, /theme-color" content="#100e13"/);
  assert.doesNotMatch(css, /Caveat|Georgia|Times New Roman|appearance-select|blur\(20px\)|\.input-wrap::before|ambience-canvas/i);
  assert.doesNotMatch(css, /@layer[^;]*sandbox/i);
  assert.match(css, /--color-ground:\s*#100e13/);
  assert.match(css, /\.brand\s*\{\s*font-family:\s*var\(--font-mono\)/);
  assert.match(css, /\.ambience-mesh-a/);
  assert.match(css, /\.ambience-mood-wrap/);
  assert.match(css, /animation-play-state:\s*paused/);
  assert.doesNotMatch(mainTs, /prototypes|background-engine/i);
  assert.match(baseCss, /dialog\.about/);
  assert.match(baseCss, /dialog::backdrop/);
  await assert.rejects(access('assets/fonts/caveat-regular.woff2'));
  await assert.rejects(access('assets/public/licenses/caveat-ofl.txt'));
  await assert.rejects(access('src/frontend/background-engine.ts'));
  await assert.rejects(access('src/frontend/prototypes'));
  await assert.rejects(access('src/frontend/modal.ts'));
  await assert.rejects(access('scripts/wrangler-local-env.mjs'));
});

test('mood glow stays subtle neutral at baseline and tints cleanly per dominant previous-turn mood channel', () => {
  const base = initialMood(now);
  const baselineGlow = moodGlowFromState(base);
  assert.equal(baselineGlow.tone, 'baseline');
  assert.ok(baselineGlow.intensity <= 0.45);

  const positiveGlow = moodGlowFromState({ ...base, positive: 55 });
  assert.equal(positiveGlow.tone, 'positive');
  assert.ok(positiveGlow.intensity > baselineGlow.intensity && positiveGlow.intensity <= 0.85);
  assert.notEqual(positiveGlow.stopA, baselineGlow.stopA);

  const irritationGlow = moodGlowFromState({ ...base, irritation: 48 });
  assert.equal(irritationGlow.tone, 'irritation');

  const sadnessGlow = moodGlowFromState({ ...base, sadness: 35 });
  assert.equal(sadnessGlow.tone, 'sadness');

  const embarrassmentGlow = moodGlowFromState({ ...base, embarrassment: 40 });
  assert.equal(embarrassmentGlow.tone, 'embarrassment');
});

test('sleep jitter, just-woke context, and 20-minute app-managed awake window behave deterministically', () => {
  const date = new Date(2026, 9, 5);
  const interval = sleepInterval('seed', date);
  assert.deepEqual(sleepInterval('seed', date), interval);
  assert.equal(sleepState('seed', interval.start).asleep, true);
  assert.deepEqual(sleepState('seed', interval.wake), { asleep: false, justWoke: true, forcedAwake: false });

  const night = new Date(2026, 9, 6, 2, 0, 0);
  assert.equal(sleepState('seed', night, null).asleep, true);
  const awakeUntil = new Date(night.getTime() + 20 * 60_000).toISOString();
  assert.deepEqual(sleepState('seed', new Date(night.getTime() + 10 * 60_000), awakeUntil), {
    asleep: false,
    justWoke: false,
    forcedAwake: true,
  });
  assert.deepEqual(sleepState('seed', new Date(night.getTime() + 20 * 60_000), awakeUntil), {
    asleep: true,
    justWoke: false,
    forcedAwake: false,
  });

  assert.match(sleepStatusMessage(1), /asleep/i);
  assert.match(sleepStatusMessage(4), /one more message/i);
});
