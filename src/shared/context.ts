import { LIMITS } from './config.ts';
import type { CommittedTurn, MemoryItem, MemoryOperation, MoodState, RelationshipState, Snapshot, StructuredMemory } from './contracts.ts';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8');

// Fast byte/UTF-8 estimator with explicit JSON-escape and framing headroom.
// Deliberately conservative for byte-level BPE tokenizers without bundling a tokenizer.
export const FRAMING_HEADROOM = 1_024;
export const INPUT_DATA_BUDGET = LIMITS.INPUT_DATA_HARD_MAX;

const utf8Bytes = (text: string): number => encoder.encode(text).byteLength;

export const estimateTokens = (value: unknown): number => {
  if (typeof value === 'string') return encoder.encode(value).byteLength;
  return encoder.encode(JSON.stringify(value)).byteLength;
};

type DraftValidation =
  | { ok: true }
  | { ok: false; reason: 'empty' | 'too_long_chars' | 'too_long_bytes' };

export function validateUserDraft(text: string): DraftValidation {
  if (!text.trim()) return { ok: false, reason: 'empty' };
  if (text.length > LIMITS.USER_CHARS) return { ok: false, reason: 'too_long_chars' };
  if (utf8Bytes(text) > LIMITS.USER_BYTES) return { ok: false, reason: 'too_long_bytes' };
  return { ok: true };
}

export function workingMemory(memory: StructuredMemory): StructuredMemory {
  return { version: 1, items: memory.items.filter(i => i.status === 'active') };
}

export function conversationText(turns: CommittedTurn[], assistantKey = 'mikiru') {
  return turns.map(t => ({ user: t.user.text, [assistantKey]: t.assistant.text }));
}

const memoryColumns = ['id', 'category', 'text', 'importance', 'confidence', 'sensitivity', 'firstSeenAt', 'lastUpdatedAt', 'lastRelevantAt', 'repetitionCount', 'status'] as const;
const datedColumns = new Set<string>(['firstSeenAt', 'lastUpdatedAt', 'lastRelevantAt']);
export const usesMemoryTable = (memory: StructuredMemory) => memory.items.length >= 3;

// Lossless provider representation: shared field names/dates appear once.
// IDs are local to this request; the backend restores canonical IDs before validation.
export function inferenceMemory(memory: StructuredMemory) {
  if (!usesMemoryTable(memory)) return memory;
  const dates: string[] = [];
  const dateIds = new Map<string, number>();
  const rows = memory.items.map((item, index) => memoryColumns.map(key => {
    const value = item[key];
    if (key === 'id') return `m${index}`;
    if (datedColumns.has(key) && typeof value === 'string') {
      if (!dateIds.has(value)) { dateIds.set(value, dates.length); dates.push(value); }
      return dateIds.get(value)!;
    }
    return value;
  }));
  return { version: memory.version, columns: memoryColumns, dates, rows };
}

export function restoreMemoryReferences(ops: MemoryOperation[], memory: StructuredMemory): MemoryOperation[] {
  if (!usesMemoryTable(memory)) return ops;
  const ids = new Map(memory.items.map((item, index) => [`m${index}`, item.id]));
  const restore = (id: string) => {
    const real = ids.get(id);
    if (!real) throw new Error('INVALID_MEMORY_REFERENCE');
    return real;
  };
  return ops.map(op => op.op === 'upsert'
    ? { ...op, item: { ...op.item, id: op.item.id === null ? null : restore(op.item.id) } }
    : { ...op, id: restore(op.id) });
}

const IMPORTANCE_SCORE: Record<MemoryItem['importance'], number> = {
  high: 60,
  medium: 30,
  low: 10,
};

const CATEGORY_SCORE: Record<MemoryItem['category'], number> = {
  importantHistory: 10,
  relationshipHistory: 10,
  unfinishedTopic: 6,
  'user.person': 4,
  'user.fact': 4,
  sharedEvent: 3,
  'user.preference': 2,
};

function scoreMemoryItem(item: MemoryItem, nowMs: number): number {
  const refTime = Date.parse(item.lastRelevantAt ?? item.lastUpdatedAt);
  const ageDays = Number.isFinite(refTime) ? Math.max(0, (nowMs - refTime) / 86_400_000) : 365;
  const recency = 20 * Math.exp(-ageDays / 30);
  const repetition = Math.min(15, Math.log2(item.repetitionCount + 1) * 5);
  return IMPORTANCE_SCORE[item.importance] + CATEGORY_SCORE[item.category] + item.confidence * 15 + repetition + recency;
}

