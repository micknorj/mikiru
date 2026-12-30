import { CHARACTER_IDS, DEFAULT_CHARACTER_ID, type CharacterId } from '../shared/characters.ts';
import type { MoodState, Snapshot } from '../shared/contracts.ts';
import { LIMITS } from '../shared/config.ts';
import { needsCompaction, planCompaction, planTurnContext, validateUserDraft } from '../shared/context.ts';
import { decayMood } from '../shared/state.ts';
import { ApiFailure, type Api } from './api.ts';
import type { CharacterSummary, Storage } from './storage.ts';
import type { MultiTab, Notice } from './multitab.ts';
import type { PendingMessage, SleepNotice } from './pending.ts';
import { localTimeContext, sleepState, sleepStatusMessage } from './sleep.ts';

type Dependencies = {
  storage: Storage;
  api: Pick<Api, 'chat' | 'compact'>;
  tabs: Pick<MultiTab, 'exclusive' | 'resetExclusive' | 'broadcast'>;
  changed: () => void;
  initialCharacterId?: CharacterId;
  onDraftRestored?: (draft: string) => void;
  now?: () => Date;
  online?: () => boolean;
  descriptions?: () => boolean;
};

type SendOutcome = 'sent' | 'asleep' | 'invalid' | 'offline' | 'busy';

type CharacterSession = {
  draft: string;
  sleepNotice: SleepNotice | null;
  sleepPokeCount: number;
  failedPending: PendingMessage | null;
  error: string;
  errorKind: 'none' | 'input' | 'request' | 'storage';
};

function emptySession(): CharacterSession {
  return {
    draft: '',
    sleepNotice: null,
    sleepPokeCount: 0,
    failedPending: null,
    error: '',
    errorKind: 'none',
  };
}

function emptySummaries(): Record<CharacterId, CharacterSummary> {
  const out = {} as Record<CharacterId, CharacterSummary>;
  for (const id of CHARACTER_IDS) out[id] = { hasSavedChat: false, turnCount: 0 };
  return out;
}

function formatCooldown(seconds?: number): string {
  if (!seconds || seconds < 1) return 'Service quota reached. Try again later.';
  if (seconds < 60) return `Rate limit reached. Try again in ${seconds}s.`;
  const mins = Math.ceil(seconds / 60);
  return `Rate limit reached. Try again in about ${mins} min.`;
}

function failureMessage(error: unknown, committing: boolean): string {
  if (error instanceof Error && ['STALE_RESPONSE', 'STALE_INSTANCE_OR_REVISION'].includes(error.message)) {
    return 'Chat changed in another tab. Try again.';
  }
  if (error instanceof Error && error.message === 'CONTEXT_LIMIT') {
    return 'Message or chat context is too large. Shorten it slightly and try again.';
  }
  if (committing) return 'Reply could not be saved. Try again.';
  if (error instanceof ApiFailure) {
    switch (error.code) {
      case 'RATE_LIMITED':
        return formatCooldown(error.retryAfterSeconds);
      case 'TIMEOUT':
        return 'The reply took too long. Try again.';
      case 'NETWORK_ERROR':
        return 'Connection lost. Try again.';
      case 'TURNSTILE_BLOCKED':
        return 'Verification was blocked by your browser or content blocker. Allow Cloudflare Turnstile for this site to send messages.';
      case 'TURNSTILE_FAILED':
        return 'Verification failed. Refresh the page or try again.';
      case 'MODEL_INVALID_OUTPUT':
        return 'The reply could not be completed. Try again.';
      case 'CONTEXT_LIMIT':
        return 'Message or chat context is too large. Shorten it slightly and try again.';
    }
  }
  return 'The assistant is unavailable right now. Try again.';
}

export class Controller {
  characterId: CharacterId;
  state: Snapshot | null = null;
  summaries: Record<CharacterId, CharacterSummary> = emptySummaries();
  pending: PendingMessage | null = null;
  sleepNotice: SleepNotice | null = null;
  sleepPokeCount = 0;
  loadingOlder = false;
  switching = false;
  error = '';
  errorKind: 'none' | 'input' | 'request' | 'storage' = 'none';
  resetting = false;

