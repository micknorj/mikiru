import {
  metaSchema, metaV1Schema, memorySchema, moodSchema, relationshipSchema, turnSchema,
  chatResponseSchema, compactResponseSchema,
  type Snapshot, type ChatResponse, type CompactResponse, type CommittedTurn,
} from '../shared/contracts.ts';
import { LIMITS } from '../shared/config.ts';
import { applyMemory, applyMood, applyRelationship, initialMood, deriveStage } from '../shared/state.ts';

export const DB_NAME = 'mikiru';
const DB_VERSION = 2;
const STORES = ['meta', 'turns', 'memory', 'characterState'] as const;
const SINGLE = 'current';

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

export class Storage {
  private readonly factory: IDBFactory;
  private readonly deleteTimeoutMs: number;
  private db: IDBDatabase | null = null;
  private opening: Promise<IDBDatabase> | null = null;
  private generation = 0;
  // Cache already-validated committed turns per instance so repeated reads never
  // re-run Zod jitless over unchanged historical rows.
  private validatedInstance = '';
  private readonly validatedTurns = new Map<number, CommittedTurn>();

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
              const store = db.createObjectStore(name, name === 'turns' ? { keyPath: 'seq' } : undefined);
              if (name === 'turns') store.createIndex('by_turnId', 'turnId', { unique: true });
            }
          }
          return;
        }
        if (event.oldVersion === 1) {
          // Safe in-place v1 -> v2 upgrade: preserve 100% of existing transcripts,
          // memory, relationship, mood, instanceId, revision, and sleepSeed.
          const turnsStore = tx.objectStore('turns');
          if (!turnsStore.indexNames.contains('by_turnId')) {
            turnsStore.createIndex('by_turnId', 'turnId', { unique: true });
          }
          const metaStore = tx.objectStore('meta');
          const metaReq = metaStore.get(SINGLE);
          const countReq = turnsStore.count();
          const lastReq = turnsStore.openCursor(null, 'prev');
          let rawMeta: unknown;
          let metaLoaded = false;
          let turnCount = 0;
          let countLoaded = false;
          let latestSeq = 0;
          let lastLoaded = false;
          const maybeMigrate = () => {
            if (!metaLoaded || !countLoaded || !lastLoaded) return;
            if (!rawMeta) return;
            const parsedV1 = metaV1Schema.safeParse(rawMeta);
            if (!parsedV1.success) return;
            metaStore.put({
              ...parsedV1.data,
              schemaVersion: 2,
              turnCount,
              latestSeq,
              awakeUntil: null,
            }, SINGLE);
          };
          metaReq.onsuccess = () => { rawMeta = metaReq.result; metaLoaded = true; maybeMigrate(); };
          countReq.onsuccess = () => { turnCount = countReq.result; countLoaded = true; maybeMigrate(); };
          lastReq.onsuccess = () => {
            const cursor = lastReq.result;
            latestSeq = cursor && typeof cursor.key === 'number' ? cursor.key : 0;
            lastLoaded = true;
            maybeMigrate();
          };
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
    this.validatedInstance = '';
    this.validatedTurns.clear();
  }

  private validateTurn(instanceId: string, raw: unknown): CommittedTurn {
    if (this.validatedInstance !== instanceId) {
      this.validatedInstance = instanceId;
      this.validatedTurns.clear();
    }
    if (raw && typeof raw === 'object' && 'seq' in raw && typeof raw.seq === 'number') {
      const cached = this.validatedTurns.get(raw.seq);
      if (cached && 'turnId' in raw && cached.turnId === raw.turnId && 'revisionAfter' in raw && cached.revisionAfter === raw.revisionAfter) {
        return cached;
      }
    }
    const parsed = turnSchema.parse(raw);
    this.validatedTurns.set(parsed.seq, parsed);
    return parsed;
  }

  async initialize(now = new Date().toISOString()): Promise<Snapshot> {
    const db = await this.open();
    const tx = db.transaction([...STORES], 'readwrite');
    await execute(tx, async () => {
      const existing = await request(tx.objectStore('meta').get(SINGLE));
      if (!existing) {
        tx.objectStore('meta').put({
          schemaVersion: 2,
          instanceId: crypto.randomUUID(),
          revision: 0,
          createdAt: now,
          lastSuccessfulConversationAt: null,
          compactedThroughSeq: 0,
          sleepSeed: crypto.randomUUID(),
          turnCount: 0,
          latestSeq: 0,
          awakeUntil: null,
        }, SINGLE);
        tx.objectStore('characterState').put({
          relationship: { familiarity: 0, trust: 0, closeness: 0, stage: 'stranger' },
          mood: initialMood(now),
        }, SINGLE);
        tx.objectStore('memory').put({ version: 1, items: [] }, SINGLE);
      }
    });
    return this.read();
  }

  async read(windowSize: number = LIMITS.DEFAULT_TURN_WINDOW): Promise<Snapshot> {
    const db = await this.open();
    const tx = db.transaction([...STORES], 'readonly');
    const { meta: rawMeta, memory: rawMemory, character, rawTurns, minSeq } = await execute(tx, async () => {
      const [meta, memory, characterState] = await Promise.all([
        request(tx.objectStore('meta').get(SINGLE)),
        request(tx.objectStore('memory').get(SINGLE)),
        request(tx.objectStore('characterState').get(SINGLE)),
      ]);
      const parsedMeta = metaSchema.parse(meta);
      const startSeq = parsedMeta.latestSeq === 0
        ? 1
        : Math.max(1, Math.min(parsedMeta.compactedThroughSeq + 1, parsedMeta.latestSeq - Math.max(1, windowSize) + 1));
      const turns = parsedMeta.latestSeq === 0
        ? []
        : await request(tx.objectStore('turns').getAll(IDBKeyRange.lowerBound(startSeq)));
      return { meta: parsedMeta, memory, character: characterState, rawTurns: turns, minSeq: startSeq };
    });

    if (!character || typeof character !== 'object') throw new Error('INVALID_DATABASE_STATE');
    const c = character as { relationship: unknown; mood: unknown };
    const turns = rawTurns.map(t => this.validateTurn(rawMeta.instanceId, t));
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

  async readOlderTurns(instanceId: string, beforeSeq: number, limit: number = LIMITS.OLDER_TURN_PAGE): Promise<CommittedTurn[]> {
    if (beforeSeq <= 1 || limit <= 0) return [];
    const db = await this.open();
    const tx = db.transaction(['meta', 'turns'], 'readonly');
    const rawTurns = await execute(tx, async () => {
      const meta = metaSchema.parse(await request(tx.objectStore('meta').get(SINGLE)));
      if (meta.instanceId !== instanceId) throw new Error('STALE_INSTANCE_OR_REVISION');
      const upper = Math.min(meta.latestSeq, beforeSeq - 1);
      if (upper < 1) return [];
      const lower = Math.max(1, upper - limit + 1);
      return await request(tx.objectStore('turns').getAll(IDBKeyRange.bound(lower, upper)));
    });
    const parsed = rawTurns.map(t => this.validateTurn(instanceId, t));
    if (parsed.some((t, i) => i > 0 && t.seq !== parsed[i - 1]!.seq + 1)) {
      throw new Error('INVALID_DATABASE_STATE');
    }
    return parsed;
  }

  private async mutate(instanceId: string, revision: number | null, work: (tx: IDBTransaction, meta: Snapshot['meta']) => void): Promise<void> {
    const db = await this.open();
    const tx = db.transaction([...STORES], 'readwrite');
    await execute(tx, async () => {
      const meta = metaSchema.parse(await request(tx.objectStore('meta').get(SINGLE)));
      if (meta.instanceId !== instanceId || (revision !== null && meta.revision !== revision)) throw new Error('STALE_INSTANCE_OR_REVISION');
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
    await this.mutate(base.meta.instanceId, base.meta.revision, (tx) => {
      tx.objectStore('turns').add(turn);
      tx.objectStore('memory').put(memory, SINGLE);
      tx.objectStore('characterState').put({ relationship, mood }, SINGLE);
      tx.objectStore('meta').put(nextMeta, SINGLE);
    });
    if (this.validatedInstance !== base.meta.instanceId) {
      this.validatedInstance = base.meta.instanceId;
      this.validatedTurns.clear();
    }
    this.validatedTurns.set(turn.seq, turn);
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
