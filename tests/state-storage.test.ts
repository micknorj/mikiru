import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IDBFactory, IDBObjectStore, IDBKeyRange } from 'fake-indexeddb';
import { Storage, DB_NAME } from '../src/frontend/storage.ts';
import { applyMemory, applyRelationship, clampRelationship, decayMood, initialMood } from '../src/shared/state.ts';
import { moodSchema, stateProposalSchema } from '../src/shared/contracts.ts';
import {
  recentContext, needsCompaction, compactionRange, conversationText, estimateTokens,
  inferenceMemory, restoreMemoryReferences, workingMemory, planCompaction, planTurnContext,
  selectWorkingMemory, validateUserDraft, INPUT_DATA_BUDGET,
} from '../src/shared/context.ts';
import { LIMITS } from '../src/shared/config.ts';
import { newFact, now, request, response, snapshot } from './fixtures.ts';

Object.assign(globalThis, { IDBKeyRange });

test('close invalidates an in-flight database open without leaking a connection or blocking recovery', async () => {
  const factory = new IDBFactory();
  const storage = new Storage(factory);
  const opening = storage.initialize(now);
  storage.close();
  await assert.rejects(opening, /DATABASE_CLOSED/);
  const deletion = factory.deleteDatabase(DB_NAME);
  await new Promise<void>((resolve, reject) => {
    deletion.onsuccess = () => resolve();
    deletion.onerror = () => reject(deletion.error);
    deletion.onblocked = () => reject(new Error('Leaked opening blocks deletion'));
  });
  const recovered = await storage.initialize(now);
  assert.equal(recovered.meta.schemaVersion, 3);
  assert.equal(recovered.meta.characterId, 'mikiru');
  assert.equal(recovered.meta.revision, 0);
  assert.deepEqual(recovered.turns, []);
  storage.close();
});

test('IndexedDB v1 -> v3 migration preserves 100% of existing Mikiru transcripts, memory, mood, relationship, and sleepSeed', async () => {
  const factory = new IDBFactory();
  const instanceId = crypto.randomUUID();
  const sleepSeed = crypto.randomUUID();
  const turn1 = {
    seq: 1,
    turnId: crypto.randomUUID(),
    user: { text: 'My name is Pat.', createdAt: now },
    assistant: { text: 'Noted.', createdAt: now },
    committedAt: now,
    revisionAfter: 1,
  };
  const turn2 = {
    seq: 2,
    turnId: crypto.randomUUID(),
    user: { text: 'Remember my cat is Mochi.', createdAt: now },
    assistant: { text: 'Fine, Mochi.', createdAt: now },
    committedAt: now,
    revisionAfter: 2,
  };
  const v1Memory = applyMemory({ version: 1, items: [] }, [newFact('User is Pat'), newFact('Cat is Mochi')], now);
  const v1Relationship = { familiarity: 22, trust: 14, closeness: 10, stage: 'acquaintance' as const };
  const v1Mood = { ...initialMood(now), positive: 34 };

  // Seed a realistic v1 IndexedDB database directly.
  await new Promise<void>((resolve, reject) => {
    const open = factory.open(DB_NAME, 1);
    open.onupgradeneeded = () => {
      const db = open.result;
      db.createObjectStore('meta');
      db.createObjectStore('turns', { keyPath: 'seq' });
      db.createObjectStore('memory');
      db.createObjectStore('characterState');
    };
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction(['meta', 'turns', 'memory', 'characterState'], 'readwrite');
      tx.objectStore('meta').put({
        schemaVersion: 1,
        instanceId,
        revision: 2,
        createdAt: now,
        lastSuccessfulConversationAt: now,
        compactedThroughSeq: 1,
        sleepSeed,
      }, 'current');
      tx.objectStore('turns').add(turn1);
      tx.objectStore('turns').add(turn2);
      tx.objectStore('memory').put(v1Memory, 'current');
      tx.objectStore('characterState').put({ relationship: v1Relationship, mood: v1Mood }, 'current');
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onabort = () => reject(tx.error);
    };
    open.onerror = () => reject(open.error);
  });

  const storage = new Storage(factory);
  const migrated = await storage.initialize(now, 'mikiru');
  assert.equal(migrated.meta.schemaVersion, 3);
  assert.equal(migrated.meta.characterId, 'mikiru');
  assert.equal(migrated.meta.instanceId, instanceId);
  assert.equal(migrated.meta.sleepSeed, sleepSeed);
  assert.equal(migrated.meta.revision, 2);
  assert.equal(migrated.meta.compactedThroughSeq, 1);
  assert.equal(migrated.meta.turnCount, 2);
  assert.equal(migrated.meta.latestSeq, 2);
  assert.equal(migrated.meta.awakeUntil, null);
  assert.deepEqual(migrated.turns, [turn1, turn2]);
  assert.deepEqual(migrated.memory, v1Memory);
  assert.deepEqual(migrated.relationship, v1Relationship);
  assert.deepEqual(migrated.mood, v1Mood);
  storage.close();
});