  private readonly deps: Dependencies;
  private readonly sessions = new Map<CharacterId, CharacterSession>();
  private epoch = 0;
  private readonly now: () => Date;
  private readonly online: () => boolean;

  constructor(deps: Dependencies) {
    this.deps = deps;
    this.characterId = deps.initialCharacterId ?? DEFAULT_CHARACTER_ID;
    this.now = deps.now ?? (() => new Date());
    this.online = deps.online ?? (() => navigator.onLine);
    for (const id of CHARACTER_IDS) this.sessions.set(id, emptySession());
  }

  private session(id: CharacterId = this.characterId): CharacterSession {
    let s = this.sessions.get(id);
    if (!s) {
      s = emptySession();
      this.sessions.set(id, s);
    }
    return s;
  }

  getDraft(id: CharacterId = this.characterId): string {
    return this.session(id).draft;
  }

  setDraft(text: string, id: CharacterId = this.characterId): void {
    this.session(id).draft = text;
  }

  get hasOlderTurns(): boolean {
    if (!this.state || !this.state.turns.length) return false;
    return this.state.turns[0]!.seq > 1;
  }

  get activeMood(): MoodState | null {
    if (this.pending) return this.pending.previousTurnMood;
    if (!this.state) return null;
    return decayMood(this.state.mood, this.now().toISOString());
  }

  setInputError(message: string): void {
    if (message) {
      this.error = message;
      this.errorKind = 'input';
    } else if (this.errorKind === 'input') {
      this.error = '';
      this.errorKind = 'none';
    }
  }

  async refreshSummaries(): Promise<void> {
    try {
      this.summaries = await this.deps.storage.characterSummaries();
    } catch {
      /* ignore transient storage errors */
    }
  }

  async initialize(characterId: CharacterId = this.characterId): Promise<void> {
    const epoch = this.epoch;
    this.characterId = characterId;
    const state = await this.deps.storage.initialize(this.now().toISOString(), characterId);
    if (epoch !== this.epoch || this.characterId !== characterId) return;
    this.state = state;
    await this.refreshSummaries();
    if (epoch !== this.epoch || this.characterId !== characterId) return;
    this.deps.changed();
  }

  async switchCharacter(nextId: CharacterId, currentDraft?: string): Promise<Snapshot | null> {
    if (nextId === this.characterId || this.resetting) return this.state;
    const prevId = this.characterId;
    const prevSession = this.session(prevId);

    if (currentDraft !== undefined) prevSession.draft = currentDraft;

    // Abort any in-flight request for the outgoing character and preserve its unsent text
    // in the outgoing character's draft bucket so it can never contaminate the incoming character.
    if (this.pending) {
      if (this.pending.status === 'failed') {
        prevSession.failedPending = this.pending;
      } else {
        const unsentText = this.pending.text;
        this.pending.abortController.abort();
        if (!prevSession.draft.trim()) prevSession.draft = unsentText;
        prevSession.failedPending = null;
      }
    } else {
      prevSession.failedPending = null;
    }
    prevSession.sleepNotice = this.sleepNotice;
    prevSession.sleepPokeCount = this.sleepPokeCount;
    prevSession.error = this.error;
    prevSession.errorKind = this.errorKind;

    const epoch = ++this.epoch;
    this.switching = true;
    this.characterId = nextId;
    this.state = null;
    this.loadingOlder = false;

    const nextSession = this.session(nextId);
    this.pending = nextSession.failedPending;
    this.sleepNotice = nextSession.sleepNotice;
    this.sleepPokeCount = nextSession.sleepPokeCount;
    this.error = nextSession.error;
    this.errorKind = nextSession.errorKind;
    this.deps.changed();

    try {
      const state = await this.deps.storage.initialize(this.now().toISOString(), nextId);
      if (epoch !== this.epoch || this.characterId !== nextId) return null;
      this.state = state;
      await this.refreshSummaries();
      if (epoch !== this.epoch || this.characterId !== nextId) return null;
      return state;
    } catch {
      if (epoch === this.epoch && this.characterId === nextId) {
        this.error = 'Local storage is unavailable. Try again.';
        this.errorKind = 'storage';
      }
      return null;
    } finally {
      if (epoch === this.epoch) {
        this.switching = false;
        this.deps.changed();
      }
    }
  }