/**
 * Deterministically selects the highest-priority active working memories that fit
 * within the byte-estimated prompt budget. Never mutates stored IndexedDB memory.
 */
export function selectWorkingMemory(
  memory: StructuredMemory,
  budgetBytes: number = LIMITS.MEMORY_CONTEXT_BUDGET,
  nowIso?: string,
): StructuredMemory {
  const active = workingMemory(memory);
  if (!active.items.length || budgetBytes <= 0) return { version: 1, items: [] };
  if (estimateTokens(inferenceMemory(active)) <= budgetBytes) return active;

  const nowMs = nowIso ? Date.parse(nowIso) : Math.max(
    0,
    ...active.items.map(i => Date.parse(i.lastRelevantAt ?? i.lastUpdatedAt) || 0),
  );

  const ranked = active.items
    .map((item, originalIndex) => ({ item, originalIndex, score: scoreMemoryItem(item, nowMs) }))
    .sort((a, b) =>
      b.score - a.score ||
      Date.parse(b.item.lastUpdatedAt) - Date.parse(a.item.lastUpdatedAt) ||
      a.item.id.localeCompare(b.item.id),
    );

  const chosen: Array<{ item: MemoryItem; originalIndex: number }> = [];
  for (const entry of ranked) {
    const candidateItems = [...chosen, entry]
      .sort((a, b) => a.originalIndex - b.originalIndex)
      .map(e => e.item);
    if (estimateTokens(inferenceMemory({ version: 1, items: candidateItems })) <= budgetBytes) {
      chosen.push(entry);
    }
  }
  chosen.sort((a, b) => a.originalIndex - b.originalIndex);
  return { version: 1, items: chosen.map(e => e.item) };
}

function estimateTurnPayload(
  relationship: RelationshipState,
  mood: MoodState,
  memory: StructuredMemory,
  turns: CommittedTurn[],
  userText: string,
): number {
  return estimateTokens({
    relationship,
    mood,
    memory: inferenceMemory(memory),
    recentConversation: conversationText(turns),
    userText,
  }) + FRAMING_HEADROOM;
}

function uncompactedTurns(state: Snapshot): CommittedTurn[] {
  return state.turns.filter(t => t.seq > state.meta.compactedThroughSeq);
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  const encoded = encoder.encode(text);
  if (encoded.byteLength <= maxBytes) return text;
  const suffix = '…';
  const suffixBytes = encoder.encode(suffix).byteLength;
  const limit = Math.max(1, maxBytes - suffixBytes);
  let end = limit;
  // Back off from UTF-8 continuation bytes (10xxxxxx) so we never split a codepoint.
  while (end > 0 && (encoded[end]! & 0xc0) === 0x80) end--;
  if (end === 0) return suffix;
  return decoder.decode(encoded.subarray(0, end)) + suffix;
}

function fitSingleCompactionTurn(turn: CommittedTurn, maxBytes: number): CommittedTurn {
  if (estimateTokens(conversationText([turn])) <= maxBytes) return turn;
  // Keep turn metadata intact; proportionally trim historical copy for compaction input only.
  const perSide = Math.max(256, Math.floor((maxBytes - 128) / 2));
  let userText = truncateUtf8(turn.user.text, perSide);
  let assistantText = truncateUtf8(turn.assistant.text, perSide);
  let candidate: CommittedTurn = {
    ...turn,
    user: { ...turn.user, text: userText },
    assistant: { ...turn.assistant, text: assistantText },
  };
  // Account for JSON escaping expansion if the text contains many quotes/backslashes/newlines.
  let shrink = perSide;
  while (estimateTokens(conversationText([candidate])) > maxBytes && shrink > 64) {
    shrink = Math.floor(shrink * 0.75);
    userText = truncateUtf8(turn.user.text, shrink);
    assistantText = truncateUtf8(turn.assistant.text, shrink);
    candidate = {
      ...turn,
      user: { ...turn.user, text: userText },
      assistant: { ...turn.assistant, text: assistantText },
    };
  }
  return candidate;
}

export function needsCompaction(state: Snapshot, userText: string, nowIso?: string): boolean {
  const raw = uncompactedTurns(state);
  if (!raw.length) return false;
  const mem = selectWorkingMemory(state.memory, LIMITS.MEMORY_CONTEXT_BUDGET, nowIso);
  return estimateTurnPayload(state.relationship, state.mood, mem, raw, userText) >= LIMITS.COMPACTION_TRIGGER ||
    raw.length >= LIMITS.MAX_RECENT_TURNS - 8;
}

