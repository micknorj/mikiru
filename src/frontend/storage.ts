import { CHARACTER_IDS, DEFAULT_CHARACTER_ID, type CharacterId } from '../shared/characters.ts';
import {
  metaSchema, metaV1Schema, metaV2Schema, memorySchema, moodSchema, relationshipSchema, turnSchema,
  chatResponseSchema, compactResponseSchema,
  type Snapshot, type ChatResponse, type CompactResponse, type CommittedTurn,
} from '../shared/contracts.ts';
import { LIMITS } from '../shared/config.ts';
import { applyMemory, applyMood, applyRelationship, initialMood, deriveStage } from '../shared/state.ts';

export const DB_NAME = 'mikiru';
const DB_VERSION = 3;
const STORES = ['meta', 'turns', 'memory', 'characterState'] as const;
const LEGACY_KEY = 'current';

export type CharacterSummary = {
  hasSavedChat: boolean;
  turnCount: number;
};

const request = <T>(r: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
  r.onsuccess = () => resolve(r.result);
  r.onerror = () => reject(r.error);
});

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('TRANSACTION_ABORTED'));
    tx.onerror = () => { /* onabort owns failure */ };
  });
}

async function execute<T>(tx: IDBTransaction, work: () => Promise<T>): Promise<T> {
  const complete = done(tx);
  try {
    const result = await work();
    await complete;
    return result;
  } catch (error) {
    try { tx.abort(); } catch { /* An IDB request may already have aborted it. */ }
    await complete.catch(() => undefined);
    throw error;
  }
}

type StorageOptions = {
  factory?: IDBFactory;
  deleteTimeoutMs?: number;
};

type StoredTurnRecord = CommittedTurn & { characterId: CharacterId };

function stripCharacterId(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || !('characterId' in raw)) return raw;
  const { characterId: _ignored, ...rest } = raw as Record<string, unknown>;
  return rest;
}

export class Storage {
  private readonly factory: IDBFactory;
  private readonly deleteTimeoutMs: number;
  private db: IDBDatabase | null = null;
  private opening: Promise<IDBDatabase> | null = null;
  private generation = 0;
  // Cache already-validated committed turns per character+instance so repeated reads
  // never re-run Zod jitless over unchanged historical rows.
  private readonly validatedCache = new Map<CharacterId, { instanceId: string; turns: Map<number, CommittedTurn> }>();

  constructor(factoryOrOptions: IDBFactory | StorageOptions = indexedDB) {
    if ('open' in factoryOrOptions) {
      this.factory = factoryOrOptions;
      this.deleteTimeoutMs = LIMITS.RESET_DELETE_TIMEOUT_MS;
    } else {
      this.factory = factoryOrOptions.factory ?? indexedDB;
      this.deleteTimeoutMs = factoryOrOptions.deleteTimeoutMs ?? LIMITS.RESET_DELETE_TIMEOUT_MS;
    }
  }