  async loadOlderTurns(): Promise<void> {
    if (!this.state || this.loadingOlder || !this.hasOlderTurns || this.resetting || this.switching) return;
    const characterId = this.characterId;
    const instanceId = this.state.meta.instanceId;
    const firstSeq = this.state.turns[0]!.seq;
    const epoch = this.epoch;
    this.loadingOlder = true;
    this.deps.changed();
    try {
      const older = await this.deps.storage.readOlderTurns(instanceId, firstSeq, LIMITS.OLDER_TURN_PAGE, characterId);
      if (epoch !== this.epoch || this.characterId !== characterId || !this.state || this.state.meta.instanceId !== instanceId) return;
      if (older.length) {
        const existingSeqs = new Set(this.state.turns.map(t => t.seq));
        const merged = [...older.filter(t => !existingSeqs.has(t.seq)), ...this.state.turns];
        this.state = { ...this.state, turns: merged };
      }
    } catch {
      if (epoch === this.epoch) {
        this.error = 'Earlier messages could not be loaded.';
        this.errorKind = 'storage';
      }
    } finally {
      if (epoch === this.epoch) {
        this.loadingOlder = false;
        this.deps.changed();
      }
    }
  }

  private recordSleepAttempt(text: string, createdAt: string, characterId: CharacterId): boolean {
    this.sleepPokeCount += 1;
    if (this.sleepPokeCount >= LIMITS.SLEEP_WAKE_ATTEMPTS) {
      this.sleepPokeCount = 0;
      this.sleepNotice = null;
      return true;
    }
    this.sleepNotice = {
      id: crypto.randomUUID(),
      text,
      message: sleepStatusMessage(this.sleepPokeCount, characterId),
      attempt: this.sleepPokeCount,
      createdAt,
    };
    this.setDraft(text, characterId);
    // Never silently discard the user's draft while the character is asleep.
    this.deps.onDraftRestored?.(text);
    this.deps.changed();
    return false;
  }

  async send(text: string): Promise<SendOutcome> {
    if (!this.state || this.resetting || this.switching || (this.pending && this.pending.status !== 'failed')) return 'busy';
    const characterId = this.characterId;
    const validation = validateUserDraft(text);
    if (!validation.ok) {
      if (validation.reason === 'too_long_chars') {
        this.setInputError(`Message exceeds ${LIMITS.USER_CHARS.toLocaleString()} characters.`);
        this.deps.changed();
      } else if (validation.reason === 'too_long_bytes') {
        this.setInputError('Message is too large for a single turn. Shorten it slightly.');
        this.deps.changed();
      }
      return 'invalid';
    }
    if (!this.online()) {
      this.error = 'Offline';
      this.errorKind = 'request';
      this.deps.changed();
      return 'offline';
    }
    this.pending?.abortController.abort();
    this.pending = null;
    this.session(characterId).failedPending = null;
    this.session(characterId).draft = '';
    this.error = '';
    this.errorKind = 'none';

    const nowDate = this.now();
    const createdAt = nowDate.toISOString();
    const sleep = sleepState(this.state.meta.sleepSeed, nowDate, this.state.meta.awakeUntil, characterId);
    let wokenFromSleep = false;

    if (sleep.asleep) {
      const wokeNow = this.recordSleepAttempt(text, createdAt, characterId);
      if (!wokeNow) return 'asleep';
      wokenFromSleep = true;
    } else {
      this.sleepPokeCount = 0;
      this.sleepNotice = null;
    }

    const previousTurnMood = decayMood(this.state.mood, createdAt);
    this.pending = {
      localId: crypto.randomUUID(),
      characterId,
      instanceId: this.state.meta.instanceId,
      text,
      createdAt,
      descriptions: this.deps.descriptions?.() ?? false,
      wokenFromSleep,
      status: 'waiting_for_lock',
      abortController: new AbortController(),
      previousTurnMood,
    };
    this.deps.changed();
    await this.process(this.pending);
    return 'sent';
  }

  /**
   * Stops an in-flight request (or dismisses a failed attempt), restores the unsent draft
   * to the composer, and leaves IndexedDB completely untouched.
   */
  stop(): string | null {
    if (!this.pending || this.resetting) return null;
    const draft = this.pending.text;
    const charId = this.pending.characterId;
    this.pending.abortController.abort();
    this.pending = null;
    this.session(charId).failedPending = null;
    this.setDraft(draft, charId);
    this.error = '';
    this.errorKind = 'none';
    this.deps.onDraftRestored?.(draft);
    this.deps.changed();
    return draft;
  }