type CompactionPlan = {
  memory: StructuredMemory;
  turns: CommittedTurn[];
  throughSeq: number;
};

/**
 * Guarantees forward progress whenever uncompacted turns exist: never returns 0 turns
 * or deadlocks on an oversized oldest turn or dense working memory.
 */
export function planCompaction(state: Snapshot, nowIso?: string): CompactionPlan {
  const raw = uncompactedTurns(state);
  if (!raw.length) throw new Error('CONTEXT_LIMIT');

  const maxMemoryBudget = Math.min(LIMITS.MEMORY_CONTEXT_BUDGET, Math.floor((INPUT_DATA_BUDGET - FRAMING_HEADROOM) * 0.45));
  const memory = selectWorkingMemory(state.memory, maxMemoryBudget, nowIso);
  const memoryCost = estimateTokens(inferenceMemory(memory)) + FRAMING_HEADROOM;
  const softTarget = Math.min(LIMITS.CONTEXT_TARGET, INPUT_DATA_BUDGET);
  const hardTurnBudget = Math.max(512, INPUT_DATA_BUDGET - memoryCost);

  // Preserve the two most recent turns when older turns can be compacted.
  const candidates = raw.length > 2 ? raw.slice(0, -2) : raw.slice(0, 1);
  const chosen: CommittedTurn[] = [];
  for (const turn of candidates) {
    if (chosen.length >= LIMITS.MAX_RECENT_TURNS) break;
    const nextCost = memoryCost + estimateTokens(conversationText([...chosen, turn]));
    if (nextCost > softTarget) break;
    chosen.push(turn);
  }

  if (!chosen.length) {
    // Guaranteed minimum single-turn compaction progress (Deadlock 2 fix).
    chosen.push(fitSingleCompactionTurn(candidates[0]!, hardTurnBudget));
  }

  return { memory, turns: chosen, throughSeq: chosen.at(-1)!.seq };
}

export function compactionRange(state: Snapshot, nowIso?: string): CommittedTurn[] {
  return planCompaction(state, nowIso).turns;
}

type TurnContextPlan = {
  memory: StructuredMemory;
  recentTurns: CommittedTurn[];
};

/**
 * Plans the active working memory and recent turns for a chat request so dense memory
 * or large recent turns never deadlock the conversation.
 */
export function planTurnContext(state: Snapshot, userText: string, nowIso?: string): TurnContextPlan {
  const draft = validateUserDraft(userText);
  if (!draft.ok) throw new Error('CONTEXT_LIMIT');

  const baseOverhead = estimateTokens({
    relationship: state.relationship,
    mood: state.mood,
    userText,
  }) + FRAMING_HEADROOM;

  if (baseOverhead > INPUT_DATA_BUDGET) throw new Error('CONTEXT_LIMIT');

  const remainingForMemoryAndTurns = INPUT_DATA_BUDGET - baseOverhead;
  const memoryBudget = Math.min(LIMITS.MEMORY_CONTEXT_BUDGET, Math.floor(remainingForMemoryAndTurns * 0.65));
  const memory = selectWorkingMemory(state.memory, memoryBudget, nowIso);

  const raw = uncompactedTurns(state);
  const capped = raw.length > LIMITS.MAX_RECENT_TURNS ? raw.slice(-LIMITS.MAX_RECENT_TURNS) : raw;

  // Keep the most recent turns that fit safely within INPUT_DATA_BUDGET.
  let start = 0;
  while (start < capped.length && estimateTurnPayload(state.relationship, state.mood, memory, capped.slice(start), userText) > INPUT_DATA_BUDGET) {
    start++;
  }
  const recentTurns = capped.slice(start);

  if (estimateTurnPayload(state.relationship, state.mood, memory, recentTurns, userText) > INPUT_DATA_BUDGET) {
    // Re-budget memory against exact remaining space if JSON overhead pushed over budget.
    const exactMemoryBudget = Math.max(0, INPUT_DATA_BUDGET - estimateTurnPayload(state.relationship, state.mood, { version: 1, items: [] }, [], userText));
    const tighterMemory = selectWorkingMemory(state.memory, exactMemoryBudget, nowIso);
    if (estimateTurnPayload(state.relationship, state.mood, tighterMemory, [], userText) > INPUT_DATA_BUDGET) {
      throw new Error('CONTEXT_LIMIT');
    }
    return { memory: tighterMemory, recentTurns: [] };
  }

  return { memory, recentTurns };
}

export function recentContext(state: Snapshot, userText: string, nowIso?: string): CommittedTurn[] {
  return planTurnContext(state, userText, nowIso).recentTurns;
}