  private open(): Promise<IDBDatabase> {
    if (this.db) return Promise.resolve(this.db);
    if (this.opening) return this.opening;
    const generation = this.generation;
    let blocked = false;
    const opening = new Promise<IDBDatabase>((resolve, reject) => {
      const r = this.factory.open(DB_NAME, DB_VERSION);
      r.onupgradeneeded = (event) => {
        const db = r.result;
        const tx = r.transaction!;
        if (event.oldVersion < 1) {
          for (const name of STORES) {
            if (!db.objectStoreNames.contains(name)) {
              const store = db.createObjectStore(
                name,
                name === 'turns' ? { keyPath: ['characterId', 'seq'] } : undefined,
              );
              if (name === 'turns') store.createIndex('by_turnId', 'turnId', { unique: true });
            }
          }
          return;
        }
        if (event.oldVersion < 3) {
          // Safe in-place v1 -> v3 and v2 -> v3 upgrade: preserve 100% of existing Mikiru
          // transcripts, memory, relationship, mood, instanceId, revision, sleepSeed, and awakeUntil.
          const metaStore = tx.objectStore('meta');
          const memoryStore = tx.objectStore('memory');
          const stateStore = tx.objectStore('characterState');
          const oldTurnsStore = tx.objectStore('turns');

          const metaReq = metaStore.get(LEGACY_KEY);
          const memoryReq = memoryStore.get(LEGACY_KEY);
          const stateReq = stateStore.get(LEGACY_KEY);
          const turnsReq = oldTurnsStore.getAll();

          let rawMeta: unknown;
          let rawMemory: unknown;
          let rawState: unknown;
          let rawTurns: unknown[] = [];
          let loaded = 0;

          const maybeFinishUpgrade = () => {
            if (++loaded < 4) return;

            const turnCount = rawTurns.length;
            let latestSeq = 0;
            for (const row of rawTurns) {
              if (row && typeof row === 'object' && 'seq' in row && typeof row.seq === 'number' && row.seq > latestSeq) {
                latestSeq = row.seq;
              }
            }

            if (rawMeta !== undefined) {
              const v2 = metaV2Schema.safeParse(rawMeta);
              if (v2.success) {
                metaStore.put({ ...v2.data, schemaVersion: 3, characterId: DEFAULT_CHARACTER_ID }, DEFAULT_CHARACTER_ID);
              } else {
                const v1 = metaV1Schema.safeParse(rawMeta);
                if (v1.success) {
                  metaStore.put({
                    ...v1.data,
                    schemaVersion: 3,
                    characterId: DEFAULT_CHARACTER_ID,
                    turnCount,
                    latestSeq,
                    awakeUntil: null,
                  }, DEFAULT_CHARACTER_ID);
                }
              }
              metaStore.delete(LEGACY_KEY);
            }

            if (rawMemory !== undefined) {
              memoryStore.put(rawMemory, DEFAULT_CHARACTER_ID);
              memoryStore.delete(LEGACY_KEY);
            }

            if (rawState !== undefined) {
              stateStore.put(rawState, DEFAULT_CHARACTER_ID);
              stateStore.delete(LEGACY_KEY);
            }

            db.deleteObjectStore('turns');
            const nextTurnsStore = db.createObjectStore('turns', { keyPath: ['characterId', 'seq'] });
            nextTurnsStore.createIndex('by_turnId', 'turnId', { unique: true });
            for (const row of rawTurns) {
              if (row && typeof row === 'object') {
                nextTurnsStore.put({ ...(row as Record<string, unknown>), characterId: DEFAULT_CHARACTER_ID });
              }
            }
          };

          metaReq.onsuccess = () => { rawMeta = metaReq.result; maybeFinishUpgrade(); };
          memoryReq.onsuccess = () => { rawMemory = memoryReq.result; maybeFinishUpgrade(); };
          stateReq.onsuccess = () => { rawState = stateReq.result; maybeFinishUpgrade(); };
          turnsReq.onsuccess = () => { rawTurns = Array.isArray(turnsReq.result) ? turnsReq.result : []; maybeFinishUpgrade(); };
        }
      };
      r.onsuccess = () => {
        if (generation !== this.generation || blocked) {
          r.result.close();
          reject(new Error('DATABASE_CLOSED'));
          return;
        }
        this.db = r.result;
        this.db.onversionchange = () => this.close();
        resolve(r.result);
      };
      r.onerror = () => reject(r.error);
      r.onblocked = () => { blocked = true; reject(new Error('DATABASE_BLOCKED')); };
    }).finally(() => { if (this.opening === opening) this.opening = null; });
    this.opening = opening;
    return opening;
  }

  close(): void {
    this.generation++;
    this.db?.close();
    this.db = null;
    this.opening = null;
    this.validatedCache.clear();
  }