  async retry(): Promise<void> {
    if (!this.pending || this.pending.status !== 'failed' || !this.online() || this.resetting || this.switching) return;
    this.error = '';
    this.errorKind = 'none';
    this.pending.abortController = new AbortController();
    this.pending.status = 'waiting_for_lock';
    this.session(this.pending.characterId).failedPending = null;
    this.deps.changed();
    await this.process(this.pending);
  }

  private alive(pending: PendingMessage, epoch: number): boolean {
    return (
      this.pending === pending &&
      pending.characterId === this.characterId &&
      epoch === this.epoch &&
      !pending.abortController.signal.aborted &&
      !this.resetting &&
      !this.switching
    );
  }

  private matchesInstance(base: Snapshot, pending: PendingMessage, epoch: number): boolean {
    if (!this.alive(pending, epoch)) return false;
    if (base.meta.instanceId !== pending.instanceId || base.meta.characterId !== pending.characterId) {
      this.pending = null;
      this.state = base;
      return false;
    }
    return true;
  }

  private async process(pending: PendingMessage): Promise<void> {
    const epoch = this.epoch;
    const characterId = pending.characterId;
    let committing = false;
    try {
      await this.deps.tabs.exclusive(pending.abortController.signal, async () => {
        let base = await this.deps.storage.read(LIMITS.DEFAULT_TURN_WINDOW, characterId);
        if (!this.matchesInstance(base, pending, epoch)) return;

        const staged = pending.stagedCompaction;
        const reuseCompaction = staged?.meta.instanceId === base.meta.instanceId && staged.meta.revision === base.meta.revision;
        if (reuseCompaction) base = staged;
        else delete pending.stagedCompaction;

        const lockNow = this.now();
        const lockSleep = sleepState(base.meta.sleepSeed, lockNow, base.meta.awakeUntil, characterId);
        if (!pending.wokenFromSleep && lockSleep.asleep) {
          this.pending = null;
          this.recordSleepAttempt(pending.text, pending.createdAt, characterId);
          return;
        }

        if (!reuseCompaction && needsCompaction(base, pending.text, lockNow.toISOString())) {
          pending.status = 'compacting';
          this.deps.changed();
          try {
            const plan = planCompaction(base, lockNow.toISOString());
            const result = await this.deps.api.compact(
              {
                characterId,
                instanceId: base.meta.instanceId,
                baseRevision: base.meta.revision,
                currentMemory: plan.memory,
                turns: plan.turns,
              },
              pending.abortController.signal,
            );
            if (!this.alive(pending, epoch)) return;
            base = this.deps.storage.prepareCompaction(base, result, plan.throughSeq, this.now().toISOString());
            pending.stagedCompaction = base;
          } catch (error) {
            if (!this.alive(pending, epoch)) return;
            if (error instanceof ApiFailure && (error.code === 'RATE_LIMITED' || error.code === 'TURNSTILE_FAILED' || error.code === 'TURNSTILE_BLOCKED')) {
              throw error;
            }
          }
        }

        if (!this.matchesInstance(base, pending, epoch)) return;
        const now = this.now();
        const currentSleep = sleepState(base.meta.sleepSeed, now, base.meta.awakeUntil, characterId);
        if (!pending.wokenFromSleep && currentSleep.asleep) {
          this.pending = null;
          this.recordSleepAttempt(pending.text, pending.createdAt, characterId);
          return;
        }

        const nowIso = now.toISOString();
        const mood = decayMood(base.mood, nowIso);
        pending.previousTurnMood = mood;
        pending.status = 'sending';
        this.deps.changed();

        const context = planTurnContext(base, pending.text, nowIso);
        const response = await this.deps.api.chat(
          {
            characterId,
            instanceId: base.meta.instanceId,
            baseRevision: base.meta.revision,
            userMessage: { id: pending.localId, text: pending.text, clientCreatedAt: pending.createdAt },
            relationship: base.relationship,
            mood,
            memory: context.memory,
            recentTurns: context.recentTurns,
            timeContext: localTimeContext(
              now,
              base.meta.lastSuccessfulConversationAt,
              currentSleep.justWoke,
              pending.wokenFromSleep,
            ),
            descriptions: pending.descriptions,
            sceneDetail: pending.descriptions,
          },
          pending.abortController.signal,
        );
        if (!this.alive(pending, epoch)) return;
        committing = true;

        const commitNow = this.now();
        const commitIso = commitNow.toISOString();
        const naturalSleep = sleepState(base.meta.sleepSeed, commitNow, null, characterId);
        const withinAwakeWindow = pending.wokenFromSleep || (currentSleep.forcedAwake && naturalSleep.asleep);
        const nextAwakeUntil = withinAwakeWindow
          ? new Date(commitNow.getTime() + LIMITS.SLEEP_AWAKE_WINDOW_MS).toISOString()
          : null;

        const committed = await this.deps.storage.commitTurn(
          base,
          response,
          { id: pending.localId, text: pending.text, createdAt: pending.createdAt },
          mood,
          commitIso,
          { awakeUntil: nextAwakeUntil },
        );
        if (!this.alive(pending, epoch)) return;
        const existingEarlier = this.state?.meta.instanceId === committed.meta.instanceId
          ? this.state.turns.filter(t => t.seq < (committed.turns[0]?.seq ?? 1))
          : [];
        this.pending = null;
        this.state = existingEarlier.length ? { ...committed, turns: [...existingEarlier, ...committed.turns] } : committed;
        this.summaries = {
          ...this.summaries,
          [characterId]: { hasSavedChat: committed.meta.turnCount > 0, turnCount: committed.meta.turnCount },
        };
        this.deps.tabs.broadcast({ type: 'commit', characterId });
      }, characterId);
    } catch (error) {
      if (!this.alive(pending, epoch)) return;
      pending.status = 'failed';
      this.session(characterId).failedPending = pending;
      this.error = this.online() ? failureMessage(error, committing) : 'Offline';
      this.errorKind = 'request';
    } finally {
      this.deps.changed();
    }
  }

