import { compactEnvelopeSchema, turnEnvelopeSchema } from '../../shared/contracts.ts';
import type { CompletionInput, Provider } from '../provider.ts';
import type { ModelConfig } from '../config.ts';
import { Failure } from '../errors.ts';
import { LIMITS } from '../../shared/config.ts';

export interface WorkersAiBinding {
  run(model: string, input: Record<string, unknown>): Promise<unknown>;
}

const ZERO_MOOD = {
  positive: 0,
  irritation: 0,
  sadness: 0,
  embarrassment: 0,
  concern: 0,
  jealousy: 0,
  suspicion: 0,
} as const;

const ZERO_RELATIONSHIP = {
  familiarity: 0,
  trust: 0,
  closeness: 0,
  significance: 'routine' as const,
};

function stripFences(text: string): string {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  return fenced ? fenced[1]!.trim() : trimmed;
}

function extractBalancedObject(text: string): string | null {
  const start = text.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

function parseForgivingObject(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const container = raw as Record<string, unknown>;
    if ('response' in container) return parseForgivingObject(container.response);
    if (Array.isArray(container.choices) && container.choices.length > 0) {
      const first = container.choices[0] as { message?: { content?: unknown } } | undefined;
      if (first?.message?.content !== undefined) return parseForgivingObject(first.message.content);
    }
    return container;
  }
  if (typeof raw !== 'string') throw new Error('NON_OBJECT');
  if (new TextEncoder().encode(raw).byteLength > LIMITS.MODEL_BYTES) throw new Error('SIZE');
  const candidate = stripFences(raw);
  const attempts = [candidate];
  const extracted = extractBalancedObject(candidate);
  if (extracted && extracted !== candidate) attempts.push(extracted);
  for (const snippet of attempts) {
    try {
      const parsed: unknown = JSON.parse(snippet);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      // Try removing trailing commas before closing brackets/braces.
      try {
        const cleaned = snippet.replace(/,\s*([}\]])/g, '$1');
        const parsed: unknown = JSON.parse(cleaned);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
      } catch {
        // continue
      }
    }
  }
  throw new Error('UNPARSEABLE_JSON');
}

function toFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

/**
 * Forgiving JSON normalization for Workers AI fallback outputs.
 * Repairs minor wrapper/formatting quirks (fenced JSON, trailing commas, stringified
 * numbers, omitted zero-delta fields) while failing closed if the output cannot satisfy
 * the strict turn/compaction schema.
 */
export function repairWorkersAiJson(raw: unknown, kind: 'turn' | 'state'): string {
  const obj = parseForgivingObject(raw);
  if (kind === 'state') {
    const normalized = { memoryOps: Array.isArray(obj.memoryOps) ? obj.memoryOps : [] };
    const validated = compactEnvelopeSchema.parse(normalized);
    return JSON.stringify(validated);
  }

  const moodRaw = obj.moodDelta && typeof obj.moodDelta === 'object' && !Array.isArray(obj.moodDelta)
    ? (obj.moodDelta as Record<string, unknown>)
    : {};
  const moodDelta: Record<string, number> = {};
  for (const key of Object.keys(ZERO_MOOD)) {
    const n = toFiniteNumber(moodRaw[key]);
    moodDelta[key] = n ?? 0;
  }
  // Reject unknown mood keys (e.g. tiredness) rather than silently hiding hallucinated channels.
  for (const key of Object.keys(moodRaw)) {
    if (!(key in ZERO_MOOD)) throw new Error('UNKNOWN_MOOD_KEY');
  }

  const relRaw = obj.relationshipDelta && typeof obj.relationshipDelta === 'object' && !Array.isArray(obj.relationshipDelta)
    ? (obj.relationshipDelta as Record<string, unknown>)
    : {};
  for (const key of Object.keys(relRaw)) {
    if (!['familiarity', 'trust', 'closeness', 'significance'].includes(key)) throw new Error('UNKNOWN_REL_KEY');
  }
  const relationshipDelta = {
    familiarity: toFiniteNumber(relRaw.familiarity) ?? ZERO_RELATIONSHIP.familiarity,
    trust: toFiniteNumber(relRaw.trust) ?? ZERO_RELATIONSHIP.trust,
    closeness: toFiniteNumber(relRaw.closeness) ?? ZERO_RELATIONSHIP.closeness,
    significance: typeof relRaw.significance === 'string' ? relRaw.significance : ZERO_RELATIONSHIP.significance,
  };

  const normalized = {
    reply: obj.reply,
    memoryOps: obj.memoryOps === undefined ? [] : obj.memoryOps,
    relationshipDelta,
    moodDelta,
  };
  const validated = turnEnvelopeSchema.parse(normalized);
  return JSON.stringify(validated);
}

export class WorkersAiProvider implements Provider {
  private readonly ai: WorkersAiBinding;
  readonly settings: ModelConfig;

  constructor(ai: WorkersAiBinding, settings: ModelConfig) {
    this.ai = ai;
    this.settings = settings;
  }

  async complete(input: CompletionInput) {
    input.signal.throwIfAborted();
    const compacting = input.kind === 'state';
    const model = compacting ? this.settings.workersAiStateModel : this.settings.workersAiDialogueModel;
    const maxTokens = compacting
      ? this.settings.stateTokens
      : input.descriptions
        ? this.settings.dialogueDescriptionsTokens
        : this.settings.dialogueTokens;

    let raw: unknown;
    try {
      const runPromise = this.ai.run(model, {
        messages: input.messages,
        temperature: this.settings.temperature,
        top_p: this.settings.topP,
        max_tokens: maxTokens,
        response_format: { type: 'json_schema', json_schema: input.schema },
      });
      raw = await new Promise<unknown>((resolve, reject) => {
        const onAbort = () => reject(input.signal.reason ?? new DOMException('Aborted', 'AbortError'));
        if (input.signal.aborted) { onAbort(); return; }
        input.signal.addEventListener('abort', onAbort, { once: true });
        runPromise.then(
          value => { input.signal.removeEventListener('abort', onAbort); resolve(value); },
          err => { input.signal.removeEventListener('abort', onAbort); reject(err); },
        );
      });
    } catch (error) {
      if (input.signal.aborted) {
        if (input.signal.reason instanceof DOMException && input.signal.reason.name === 'TimeoutError') {
          throw new Failure('TIMEOUT', 504);
        }
        throw input.signal.reason ?? error;
      }
      throw new Failure('MODEL_UNAVAILABLE', 503);
    }

    input.signal.throwIfAborted();
    try {
      const text = repairWorkersAiJson(raw, input.kind);
      return { text, provider: 'workers-ai' as const };
    } catch {
      throw new Failure('MODEL_INVALID_OUTPUT', 502);
    }
  }
}
