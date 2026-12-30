import type { MoodState, Snapshot } from '../shared/contracts.ts';
import { LIMITS } from '../shared/config.ts';
import { needsCompaction, planCompaction, planTurnContext, validateUserDraft } from '../shared/context.ts';
import { decayMood } from '../shared/state.ts';
import { ApiFailure, type Api } from './api.ts';
import type { Storage } from './storage.ts';
import type { MultiTab, Notice } from './multitab.ts';
import type { PendingMessage, SleepNotice } from './pending.ts';
import { localTimeContext, sleepState, sleepStatusMessage } from './sleep.ts';

type Dependencies = {
  storage: Storage;
  api: Pick<Api, 'chat' | 'compact'>;
  tabs: Pick<MultiTab, 'exclusive' | 'resetExclusive' | 'broadcast'>;
  changed: () => void;
  onDraftRestored?: (draft: string) => void;
  now?: () => Date;
  online?: () => boolean;
  descriptions?: () => boolean;
};

type SendOutcome = 'sent' | 'asleep' | 'invalid' | 'offline' | 'busy';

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
  return 'Mikiru is unavailable right now. Try again.';
}

export class Controller {
  state: Snapshot | null = null;
  pending: PendingMessage | null = null;
  sleepNotice: SleepNotice | null = null;
  sleepPokeCount = 0;
  loadingOlder = false;
  error = '';
  errorKind: 'none' | 'input' | 'request' | 'storage' = 'none';
  resetting = false;

  private readonly deps: Dependencies;
  private epoch = 0;
  private readonly now: () => Date;
  private readonly online: () => boolean;