test('IndexedDB v2 -> v3 migration preserves 100% of Mikiru data including awakeUntil and isolates Marin cleanly', async () => {
  const factory = new IDBFactory();
  const instanceId = crypto.randomUUID();
  const sleepSeed = crypto.randomUUID();
  const awakeUntil = '2026-10-05T05:20:00.000Z';
  const turn1 = {
    seq: 1,
    turnId: crypto.randomUUID(),
    user: { text: 'Still here from v2.', createdAt: now },
    assistant: { text: 'Good.', createdAt: now },
    committedAt: now,
    revisionAfter: 1,
  };
  const v2Memory = applyMemory({ version: 1, items: [] }, [newFact('Legacy v2 fact')], now);
  const v2Relationship = { familiarity: 40, trust: 35, closeness: 25, stage: 'friend' as const };
  const v2Mood = { ...initialMood(now), positive: 42 };

  await new Promise<void>((resolve, reject) => {
    const open = factory.open(DB_NAME, 2);
    open.onupgradeneeded = () => {
      const db = open.result;
      db.createObjectStore('meta');
      const turns = db.createObjectStore('turns', { keyPath: 'seq' });
      turns.createIndex('by_turnId', 'turnId', { unique: true });
      db.createObjectStore('memory');
      db.createObjectStore('characterState');
    };
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction(['meta', 'turns', 'memory', 'characterState'], 'readwrite');
      tx.objectStore('meta').put({
        schemaVersion: 2,
        instanceId,
        revision: 1,
        createdAt: now,
        lastSuccessfulConversationAt: now,
        compactedThroughSeq: 0,
        sleepSeed,
        turnCount: 1,
        latestSeq: 1,
        awakeUntil,
      }, 'current');
      tx.objectStore('turns').add(turn1);
      tx.objectStore('memory').put(v2Memory, 'current');
      tx.objectStore('characterState').put({ relationship: v2Relationship, mood: v2Mood }, 'current');
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onabort = () => reject(tx.error);
    };
    open.onerror = () => reject(open.error);
  });

  const storage = new Storage(factory);
  const mikiru = await storage.initialize(now, 'mikiru');
  assert.equal(mikiru.meta.schemaVersion, 3);
  assert.equal(mikiru.meta.characterId, 'mikiru');
  assert.equal(mikiru.meta.instanceId, instanceId);
  assert.equal(mikiru.meta.sleepSeed, sleepSeed);
  assert.equal(mikiru.meta.awakeUntil, awakeUntil);
  assert.deepEqual(mikiru.turns, [turn1]);
  assert.deepEqual(mikiru.memory, v2Memory);
  assert.deepEqual(mikiru.relationship, v2Relationship);
  assert.deepEqual(mikiru.mood, v2Mood);

  // Initialize and commit a Marin turn in the same DB, then reset Marin without touching Mikiru.
  let marin = await storage.initialize(now, 'marin');
  assert.equal(marin.meta.characterId, 'marin');
  assert.equal(marin.turns.length, 0);
  const marinReq = request(marin, 'Hey Marin!');
  const marinResp = response(marinReq);
  marinResp.reply = 'Hiii!';
  marinResp.acceptedStatePatch.memoryOps = [newFact('Likes cosplay')];
  marin = await storage.commitTurn(marin, marinResp, { id: marinReq.userMessage.id, text: 'Hey Marin!', createdAt: now }, marin.mood, now);
  assert.equal(marin.turns.length, 1);

  const summariesBefore = await storage.characterSummaries();
  assert.deepEqual(summariesBefore, {
    mikiru: { hasSavedChat: true, turnCount: 1 },
    marin: { hasSavedChat: true, turnCount: 1 },
  });

  await storage.resetCharacter('marin');
  const summariesAfter = await storage.characterSummaries();
  assert.deepEqual(summariesAfter, {
    mikiru: { hasSavedChat: true, turnCount: 1 },
    marin: { hasSavedChat: false, turnCount: 0 },
  });
  assert.deepEqual(await storage.read(LIMITS.DEFAULT_TURN_WINDOW, 'mikiru'), mikiru);
  storage.close();
});

