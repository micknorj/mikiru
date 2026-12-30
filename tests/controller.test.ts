import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { Controller } from '../src/frontend/controller.ts';
import { Storage } from '../src/frontend/storage.ts';
import { ApiFailure, type Api } from '../src/frontend/api.ts';
import { response, newFact, now } from './fixtures.ts';

Object.assign(globalThis, { IDBKeyRange });

function setup(
  api: Pick<Api, 'chat' | 'compact'>,
  options: { clock?: () => Date; onDraftRestored?: (draft: string) => void; onChanged?: () => void } = {},
) {
  const storage = new Storage(new IDBFactory());
  const tabs = {
    exclusive: async <T>(_s: AbortSignal, fn: () => Promise<T>) => fn(),
    resetExclusive: async <T>(fn: () => Promise<T>) => fn(),
    broadcast: () => {},
  };
  const controller = new Controller({
    api,
    storage,
    tabs,
    changed: options.onChanged ?? (() => {}),
    ...(options.onDraftRestored ? { onDraftRestored: options.onDraftRestored } : {}),
    now: options.clock ?? (() => new Date(2026, 9, 5, 12)),
    online: () => true,
  });
  return { storage, controller };
}

const compact: Api['compact'] = async r => ({
  requestId: crypto.randomUUID(),
  instanceId: r.instanceId,
  baseRevision: r.baseRevision,
  throughSeq: r.turns.at(-1)!.seq,
  memoryOps: [newFact()],
});

test('reset notice invalidates a delayed initialization instead of restoring the erased instance', async () => {
  const { storage, controller } = setup({ compact, chat: async r => response(r) });
  await controller.initialize();
  const old = controller.state!;
  let resolve!: (state: typeof old) => void;
  storage.initialize = () => new Promise(done => { resolve = done; });
  const initializing = controller.initialize();
  await controller.notice({ type: 'reset' });
  resolve(old);
  await initializing;
  assert.equal(controller.state, null);
  assert.equal(controller.pending, null);
  storage.close();
});

async function seedContext(storage: Storage) {
  let base = await storage.read();
  for (let i = 0; i < 6; i++) {
    const r = { instanceId: base.meta.instanceId, baseRevision: base.meta.revision };
    base = await storage.commitTurn(base, response(r), { id: crypto.randomUUID(), text: 'x'.repeat(1500), createdAt: now }, base.mood, now);
  }
  return base;
}

test('distinct loading states transition waiting_for_lock -> compacting -> sending cleanly', async () => {
  const statuses: string[] = [];
  let controller!: Controller;
  const result = setup(
    {
      compact: async r => compact(r, new AbortController().signal),
      chat: async r => response(r),
    },
    {
      onChanged: () => {
        const s = controller?.pending?.status;
        if (s && statuses.at(-1) !== s) statuses.push(s);
      },
    },
  );
  controller = result.controller;
  await controller.initialize();
  controller.state = await seedContext(result.storage);
  await controller.send('Trigger compaction and chat');
  assert.deepEqual(statuses, ['waiting_for_lock', 'compacting', 'sending']);
  assert.equal(controller.pending, null);
  result.storage.close();
});

test('Stop aborts an in-flight request, restores the unsent draft, and leaves IndexedDB untouched', async () => {
  let entered!: () => void;
  const started = new Promise<void>(r => { entered = r; });
  let aborted = false;
  const restored: string[] = [];
  const { storage, controller } = setup(
    {
      compact,
      chat: async (_r, signal) => {
        entered();
        return await new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => { aborted = true; reject(signal.reason); }, { once: true });
        });
      },
    },
    { onDraftRestored: d => restored.push(d) },
  );
  await controller.initialize();
  const original = await storage.read();
  const sending = controller.send('Please keep this draft if I stop');
  await started;
  const draft = controller.stop();
  await sending;
  assert.equal(aborted, true);
  assert.equal(draft, 'Please keep this draft if I stop');
  assert.deepEqual(restored, ['Please keep this draft if I stop']);
  assert.equal(controller.pending, null);
  assert.deepEqual(await storage.read(), original);
  storage.close();
});

