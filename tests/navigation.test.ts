import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { Navigation, landingAction, initialViewForState, type View } from '../src/frontend/navigation.ts';
import { Controller } from '../src/frontend/controller.ts';
import { Storage } from '../src/frontend/storage.ts';
import type { Api } from '../src/frontend/api.ts';
import { response } from './fixtures.ts';

Object.assign(globalThis, { IDBKeyRange });

function setup(chat: Api['chat'], clock = () => new Date(2026, 9, 6, 12)) {
  const factory = new IDBFactory();
  const storage = new Storage(factory);
  const tabs = { exclusive: async <T>(_signal: AbortSignal, work: () => Promise<T>) => work(), resetExclusive: async <T>(work: () => Promise<T>) => work(), broadcast: () => {} };
  const controller = new Controller({ storage, tabs, api: { chat, compact: async () => { throw new Error('Unexpected compaction'); } }, changed: () => {}, now: clock, online: () => true });
  return { factory, storage, controller };
}

test('fresh visits open Landing; returning users with saved history resume straight into Chat', async () => {
  let calls = 0;
  const { factory, storage, controller } = setup(async request => { calls++; return response(request); });
  assert.equal(landingAction(null), 'Start chatting');
  assert.equal(initialViewForState(null), 'landing');
  await controller.initialize();
  assert.equal(landingAction(controller.state), 'Start chatting');
  assert.equal(initialViewForState(controller.state), 'landing');
  assert.equal(calls, 0);

  await controller.send('A committed technical test turn.');
  assert.equal(landingAction(controller.state), 'Continue chatting');
  assert.equal(initialViewForState(controller.state), 'chat');

  const committed = await storage.read();
  storage.close();
  const reloaded = new Storage(factory);
  const reloadedState = await reloaded.initialize();
  assert.equal(landingAction(reloadedState), 'Continue chatting');
  assert.equal(initialViewForState(reloadedState), 'chat');
  assert.deepEqual(await reloaded.read(), committed);
  assert.equal(calls, 1);
  reloaded.close();

  await controller.reset();
  assert.notEqual(controller.state?.meta.instanceId, committed.meta.instanceId);
  assert.equal(landingAction(controller.state), 'Start chatting');
  assert.equal(initialViewForState(controller.state), 'landing');
  storage.close();
});

test('pending, failed, and sleep attempts never count as saved history', async () => {
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const { storage, controller } = setup(async () => { entered(); await gate; throw new Error('Technical test failure'); });
  await controller.initialize();
  const pending = controller.send('Uncommitted attempt');
  await started;
  assert.ok(controller.pending);
  assert.equal(landingAction(controller.state), 'Start chatting');
  assert.equal(initialViewForState(controller.state), 'landing');
  release();
  await pending;
  assert.equal(controller.pending?.status, 'failed');
  assert.equal(landingAction(controller.state), 'Start chatting');
  storage.close();
});

test('navigation reveals chat only when transition completes and ignores superseded transitions', async () => {
  const finishes: ((completed: boolean) => void)[] = [];
  const revealed: View[] = [];
  const prepared: View[] = [];
  const navigation = new Navigation(
    {
      transition: (_from, _to, prepare) => {
        prepare();
        return new Promise<boolean>(resolve => finishes.push(resolve));
      },
    },
    { prepare: view => prepared.push(view), reveal: view => revealed.push(view) },
  );

  const enter = navigation.show('chat');
  const home = navigation.show('landing');
  finishes[0]!(true);
  await enter;
  assert.deepEqual(revealed, []);
  finishes[1]!(true);
  await home;
  assert.deepEqual(prepared, ['chat', 'landing']);
  assert.deepEqual(revealed, ['landing']);
});

test('navigation forwards instant option and handles cancelled mid-flight reversal cleanly', async () => {
  const seenInstant: (boolean | undefined)[] = [];
  const revealed: View[] = [];
  let cancelFirst!: (ok: boolean) => void;
  let finishSecond!: (ok: boolean) => void;
  let call = 0;

  const navigation = new Navigation(
    {
      transition: (_from, _to, prepare, opts) => {
        seenInstant.push(opts?.instant);
        call++;
        if (opts?.instant) {
          prepare();
          return Promise.resolve(true);
        }
        if (call === 2) {
          return new Promise<boolean>(resolve => { cancelFirst = resolve; });
        }
        return new Promise<boolean>(resolve => {
          finishSecond = ok => {
            if (ok) prepare();
            resolve(ok);
          };
        });
      },
    },
    { prepare: () => {}, reveal: view => revealed.push(view) },
  );

  // Instant boot snaps immediately.
  await navigation.show('landing', { instant: true });
  assert.deepEqual(revealed, ['landing']);

  // Start Landing -> Chat, then immediately reverse mid-flight back to Landing.
  const toChat = navigation.show('chat');
  const backToLanding = navigation.show('landing');
  cancelFirst(false);
  await toChat;
  assert.equal(navigation.view, 'landing');
  assert.deepEqual(revealed, ['landing']);

  finishSecond(true);
  await backToLanding;
  assert.deepEqual(revealed, ['landing', 'landing']);
  assert.deepEqual(seenInstant, [true, undefined, undefined]);
});