test('windowed reads avoid full-history getAll() and readOlderTurns pages backward accurately', async () => {
  const storage = new Storage(new IDBFactory());
  let state = await storage.initialize(now);
  for (let i = 1; i <= 75; i++) {
    const r = request(state, `Turn ${i}`);
    state = await storage.commitTurn(state, response(r), { id: r.userMessage.id, text: `Turn ${i}`, createdAt: now }, state.mood, now);
    // Advance compaction periodically so archived history grows.
    if (i === 50) {
      state = storage.prepareCompaction(state, {
        requestId: crypto.randomUUID(),
        instanceId: state.meta.instanceId,
        baseRevision: state.meta.revision,
        throughSeq: 45,
        memoryOps: [],
      }, 45, now);
    }
  }
  const queriedRanges: Array<IDBKeyRange | undefined> = [];
  const originalGetAll = IDBObjectStore.prototype.getAll;
  IDBObjectStore.prototype.getAll = function (query?: IDBValidKey | IDBKeyRange | null) {
    if (this.name === 'turns') queriedRanges.push(query as IDBKeyRange | undefined);
    return originalGetAll.call(this, query ?? undefined);
  };
  try {
    const recent = await storage.read(20);
    assert.equal(queriedRanges.length, 1);
    assert.ok(queriedRanges[0] instanceof IDBKeyRange, 'turns read uses bounded IDBKeyRange, never unbounded getAll()');
    assert.equal(recent.meta.turnCount, 75);
    assert.equal(recent.turns.length, 30); // seq 46..75 (includes all uncompacted turns)
    assert.equal(recent.turns[0]!.seq, 46);
    assert.equal(recent.turns.at(-1)!.seq, 75);

    const olderPage = await storage.readOlderTurns(recent.meta.instanceId, 46, 20);
    assert.equal(olderPage.length, 20);
    assert.equal(olderPage[0]!.seq, 26);
    assert.equal(olderPage.at(-1)!.seq, 45);
  } finally {
    IDBObjectStore.prototype.getAll = originalGetAll;
    storage.close();
  }
});