  private validateTurn(characterId: CharacterId, instanceId: string, raw: unknown): CommittedTurn {
    let bucket = this.validatedCache.get(characterId);
    if (!bucket || bucket.instanceId !== instanceId) {
      bucket = { instanceId, turns: new Map() };
      this.validatedCache.set(characterId, bucket);
    }
    const stripped = stripCharacterId(raw);
    if (stripped && typeof stripped === 'object' && 'seq' in stripped && typeof stripped.seq === 'number') {
      const cached = bucket.turns.get(stripped.seq);
      if (
        cached &&
        'turnId' in stripped && cached.turnId === stripped.turnId &&
        'revisionAfter' in stripped && cached.revisionAfter === stripped.revisionAfter
      ) {
        return cached;
      }
    }
    const parsed = turnSchema.parse(stripped);
    bucket.turns.set(parsed.seq, parsed);
    return parsed;
  }

  async initialize(now = new Date().toISOString(), characterId: CharacterId = DEFAULT_CHARACTER_ID): Promise<Snapshot> {
    const db = await this.open();
    const tx = db.transaction([...STORES], 'readwrite');
    await execute(tx, async () => {
      const existing = await request(tx.objectStore('meta').get(characterId));
      if (!existing) {
        tx.objectStore('meta').put({
          schemaVersion: 3,
          characterId,
          instanceId: crypto.randomUUID(),
          revision: 0,
          createdAt: now,
          lastSuccessfulConversationAt: null,
          compactedThroughSeq: 0,
          sleepSeed: crypto.randomUUID(),
          turnCount: 0,
          latestSeq: 0,
          awakeUntil: null,
        }, characterId);
        tx.objectStore('characterState').put({
          relationship: { familiarity: 0, trust: 0, closeness: 0, stage: 'stranger' },
          mood: initialMood(now),
        }, characterId);
        tx.objectStore('memory').put({ version: 1, items: [] }, characterId);
      }
    });
    return this.read(LIMITS.DEFAULT_TURN_WINDOW, characterId);
  }

  async characterSummaries(): Promise<Record<CharacterId, CharacterSummary>> {
    const db = await this.open();
    const tx = db.transaction(['meta'], 'readonly');
    return await execute(tx, async () => {
      const result = {} as Record<CharacterId, CharacterSummary>;
      for (const id of CHARACTER_IDS) {
        const raw = await request(tx.objectStore('meta').get(id));
        const parsed = metaSchema.safeParse(raw);
        const turnCount = parsed.success ? parsed.data.turnCount : 0;
        result[id] = { hasSavedChat: turnCount > 0, turnCount };
      }
      return result;
    });
  }

  async read(
    windowSize: number = LIMITS.DEFAULT_TURN_WINDOW,
    characterId: CharacterId = DEFAULT_CHARACTER_ID,
  ): Promise<Snapshot> {
    const db = await this.open();
    const tx = db.transaction([...STORES], 'readonly');
    const { meta: rawMeta, memory: rawMemory, character, rawTurns, minSeq } = await execute(tx, async () => {
      const [meta, memory, characterState] = await Promise.all([
        request(tx.objectStore('meta').get(characterId)),
        request(tx.objectStore('memory').get(characterId)),
        request(tx.objectStore('characterState').get(characterId)),
      ]);
      const parsedMeta = metaSchema.parse(meta);
      if (parsedMeta.characterId !== characterId) throw new Error('INVALID_DATABASE_STATE');
      const startSeq = parsedMeta.latestSeq === 0
        ? 1
        : Math.max(1, Math.min(parsedMeta.compactedThroughSeq + 1, parsedMeta.latestSeq - Math.max(1, windowSize) + 1));
      const turns = parsedMeta.latestSeq === 0
        ? []
        : await request(
          tx.objectStore('turns').getAll(IDBKeyRange.bound([characterId, startSeq], [characterId, parsedMeta.latestSeq])),
        );
      return { meta: parsedMeta, memory, character: characterState, rawTurns: turns, minSeq: startSeq };
    });

    if (!character || typeof character !== 'object') throw new Error('INVALID_DATABASE_STATE');
    const c = character as { relationship: unknown; mood: unknown };
    const turns = rawTurns.map(t => this.validateTurn(characterId, rawMeta.instanceId, t));
    const state: Snapshot = {
      meta: rawMeta,
      turns,
      memory: memorySchema.parse(rawMemory),
      relationship: relationshipSchema.parse(c.relationship),
      mood: moodSchema.parse(c.mood),
    };
    const expectedTailCount = state.meta.latestSeq === 0 ? 0 : state.meta.latestSeq - minSeq + 1;
    if (
      state.relationship.stage !== deriveStage(state.relationship) ||
      state.memory.items.some(i => i.status !== 'active') ||
      state.meta.compactedThroughSeq > state.meta.latestSeq ||
      state.meta.turnCount !== state.meta.latestSeq ||
      state.turns.length !== expectedTailCount ||
      state.turns.some((t, i) => t.seq !== minSeq + i || t.revisionAfter > state.meta.revision)
    ) {
      throw new Error('INVALID_DATABASE_STATE');
    }
    return state;
  }