test('app-managed 5-attempt sleep wake-up keeps attempts 1-4 offline, wakes on attempt 5 for 20 min, auto-resumes sleep after idle, and Reset clears wake state', async () => {
  let currentTime = new Date(2026, 9, 6, 2, 0, 0); // 02:00 AM (asleep)
  const sentContexts: Array<{ text: string; wokenFromSleep: boolean }> = [];
  const restored: string[] = [];
  const { storage, controller } = setup(
    {
      compact,
      chat: async r => {
        sentContexts.push({ text: r.userMessage.text, wokenFromSleep: r.timeContext.wokenFromSleep });
        return response(r);
      },
    },
    { clock: () => currentTime, onDraftRestored: d => restored.push(d) },
  );
  await controller.initialize();

  // Attempts 1-4 stay strictly local with zero network calls and preserve draft.
  for (let i = 1; i <= 4; i++) {
    const outcome = await controller.send(`Poke ${i}`);
    assert.equal(outcome, 'asleep');
    assert.equal(sentContexts.length, 0);
    assert.equal(controller.sleepPokeCount, i);
    assert.equal(controller.sleepNotice?.attempt, i);
    assert.equal(restored.at(-1), `Poke ${i}`);
  }
  assert.equal((await storage.read()).turns.length, 0);

  // Attempt 5 wakes Mikiru up and sends with wokenFromSleep: true.
  const wokeOutcome = await controller.send('Wake up, urgent!');
  assert.equal(wokeOutcome, 'sent');
  assert.equal(controller.sleepPokeCount, 0);
  assert.equal(controller.sleepNotice, null);
  assert.deepEqual(sentContexts, [{ text: 'Wake up, urgent!', wokenFromSleep: true }]);
  const afterWake = await storage.read();
  assert.ok(afterWake.meta.awakeUntil);
  assert.equal(Date.parse(afterWake.meta.awakeUntil!), currentTime.getTime() + 20 * 60_000);

  // 10 minutes later: still awake, wokenFromSleep is false, and 20-min timer refreshes.
  currentTime = new Date(currentTime.getTime() + 10 * 60_000);
  assert.equal(await controller.send('Thanks for waking up.'), 'sent');
  assert.deepEqual(sentContexts.at(-1), { text: 'Thanks for waking up.', wokenFromSleep: false });
  const afterSecond = await storage.read();
  assert.equal(Date.parse(afterSecond.meta.awakeUntil!), currentTime.getTime() + 20 * 60_000);

  // 21 minutes of inactivity later: automatically returns to sleep without calling API.
  currentTime = new Date(currentTime.getTime() + 21 * 60_000);
  assert.equal(await controller.send('Still up?'), 'asleep');
  assert.equal(sentContexts.length, 2);
  assert.equal(controller.sleepPokeCount, 1);

  // Reset clears awakeUntil and sleepPokeCount.
  await controller.reset();
  assert.equal(controller.sleepPokeCount, 0);
  assert.equal(controller.sleepNotice, null);
  assert.equal((await storage.read()).meta.awakeUntil, null);
  storage.close();
});

test('retry crossing bedtime records sleep attempt and keeps draft without hitting provider', async () => {
  let hour = 12;
  let calls = 0;
  const restored: string[] = [];
  const { storage, controller } = setup(
    { compact, chat: async () => { calls++; throw new Error('fail'); } },
    { clock: () => new Date(2026, 9, 5, hour), onDraftRestored: d => restored.push(d) },
  );
  await controller.initialize();
  await controller.send('A failed awake message');
  hour = 2;
  await controller.retry();
  const outcome = await controller.send('Keep this asleep draft');
  assert.equal(outcome, 'asleep');
  assert.equal(calls, 1);
  assert.equal(controller.pending, null);
  assert.equal(controller.sleepNotice?.text, 'Keep this asleep draft');
  assert.deepEqual(restored, ['A failed awake message', 'Keep this asleep draft']);
  assert.equal((await storage.read()).turns.length, 0);
  controller.abort();
  storage.close();
});

test('failed inference is RAM-only, shows cooldown & distinct Turnstile errors clearly, and retry uses committed revision', async () => {
  const seen: number[] = [];
  let failKind: 'rate' | 'turnstile-blocked' | 'turnstile-failed' | 'ok' = 'rate';
  const { storage, controller } = setup({
    compact,
    chat: async r => {
      seen.push(r.baseRevision);
      if (failKind === 'rate') throw new ApiFailure('RATE_LIMITED', 12);
      if (failKind === 'turnstile-blocked') throw new ApiFailure('TURNSTILE_BLOCKED');
      if (failKind === 'turnstile-failed') throw new ApiFailure('TURNSTILE_FAILED');
      return response(r);
    },
  });
  await controller.initialize();
  const original = await storage.read();
  await controller.send('Hello');
  assert.equal(controller.pending?.status, 'failed');
  assert.match(controller.error, /12s/);
  assert.deepEqual(await storage.read(), original);

  failKind = 'turnstile-blocked';
  await controller.retry();
  assert.match(controller.error, /content blocker.*Cloudflare Turnstile/i);

  failKind = 'turnstile-failed';
  await controller.retry();
  assert.equal(controller.error, 'Verification failed. Refresh the page or try again.');

  failKind = 'ok';
  await controller.retry();
  assert.deepEqual(seen, [0, 0, 0, 0]);
  assert.equal((await storage.read()).turns.length, 1);
  storage.close();
});

test('reset immediately invalidates pending work even if provider ignores abort', async () => {
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>(r => { release = r; });
  const started = new Promise<void>(r => { entered = r; });
  const { storage, controller } = setup({ compact, chat: async r => { entered(); await gate; return response(r); } });
  await controller.initialize();
  const oldId = controller.state!.meta.instanceId;
  const pending = controller.send('Wait');
  await started;
  await controller.reset();
  release();
  await pending;
  assert.notEqual(controller.state!.meta.instanceId, oldId);
  assert.equal((await storage.read()).turns.length, 0);
  assert.equal(controller.pending, null);
  storage.close();
});