test('Storage.reset() rejects cleanly on blocked deleteDatabase instead of hanging forever', async () => {
  const factory = new IDBFactory();
  const storage = new Storage({ factory, deleteTimeoutMs: 40 });
  await storage.initialize(now);
  // Open a competing connection that refuses to close on versionchange.
  const blocker = await new Promise<IDBDatabase>((resolve, reject) => {
    const r = factory.open(DB_NAME, 3);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  try {
    await assert.rejects(storage.reset(), /DATABASE_BLOCKED/);
  } finally {
    blocker.close();
    storage.close();
  }
});

test('fresh database atomically commits transcript/state and tracks turnCount/latestSeq', async () => {
  assert.equal(DB_NAME, 'mikiru');
  const storage = new Storage(new IDBFactory());
  const base = await storage.initialize(now);
  const r = request(base);
  const reply = response(r);
  reply.acceptedStatePatch.memoryOps = [newFact()];
  const next = await storage.commitTurn(base, reply, { id: r.userMessage.id, text: r.userMessage.text, createdAt: now }, base.mood, now);
  assert.equal(next.turns.length, 1);
  assert.equal(next.meta.turnCount, 1);
  assert.equal(next.meta.latestSeq, 1);
  assert.equal(next.memory.items.length, 1);
  assert.equal(next.meta.revision, 1);
  assert.deepEqual(await storage.read(), next);
  storage.close();
});

test('superseded/forgotten memory advances compactedThroughSeq so forgotten facts do not leak back via uncompacted turns', async () => {
  const storage = new Storage(new IDBFactory());
  let state = await storage.initialize(now);
  const r1 = request(state, 'My dog is Rex.');
  const res1 = response(r1);
  res1.acceptedStatePatch.memoryOps = [newFact('Dog is named Rex')];
  state = await storage.commitTurn(state, res1, { id: r1.userMessage.id, text: r1.userMessage.text, createdAt: now }, state.mood, now);
  assert.equal(state.meta.compactedThroughSeq, 0);

  const r2 = request(state, 'Please forget my dog name.');
  const res2 = response(r2);
  res2.acceptedStatePatch.memoryOps = [{ op: 'supersede', id: state.memory.items[0]!.id, replacementText: null }];
  state = await storage.commitTurn(state, res2, { id: r2.userMessage.id, text: r2.userMessage.text, createdAt: now }, state.mood, now);
  assert.equal(state.memory.items.length, 0);
  assert.equal(state.meta.compactedThroughSeq, 2);
  assert.deepEqual(recentContext(state, 'Hello'), []);
  // Raw display transcript remains intact in IndexedDB.
  assert.equal(state.turns.length, 2);
  storage.close();
});

test('aborted read and initialization consume transaction failures and recover without changing committed state', async () => {
  const storage = new Storage(new IDBFactory());
  const before = await storage.initialize(now);
  const originalGet = IDBObjectStore.prototype.get;
  IDBObjectStore.prototype.get = function (key) {
    const result = originalGet.call(this, key);
    if (this.name === 'meta') queueMicrotask(() => this.transaction.abort());
    return result;
  };
  try {
    await assert.rejects(storage.read(), { name: 'AbortError' });
    await assert.rejects(storage.initialize(now), { name: 'AbortError' });
  } finally {
    IDBObjectStore.prototype.get = originalGet;
  }
  assert.deepEqual(await storage.read(), before);
  storage.close();
});

test('invalid state and duplicate memory targets leave all persistent state intact', async () => {
  const storage = new Storage(new IDBFactory());
  const base = await storage.initialize(now);
  const r = request(base);
  const reply = response(r);
  reply.acceptedStatePatch.memoryOps = [{ op: 'supersede', id: 'unknown', replacementText: null }];
  await assert.rejects(storage.commitTurn(base, reply, { id: r.userMessage.id, text: 'Hello', createdAt: now }, base.mood, now));
  assert.deepEqual(await storage.read(), base);
  storage.close();
  const memory = applyMemory({ version: 1, items: [] }, [newFact()], now, () => 'name');
  assert.throws(() => applyMemory(memory, [
    { op: 'supersede', id: 'name', replacementText: null },
    { op: 'supersede', id: 'name', replacementText: 'Changed' },
  ], now), /AMBIGUOUS/);
});

test('revision race rejects a stale tab and reset rejects a late response', async () => {
  const factory = new IDBFactory();
  const a = new Storage(factory);
  const b = new Storage(factory);
  const base = await a.initialize(now);
  await b.initialize(now);
  const r = request(base);
  await a.commitTurn(base, response(r), { id: r.userMessage.id, text: 'Hello', createdAt: now }, base.mood, now);
  await assert.rejects(b.commitTurn(base, response(r), { id: crypto.randomUUID(), text: 'Stale', createdAt: now }, base.mood, now), /STALE/);
  await a.reset();
  const fresh = await a.initialize(now);
  assert.notEqual(fresh.meta.instanceId, base.meta.instanceId);
  assert.deepEqual(fresh.memory.items, []);
  assert.deepEqual(fresh.turns, []);
  assert.equal(fresh.meta.revision, 0);
  await assert.rejects(b.commitTurn(base, response(r), { id: crypto.randomUUID(), text: 'Late', createdAt: now }, base.mood, now), /STALE/);
  a.close();
  b.close();
});

test('compaction is staged and forgotten history never returns to inference', async () => {
  const storage = new Storage(new IDBFactory());
  let base = await storage.initialize(now);
  const r = request(base);
  base = await storage.commitTurn(base, response(r), { id: r.userMessage.id, text: 'Old detail', createdAt: now }, base.mood, now);
  const staged = storage.prepareCompaction(base, {
    requestId: crypto.randomUUID(),
    instanceId: base.meta.instanceId,
    baseRevision: base.meta.revision,
    throughSeq: 1,
    memoryOps: [newFact()],
  }, 1, now);
  assert.deepEqual(await storage.read(), base);
  assert.deepEqual(recentContext(staged, 'Hi'), []);
  const nextR = request(staged);
  await storage.commitTurn(staged, response(nextR), { id: nextR.userMessage.id, text: 'Hi', createdAt: now }, staged.mood, now);
  const committed = await storage.read();
  assert.equal(committed.meta.compactedThroughSeq, 1);
  assert.equal(committed.meta.revision, 2);
  assert.equal(committed.memory.items.length, 1);
  storage.close();
});

test('Deadlock 1 eliminated: multi-byte UTF-8 drafts validate byte ceilings gracefully before sending', () => {
  assert.deepEqual(validateUserDraft('Hello'), { ok: true });
  assert.deepEqual(validateUserDraft('   '), { ok: false, reason: 'empty' });
  assert.deepEqual(validateUserDraft('a'.repeat(LIMITS.USER_CHARS + 1)), { ok: false, reason: 'too_long_chars' });
  // 6,000 CJK chars is <= 8,000 UTF-16 chars but 18,000 UTF-8 bytes (> 16,000 USER_BYTES).
  assert.deepEqual(validateUserDraft('あ'.repeat(6_000)), { ok: false, reason: 'too_long_bytes' });
  assert.deepEqual(validateUserDraft('あ'.repeat(4_000)), { ok: true });
});

test('Deadlock 2 eliminated: oversized oldest uncompacted turn never causes compactionRange() to return 0 turns', () => {
  const state = snapshot();
  state.turns = [
    {
      seq: 1,
      turnId: crypto.randomUUID(),
      user: { text: 'u'.repeat(7900), createdAt: now },
      assistant: { text: 'a'.repeat(7900), createdAt: now },
      committedAt: now,
      revisionAfter: 1,
    },
    {
      seq: 2,
      turnId: crypto.randomUUID(),
      user: { text: 'recent 1', createdAt: now },
      assistant: { text: 'reply 1', createdAt: now },
      committedAt: now,
      revisionAfter: 2,
    },
    {
      seq: 3,
      turnId: crypto.randomUUID(),
      user: { text: 'recent 2', createdAt: now },
      assistant: { text: 'reply 2', createdAt: now },
      committedAt: now,
      revisionAfter: 3,
    },
  ];
  state.meta.turnCount = 3;
  state.meta.latestSeq = 3;
  const plan = planCompaction(state, now);
  assert.equal(plan.turns.length, 1);
  assert.equal(plan.throughSeq, 1);
  assert.ok(estimateTokens({ memory: inferenceMemory(plan.memory), conversation: conversationText(plan.turns) }) < INPUT_DATA_BUDGET);
  // Stored turn in state was never mutated.
  assert.equal(state.turns[0]!.user.text.length, 7900);
});

test('Deadlock 3 eliminated: dense working memory (<= 128 items) with 0 uncompacted turns budgets by importance/recency/confidence without deadlock', () => {
  const state = snapshot();
  const lowOps = Array.from({ length: 50 }, (_, i) => newFact(`Low trivia ${i}: ` + 'x'.repeat(350), 'low'));
  const highOps = Array.from({ length: 15 }, (_, i) => newFact(`High priority ${i}: ` + 'y'.repeat(350), 'high'));
  state.memory = applyMemory(state.memory, [...lowOps.slice(0, 24)], now);
  state.memory = applyMemory(state.memory, [...lowOps.slice(24, 48)], now);
  state.memory = applyMemory(state.memory, [...highOps], now);
  const original = structuredClone(state.memory);
  assert.equal(state.memory.items.length, 63);

  const plan = planTurnContext(state, 'Hello Mikiru', now);
  assert.deepEqual(plan.recentTurns, []);
  assert.ok(plan.memory.items.length > 0 && plan.memory.items.length < 63);
  // All high-importance items are prioritized ahead of low-importance trivia.
  const highSelected = plan.memory.items.filter(i => i.importance === 'high').length;
  assert.equal(highSelected, 15);
  // Stored IndexedDB memory is untouched.
  assert.deepEqual(state.memory, original);
});

test('earlier compaction uses actual dialogue data, bounded older batches, and retains the two latest turns', () => {
  const state = snapshot();
  state.memory = applyMemory(state.memory, [newFact('A meaningful fact that must be retained')], now, () => 'meaningful');
  state.turns = Array.from({ length: 9 }, (_, i) => ({
    seq: i + 1,
    turnId: crypto.randomUUID(),
    user: { text: 'u'.repeat(1000), createdAt: now },
    assistant: { text: 'reply', createdAt: now },
    committedAt: now,
    revisionAfter: i + 1,
  }));
  state.meta.turnCount = 9;
  state.meta.latestSeq = 9;
  assert.equal(needsCompaction(state, 'Hello', now), true);
  const range = compactionRange(state, now);
  assert.ok(range.length >= 1 && range.length <= 7);
  assert.ok(range.at(-1)!.seq <= 7);
  const staged = { ...state, meta: { ...state.meta, compactedThroughSeq: 7 } };
  assert.deepEqual(recentContext(staged, 'Hello', now).map(t => t.seq), [8, 9]);
  assert.deepEqual(Object.keys(conversationText(range)[0]!).sort(), ['mikiru', 'user']);
});

test('routine activity earns no positive relationship and mood decays independently', () => {
  const s = snapshot();
  const delta = clampRelationship({ familiarity: 100, trust: 5, closeness: 10, significance: 'routine' });
  assert.deepEqual(delta, { familiarity: 0, trust: 0, closeness: 0 });
  assert.equal(applyRelationship(s.relationship, delta).stage, 'stranger');
  const decayed = decayMood({ ...s.mood, irritation: 90 }, '2026-10-05T06:30:00.000Z');
  assert.equal(decayed.irritation, 51);
  assert.equal(moodSchema.safeParse({ ...s.mood, tiredness: 55 }).success, false);
  assert.equal(stateProposalSchema.safeParse({ memoryOps: [], relationshipDelta: { ...delta, significance: 'routine' }, moodDelta: { tiredness: 1 } }).success, false);
});

test('inference memory table preserves every fact, field, distinct date and null without modifying canonical memory', () => {
  const memory = applyMemory(snapshot().memory, [newFact('Literal m0 is part of this fact'), newFact('Second fact'), newFact('Third fact')], now);
  memory.items[1]!.lastRelevantAt = null;
  memory.items[2]!.lastUpdatedAt = '2026-10-06T05:00:00.000Z';
  memory.items[2]!.repetitionCount = 7;
  const original = structuredClone(memory);
  const packed = inferenceMemory(memory);
  assert.ok('rows' in packed);
  const restored = packed.rows.map((row, index) => Object.fromEntries(packed.columns.map((column, cell) => {
    const value = row[cell];
    return [column, column === 'id' ? memory.items[index]!.id : typeof value === 'number' && ['firstSeenAt', 'lastUpdatedAt', 'lastRelevantAt'].includes(column) ? packed.dates[value] : value];
  })));
  assert.deepEqual(restored, memory.items);
  assert.deepEqual(packed.rows.map(row => row[0]), ['m0', 'm1', 'm2']);
  assert.equal(packed.dates.length, 2);
  assert.ok(estimateTokens(packed) < estimateTokens(memory));
  assert.deepEqual(memory, original);
  const small = inferenceMemory({ version: 1, items: memory.items.slice(0, 2) });
  assert.ok('items' in small);
  assert.equal(small.items.length, 2);
});

test('memory references restore only operation IDs, reject unknown aliases, and preserve duplicate-target validation', () => {
  const memory = applyMemory(snapshot().memory, [newFact('First'), newFact('Second'), newFact('Third')], now);
  const update = newFact('literal m0');
  assert.ok(update.op === 'upsert');
  update.item.id = 'm1';
  const ops = restoreMemoryReferences([
    { op: 'supersede', id: 'm0', replacementText: 'literal m1 stays in the text' },
    update,
    newFact('New fact'),
  ], memory);
  assert.equal(ops[0]!.op === 'supersede' && ops[0]!.id, memory.items[0]!.id);
  assert.equal(ops[0]!.op === 'supersede' && ops[0]!.replacementText, 'literal m1 stays in the text');
  assert.equal(ops[1]!.op === 'upsert' && ops[1]!.item.id, memory.items[1]!.id);
  assert.equal(ops[2]!.op === 'upsert' && ops[2]!.item.id, null);
  assert.throws(() => restoreMemoryReferences([{ op: 'supersede', id: memory.items[0]!.id, replacementText: null }], memory), /INVALID_MEMORY_REFERENCE/);
  assert.throws(() => restoreMemoryReferences([{ op: 'supersede', id: 'm3', replacementText: null }], memory), /INVALID_MEMORY_REFERENCE/);
  const duplicate = restoreMemoryReferences([{ op: 'supersede', id: 'm0', replacementText: null }, { op: 'supersede', id: 'm0', replacementText: null }], memory);
  assert.throws(() => applyMemory(memory, duplicate, now), /AMBIGUOUS_MEMORY_OPERATIONS/);
});

test('selectWorkingMemory excludes superseded records without mutating stored history', () => {
  const state = snapshot();
  state.memory = applyMemory(state.memory, Array.from({ length: 12 }, (_, i) => newFact(`Technical project ${i}`)), now);
  state.memory.items.push({ ...state.memory.items[0]!, id: 'archived', text: 'FORGOTTEN_FACT', status: 'superseded' });
  const selected = selectWorkingMemory(state.memory, LIMITS.MEMORY_CONTEXT_BUDGET, now);
  assert.equal(JSON.stringify(inferenceMemory(selected)).includes('FORGOTTEN_FACT'), false);
  assert.equal(workingMemory(state.memory).items.length, 12);
  assert.equal(state.memory.items.length, 13);
});

test('transaction failure after the transcript write rolls back transcript, metadata, memory and character state', async () => {
  const storage = new Storage(new IDBFactory());
  const base = await storage.initialize(now);
  const r = request(base);
  const reply = response(r);
  reply.acceptedStatePatch.memoryOps = [newFact()];
  reply.acceptedStatePatch.relationshipDelta = { familiarity: 3, trust: 2, closeness: 1 };
  const originalPut = IDBObjectStore.prototype.put;
  IDBObjectStore.prototype.put = function (...args: Parameters<typeof originalPut>) {
    if (this.name === 'memory') throw new DOMException('Simulated exhausted browser storage', 'QuotaExceededError');
    return originalPut.apply(this, args);
  };
  try {
    await assert.rejects(storage.commitTurn(base, reply, { id: r.userMessage.id, text: 'Hello', createdAt: now }, base.mood, now), { name: 'QuotaExceededError' });
  } finally {
    IDBObjectStore.prototype.put = originalPut;
  }
  assert.deepEqual(await storage.read(), base);
  storage.close();
});

test('memory capacity failure is atomic and never silently drops an existing memory', async () => {
  const storage = new Storage(new IDBFactory());
  let base = await storage.initialize(now);
  for (const length of [24, 24, 24, 24, 24, 8]) {
    const r = request(base);
    const reply = response(r);
    reply.acceptedStatePatch.memoryOps = Array.from({ length }, (_, i) => newFact(`Important fact ${base.meta.revision}:${i}`));
    base = await storage.commitTurn(base, reply, { id: r.userMessage.id, text: 'Hello', createdAt: now }, base.mood, now);
  }
  assert.equal(base.memory.items.length, 128);
  const r = request(base);
  const reply = response(r);
  reply.acceptedStatePatch.memoryOps = [newFact('One too many')];
  await assert.rejects(storage.commitTurn(base, reply, { id: r.userMessage.id, text: 'No partial commit', createdAt: now }, base.mood, now), /MEMORY_CAPACITY/);
  assert.deepEqual(await storage.read(), base);
  storage.close();
});
