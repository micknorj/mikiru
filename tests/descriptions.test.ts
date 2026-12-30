import { test } from 'node:test';
import assert from 'node:assert/strict';
import { turnMessages } from '../src/backend/prompts.ts';
import { fixtureProvider } from '../src/backend/fixture.ts';
import { chatRequestSchema } from '../src/shared/contracts.ts';
import { Settings } from '../src/frontend/settings.ts';
import { Controller } from '../src/frontend/controller.ts';
import { Storage } from '../src/frontend/storage.ts';
import { indexedDB, IDBKeyRange, IDBFactory } from 'fake-indexeddb';
import { request, response, snapshot } from './fixtures.ts';

test('Scene Detail default Off is strict dialogue; On weaves plain-text scene cues for both characters; Markdown ban stays identical', async () => {
  const r = request();
  const { descriptions: _, ...olderRequest } = r;
  assert.equal(chatRequestSchema.parse(olderRequest).descriptions, false);
  const off = turnMessages(r, 'SYNTHETIC_CHARACTER');
  const on = turnMessages({ ...r, descriptions: true, sceneDetail: true }, 'SYNTHETIC_CHARACTER');
  const marinOn = turnMessages({ ...request(snapshot('marin')), descriptions: true, sceneDetail: true }, 'SYNTHETIC_MARIN');

  assert.match(off[0]!.content, /Scene Detail Off: pure conversational dialogue only/);
  assert.match(off[0]!.content, /No narrated actions, asterisk stage directions/);
  assert.match(on[0]!.content, /Scene Detail On: weave brief, vivid plain-text physical, facial, or environmental scene cues naturally into Mikiru's reply/);
  assert.match(marinOn[0]!.content, /Scene Detail On: weave brief, vivid plain-text physical, facial, or environmental scene cues naturally into Marin's reply/);
  assert.match(off[0]!.content, /never use Markdown formatting/i);
  assert.match(on[0]!.content, /never use Markdown formatting/i);
  assert.deepEqual(off.slice(1), on.slice(1));
  const style = /Scene Detail (?:On|Off):[^\n]+/;
  assert.equal(off[0]!.content.replace(style, ''), on[0]!.content.replace(style, ''), 'only presentation changes; memory/progression/mood instructions remain identical');
  assert.equal(chatRequestSchema.safeParse({ ...r, descriptions: 'on' }).success, false);
  assert.equal(chatRequestSchema.safeParse({ ...r, sceneDetail: 'on' }).success, false);

  // Local fixture replies visibly reflect Scene Detail On vs Off.
  const fxOff = JSON.parse((await fixtureProvider.complete({ kind: 'turn', messages: [], schema: {}, signal: new AbortController().signal, descriptions: false })).text);
  const fxOn = JSON.parse((await fixtureProvider.complete({ kind: 'turn', messages: [], schema: {}, signal: new AbortController().signal, descriptions: true })).text);
  assert.equal(fxOff.reply, '[Local fixture] The technical chat flow is working.');
  assert.match(fxOn.reply, /Scene Detail On/);
  assert.notEqual(fxOn.reply, fxOff.reply);
});

test('Scene Detail persists separately and safely defaults Off for unavailable or malformed storage', () => {
  const data = new Map<string, string>();
  const store = { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => { data.set(key, value); } };
  const settings = new Settings(store);
  assert.equal(settings.descriptions, false);
  assert.equal(settings.setDescriptions(true), true);
  assert.equal(new Settings(store).descriptions, true);
  settings.setDescriptions(false);
  assert.equal(new Settings(store).descriptions, false);
  store.getItem = () => '{bad';
  assert.equal(settings.descriptions, false);
  const blocked = new Settings({ getItem: () => { throw new Error(); }, setItem: () => { throw new Error(); } });
  assert.equal(blocked.descriptions, false);
  assert.equal(blocked.setDescriptions(true), false);
});

test('new turns send sceneDetail + descriptions cleanly; retry preserves its style and committed history', async () => {
  Object.assign(globalThis, { indexedDB, IDBKeyRange });
  const storage = new Storage(new IDBFactory());
  let descriptions = false;
  let failing = false;
  const sent: Array<{ descriptions: boolean; sceneDetail: boolean | undefined }> = [];
  const controller = new Controller({
    storage,
    api: {
      chat: async r => {
        sent.push({ descriptions: r.descriptions, sceneDetail: r.sceneDetail });
        if (failing) throw new Error('fixture failure');
        return response(r);
      },
      compact: async () => { throw new Error(); },
    },
    tabs: { exclusive: async (_signal, action) => action(), resetExclusive: async action => action(), broadcast: () => {} },
    changed: () => {},
    online: () => true,
    now: () => new Date(2026, 9, 5, 12),
    descriptions: () => descriptions,
  });
  await controller.initialize();
  await controller.send('first technical turn');
  const committed = JSON.stringify(controller.state);
  descriptions = true;
  failing = true;
  await controller.send('second technical turn');
  assert.equal(JSON.stringify(controller.state), committed);
  descriptions = false;
  failing = false;
  await controller.retry();
  await controller.send('third technical turn');
  assert.deepEqual(sent, [
    { descriptions: false, sceneDetail: false },
    { descriptions: true, sceneDetail: true },
    { descriptions: true, sceneDetail: true },
    { descriptions: false, sceneDetail: false },
  ]);
  assert.equal(controller.state!.turns[0]!.assistant.text, 'Hi.');
  await controller.reset();
  storage.close();
});