test('compaction quota rejection stops before dialogue and staged compaction reuses cleanly on retry', async () => {
  let compactCalls = 0;
  let chatCalls = 0;
  const { storage, controller } = setup({
    compact: async r => {
      compactCalls++;
      if (compactCalls === 1) throw new ApiFailure('RATE_LIMITED', 30);
      return compact(r, new AbortController().signal);
    },
    chat: async r => {
      chatCalls++;
      if (chatCalls === 1) throw new ApiFailure('RATE_LIMITED', 15);
      return response(r);
    },
  });
  await controller.initialize();
  const original = await seedContext(storage);
  controller.state = original;

  await controller.send('Hello');
  assert.equal(compactCalls, 1);
  assert.equal(chatCalls, 0);
  assert.match(controller.error, /30s/);
  assert.deepEqual(await storage.read(), original);

  await controller.retry();
  assert.equal(compactCalls, 2);
  assert.equal(chatCalls, 1);
  assert.ok(controller.pending?.stagedCompaction);

  await controller.retry();
  assert.equal(compactCalls, 2, 'reuses staged compaction without spending another compaction call');
  assert.equal(chatCalls, 2);
  assert.equal((await storage.read()).meta.revision, original.meta.revision + 1);
  storage.close();
});

test('stale controller response preserves another tab commit and retry selects its new revision', async () => {
  let storage!: Storage;
  const seen: number[] = [];
  const setupResult = setup({
    compact,
    chat: async r => {
      seen.push(r.baseRevision);
      if (seen.length === 1) {
        const latest = await storage.read();
        await storage.commitTurn(latest, response(r), { id: crypto.randomUUID(), text: 'Another tab won the race', createdAt: now }, latest.mood, now);
      }
      return response(r);
    },
  });
  storage = setupResult.storage;
  const controller = setupResult.controller;
  await controller.initialize();
  await controller.send('Stale attempt');
  assert.equal(controller.pending?.status, 'failed');
  assert.match(controller.error, /another tab/);
  assert.equal((await storage.read()).turns.length, 1);
  await controller.retry();
  assert.deepEqual(seen, [0, 1]);
  assert.equal((await storage.read()).turns.length, 2);
  storage.close();
});

test('switching characters isolates transcripts, drafts, sleep pokes, resets, and aborts in-flight requests cleanly', async () => {
  let releaseSlow!: () => void;
  let enteredSlow!: () => void;
  const slowGate = new Promise<void>(r => { releaseSlow = r; });
  const slowStarted = new Promise<void>(r => { enteredSlow = r; });
  let slowMode = false;
  const sentCharacters: Array<string | undefined> = [];

  const { storage, controller } = setup({
    compact,
    chat: async (r, signal) => {
      sentCharacters.push(r.characterId);
      if (slowMode) {
        enteredSlow();
        await slowGate;
        signal.throwIfAborted();
      }
      return { ...response(r), reply: `Reply from ${r.characterId}` };
    },
  });

  await controller.initialize('mikiru');
  await controller.send('Hello Mikiru');
  assert.equal(controller.state?.turns.length, 1);
  assert.equal(controller.state?.turns[0]?.assistant.text, 'Reply from mikiru');

  // Switch to Marin while saving a Mikiru draft.
  await controller.switchCharacter('marin', 'Mikiru unfinished draft');
  assert.equal(controller.characterId, 'marin');
  assert.equal(controller.state?.turns.length, 0);
  assert.equal(controller.getDraft('mikiru'), 'Mikiru unfinished draft');

  await controller.send('Hey Marin!');
  assert.equal(controller.state?.turns.length, 1);
  assert.equal(controller.state?.turns[0]?.assistant.text, 'Reply from marin');
  assert.deepEqual(sentCharacters, ['mikiru', 'marin']);

  // Resetting Marin clears ONLY Marin and leaves Mikiru untouched.
  await controller.reset();
  assert.equal(controller.state?.turns.length, 0);
  await controller.switchCharacter('mikiru');
  assert.equal(controller.state?.turns.length, 1);
  assert.equal(controller.getDraft('mikiru'), 'Mikiru unfinished draft');

  // Mid-flight switch aborts Mikiru's request and never contaminates Marin's transcript.
  slowMode = true;
  const inFlight = controller.send('Slow message for Mikiru');
  await slowStarted;
  await controller.switchCharacter('marin');
  releaseSlow();
  await inFlight;
  assert.equal(controller.characterId, 'marin');
  assert.equal(controller.state?.turns.length, 0, 'aborted Mikiru reply never lands in Marin transcript');
  assert.equal(controller.getDraft('mikiru'), 'Slow message for Mikiru');
  storage.close();
});