  async readOlderTurns(
    instanceId: string,
    beforeSeq: number,
    limit: number = LIMITS.OLDER_TURN_PAGE,
    characterId: CharacterId = DEFAULT_CHARACTER_ID,
  ): Promise<CommittedTurn[]> {
    if (beforeSeq <= 1 || limit <= 0) return [];
    const db = await this.open();
    const tx = db.transaction(['meta', 'turns'], 'readonly');
    const rawTurns = await execute(tx, async () => {
      const meta = metaSchema.parse(await request(tx.objectStore('meta').get(characterId)));
      if (meta.instanceId !== instanceId || meta.characterId !== characterId) throw new Error('STALE_INSTANCE_OR_REVISION');
      const upper = Math.min(meta.latestSeq, beforeSeq - 1);
      if (upper < 1) return [];
      const lower = Math.max(1, upper - limit + 1);
      return await request(tx.objectStore('turns').getAll(IDBKeyRange.bound([characterId, lower], [characterId, upper])));
    });
    const parsed = rawTurns.map(t => this.validateTurn(characterId, instanceId, t));
    if (parsed.some((t, i) => i > 0 && t.seq !== parsed[i - 1]!.seq + 1)) {
      throw new Error('INVALID_DATABASE_STATE');
    }
    return parsed;
  }

  private async mutate(
    characterId: CharacterId,
    instanceId: string,
    revision: number | null,
    work: (tx: IDBTransaction, meta: Snapshot['meta']) => void,
  ): Promise<void> {
    const db = await this.open();
    const tx = db.transaction([...STORES], 'readwrite');
    await execute(tx, async () => {
      const meta = metaSchema.parse(await request(tx.objectStore('meta').get(characterId)));
      if (meta.characterId !== characterId || meta.instanceId !== instanceId || (revision !== null && meta.revision !== revision)) {
        throw new Error('STALE_INSTANCE_OR_REVISION');
      }
      work(tx, meta);
    });
  }