  constructor(deps: Dependencies) {
    this.deps = deps;
    this.now = deps.now ?? (() => new Date());
    this.online = deps.online ?? (() => navigator.onLine);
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

  async initialize(): Promise<void> {
    const epoch = this.epoch;
    const state = await this.deps.storage.initialize(this.now().toISOString());
    if (epoch !== this.epoch) return;
    this.state = state;
    this.deps.changed();
  }

  async loadOlderTurns(): Promise<void> {
    if (!this.state || this.loadingOlder || !this.hasOlderTurns || this.resetting) return;
    const instanceId = this.state.meta.instanceId;
    const firstSeq = this.state.turns[0]!.seq;
    const epoch = this.epoch;
    this.loadingOlder = true;
    this.deps.changed();
    try {
      const older = await this.deps.storage.readOlderTurns(instanceId, firstSeq, LIMITS.OLDER_TURN_PAGE);
      if (epoch !== this.epoch || !this.state || this.state.meta.instanceId !== instanceId) return;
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

  private recordSleepAttempt(text: string, createdAt: string): boolean {
    this.sleepPokeCount += 1;
    if (this.sleepPokeCount >= LIMITS.SLEEP_WAKE_ATTEMPTS) {
      this.sleepPokeCount = 0;
      this.sleepNotice = null;
      return true;
    }
    this.sleepNotice = {
      id: crypto.randomUUID(),
      text,
      message: sleepStatusMessage(this.sleepPokeCount),
      attempt: this.sleepPokeCount,
      createdAt,
    };
    // Never silently discard the user's draft while Mikiru is asleep.
    this.deps.onDraftRestored?.(text);
    this.deps.changed();
    return false;
  }

  async send(text: string): Promise<SendOutcome> {
    if (!this.state || this.resetting || (this.pending && this.pending.status !== 'failed')) return 'busy';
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
    this.error = '';
    this.errorKind = 'none';

    const nowDate = this.now();
    const createdAt = nowDate.toISOString();
    const sleep = sleepState(this.state.meta.sleepSeed, nowDate, this.state.meta.awakeUntil);
    let wokenFromSleep = false;

    if (sleep.asleep) {
      const wokeNow = this.recordSleepAttempt(text, createdAt);
      if (!wokeNow) return 'asleep';
      wokenFromSleep = true;
    } else {
      this.sleepPokeCount = 0;
      this.sleepNotice = null;
    }

    const previousTurnMood = decayMood(this.state.mood, createdAt);
    this.pending = {
      localId: crypto.randomUUID(),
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
    this.pending.abortController.abort();
    this.pending = null;
    this.error = '';
    this.errorKind = 'none';
    this.deps.onDraftRestored?.(draft);
    this.deps.changed();
    return draft;
  }

  async retry(): Promise<void> {
    if (!this.pending || this.pending.status !== 'failed' || !this.online() || this.resetting) return;
    this.error = '';
    this.errorKind = 'none';
    this.pending.abortController = new AbortController();
    this.pending.status = 'waiting_for_lock';
    this.deps.changed();
    await this.process(this.pending);
  }

  private alive(pending: PendingMessage, epoch: number): boolean {
    return this.pending === pending && epoch === this.epoch && !pending.abortController.signal.aborted && !this.resetting;
  }

  private matchesInstance(base: Snapshot, pending: PendingMessage, epoch: number): boolean {
    if (!this.alive(pending, epoch)) return false;
    if (base.meta.instanceId !== pending.instanceId) {
      this.pending = null;
      this.state = base;
      return false;
    }
    return true;
  }

  private async process(pending: PendingMessage): Promise<void> {
    const epoch = this.epoch;
    let committing = false;
    try {
      await this.deps.tabs.exclusive(pending.abortController.signal, async () => {
        let base = await this.deps.storage.read();
        if (!this.matchesInstance(base, pending, epoch)) return;

        const staged = pending.stagedCompaction;
        const reuseCompaction = staged?.meta.instanceId === base.meta.instanceId && staged.meta.revision === base.meta.revision;
        if (reuseCompaction) base = staged;
        else delete pending.stagedCompaction;

        const lockNow = this.now();
        const lockSleep = sleepState(base.meta.sleepSeed, lockNow, base.meta.awakeUntil);
        if (!pending.wokenFromSleep && lockSleep.asleep) {
          this.pending = null;
          this.recordSleepAttempt(pending.text, pending.createdAt);
          return;
        }

        if (!reuseCompaction && needsCompaction(base, pending.text, lockNow.toISOString())) {
          pending.status = 'compacting';
          this.deps.changed();
          try {
            const plan = planCompaction(base, lockNow.toISOString());
            const result = await this.deps.api.compact(
              {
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
        const currentSleep = sleepState(base.meta.sleepSeed, now, base.meta.awakeUntil);
        if (!pending.wokenFromSleep && currentSleep.asleep) {
          this.pending = null;
          this.recordSleepAttempt(pending.text, pending.createdAt);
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
          },
          pending.abortController.signal,
        );
        if (!this.alive(pending, epoch)) return;
        committing = true;

        const commitNow = this.now();
        const commitIso = commitNow.toISOString();
        const naturalSleep = sleepState(base.meta.sleepSeed, commitNow, null);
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
        this.deps.tabs.broadcast({ type: 'commit' });
      });
    } catch (error) {
      if (!this.alive(pending, epoch)) return;
      pending.status = 'failed';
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
    if (notice.type === 'reset') {
      this.abort();
      this.state = null;
      this.deps.storage.close();
      this.deps.changed();
      return;
    }
    if (!this.resetting) {
      const epoch = this.epoch;
      try {
        const fresh = await this.deps.storage.read();
        if (epoch === this.epoch) {
          const earlier = this.state?.meta.instanceId === fresh.meta.instanceId
            ? this.state.turns.filter(t => t.seq < (fresh.turns[0]?.seq ?? 1))
            : [];
          this.state = earlier.length ? { ...fresh, turns: [...earlier, ...fresh.turns] } : fresh;
          this.deps.changed();
        }
      } catch {
        /* reset may have removed this database */
      }
    }
  }

  async reset(): Promise<void> {
    this.resetting = true;
    this.abort();
    this.state = null;
    this.deps.changed();
    try {
      await this.deps.tabs.resetExclusive(async () => {
        this.deps.tabs.broadcast({ type: 'reset' });
        await this.deps.storage.reset();
        await this.initialize();
        this.deps.tabs.broadcast({ type: 'commit' });
      });
    } catch {
      this.error = 'Local storage is unavailable. Close other Mikiru tabs and try again.';
      this.errorKind = 'storage';
    } finally {
      this.resetting = false;
      this.deps.changed();
    }
  }
}