  abort(): void {
    this.epoch++;
    this.pending?.abortController.abort();
    this.pending = null;
    this.sleepNotice = null;
    this.sleepPokeCount = 0;
    this.error = '';
    this.errorKind = 'none';
  }

  async notice(notice: Notice): Promise<void> {
    const target = notice.characterId;
    if (target && target !== this.characterId) {
      if (notice.type === 'reset') this.sessions.set(target, emptySession());
      await this.refreshSummaries();
      this.deps.changed();
      return;
    }
    if (notice.type === 'reset') {
      this.abort();
      this.sessions.set(this.characterId, emptySession());
      this.state = null;
      this.deps.changed();
      return;
    }
    if (!this.resetting && !this.switching) {
      const epoch = this.epoch;
      const characterId = this.characterId;
      try {
        const fresh = await this.deps.storage.read(LIMITS.DEFAULT_TURN_WINDOW, characterId);
        if (epoch === this.epoch && characterId === this.characterId) {
          const earlier = this.state?.meta.instanceId === fresh.meta.instanceId
            ? this.state.turns.filter(t => t.seq < (fresh.turns[0]?.seq ?? 1))
            : [];
          this.state = earlier.length ? { ...fresh, turns: [...earlier, ...fresh.turns] } : fresh;
          await this.refreshSummaries();
          this.deps.changed();
        }
      } catch {
        /* reset may have removed this character's record */
      }
    }
  }

  async reset(): Promise<void> {
    const targetId = this.characterId;
    this.resetting = true;
    this.abort();
    this.sessions.set(targetId, emptySession());
    this.state = null;
    this.deps.changed();
    try {
      await this.deps.tabs.resetExclusive(async () => {
        this.deps.tabs.broadcast({ type: 'reset', characterId: targetId });
        await this.deps.storage.resetCharacter(targetId);
        await this.initialize(targetId);
        this.deps.tabs.broadcast({ type: 'commit', characterId: targetId });
      }, targetId);
    } catch {
      this.error = 'Local storage is unavailable. Close other Mikiru tabs and try again.';
      this.errorKind = 'storage';
    } finally {
      this.resetting = false;
      this.deps.changed();
    }
  }
}