  async commitTurn(
    base: Snapshot,
    response: ChatResponse,
    user: { id: string; text: string; createdAt: string },
    decayedMood: Snapshot['mood'],
    now: string,
    options: { awakeUntil?: string | null } = {},
  ): Promise<Snapshot> {
    const characterId = base.meta.characterId;
    const r = chatResponseSchema.parse(response);
    if (r.instanceId !== base.meta.instanceId || r.baseRevision !== base.meta.revision) throw new Error('STALE_RESPONSE');
    const memory = applyMemory(base.memory, r.acceptedStatePatch.memoryOps, now);
    const relationship = relationshipSchema.parse(applyRelationship(base.relationship, r.acceptedStatePatch.relationshipDelta));
    const mood = moodSchema.parse(applyMood(decayedMood, r.acceptedStatePatch.moodDelta, now));
    const seq = base.meta.latestSeq + 1;
    const turn = turnSchema.parse({
      seq,
      turnId: user.id,
      user: { text: user.text, createdAt: user.createdAt },
      assistant: { text: r.reply, createdAt: now },
      committedAt: now,
      revisionAfter: base.meta.revision + 1,
    });
    const storedTurn: StoredTurnRecord = { ...turn, characterId };
    // Prevent superseded/forgotten facts from leaking back through older uncompacted turns.
    let compactedThroughSeq = base.meta.compactedThroughSeq;
    for (const op of r.acceptedStatePatch.memoryOps) {
      if (op.op === 'supersede') {
        compactedThroughSeq = Math.max(compactedThroughSeq, op.replacementText === null ? seq : seq - 1);
      }
    }
    const nextMeta = metaSchema.parse({
      ...base.meta,
      revision: base.meta.revision + 1,
      lastSuccessfulConversationAt: now,
      compactedThroughSeq,
      turnCount: base.meta.turnCount + 1,
      latestSeq: seq,
      awakeUntil: options.awakeUntil !== undefined ? options.awakeUntil : base.meta.awakeUntil,
    });
    await this.mutate(characterId, base.meta.instanceId, base.meta.revision, (tx) => {
      tx.objectStore('turns').add(storedTurn);
      tx.objectStore('memory').put(memory, characterId);
      tx.objectStore('characterState').put({ relationship, mood }, characterId);
      tx.objectStore('meta').put(nextMeta, characterId);
    });
    let bucket = this.validatedCache.get(characterId);
    if (!bucket || bucket.instanceId !== base.meta.instanceId) {
      bucket = { instanceId: base.meta.instanceId, turns: new Map() };
      this.validatedCache.set(characterId, bucket);
    }
    bucket.turns.set(turn.seq, turn);
    return { ...base, memory, relationship, mood, turns: [...base.turns, turn], meta: nextMeta };
  }

  prepareCompaction(base: Snapshot, response: CompactResponse, expectedThroughSeq: number, now: string): Snapshot {
    const r = compactResponseSchema.parse(response);
    if (
      r.instanceId !== base.meta.instanceId ||
      r.baseRevision !== base.meta.revision ||
      r.throughSeq !== expectedThroughSeq ||
      r.throughSeq <= base.meta.compactedThroughSeq ||
      r.throughSeq > base.meta.latestSeq
    ) {
      throw new Error('STALE_COMPACTION');
    }
    const memory = applyMemory(base.memory, r.memoryOps, now);
    return { ...base, memory, meta: { ...base.meta, compactedThroughSeq: r.throughSeq } };
  }

  /**
   * Clears ONLY the specified character's IndexedDB records (turns, memory, state, meta)
   * without touching any other character's saved data.
   */
  async resetCharacter(characterId: CharacterId): Promise<void> {
    const db = await this.open();
    const tx = db.transaction([...STORES], 'readwrite');
    await execute(tx, async () => {
      tx.objectStore('meta').delete(characterId);
      tx.objectStore('memory').delete(characterId);
      tx.objectStore('characterState').delete(characterId);
      tx.objectStore('turns').delete(IDBKeyRange.bound([characterId, 0], [characterId, Number.MAX_SAFE_INTEGER]));
    });
    this.validatedCache.delete(characterId);
  }

  async reset(): Promise<void> {
    let db: IDBDatabase;
    try {
      db = await this.open();
    } catch (error) {
      if (!(error instanceof DOMException) || error.name !== 'VersionError') throw error;
      db = await request(this.factory.open(DB_NAME));
      db.onversionchange = () => db.close();
    }
    const ownedStores = Array.from(db.objectStoreNames);
    if (ownedStores.length) {
      const tx = db.transaction(ownedStores, 'readwrite');
      const complete = done(tx);
      for (const name of ownedStores) tx.objectStore(name).clear();
      await complete;
    }
    this.close();
    db.close();
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (err?: unknown) => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        if (err !== undefined) reject(err);
        else resolve();
      };
      const armTimeout = () => {
        if (timer !== undefined) return;
        timer = setTimeout(() => finish(new Error('DATABASE_BLOCKED')), this.deleteTimeoutMs);
      };
      const r = this.factory.deleteDatabase(DB_NAME);
      r.onsuccess = () => finish();
      r.onerror = () => finish(r.error ?? new Error('DATABASE_DELETE_FAILED'));
      r.onblocked = () => armTimeout();
    });
  }
}
