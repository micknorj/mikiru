import { z } from 'zod';
import type { CompletionInput, Provider } from '../provider.ts';
import { PROVIDER_CONTEXT, supportsReasoningEffort, type ModelConfig } from '../config.ts';
import { estimateTokens } from '../../shared/context.ts';
import { Failure } from '../errors.ts';
import { LIMITS } from '../../shared/config.ts';
import { readBoundedText } from '../../shared/http.ts';

const completionSchema = z.object({
  choices: z.array(z.object({
    message: z.object({ content: z.string().min(1), refusal: z.string().nullable().optional() }),
    finish_reason: z.literal('stop'),
  })).length(1),
  usage: z.object({
    prompt_tokens: z.number().int().nonnegative(),
    completion_tokens: z.number().int().nonnegative(),
  }).optional(),
});

export function parseRetryAfterSeconds(headers: Headers, nowMs = Date.now()): number | undefined {
  const retryAfter = headers.get('retry-after')?.trim();
  if (retryAfter) {
    if (/^\d+(?:\.\d+)?$/.test(retryAfter)) {
      const secs = Math.ceil(Number(retryAfter));
      if (secs >= 1) return Math.min(86_400, secs);
    }
    const dateMs = Date.parse(retryAfter);
    if (Number.isFinite(dateMs)) {
      const secs = Math.ceil((dateMs - nowMs) / 1_000);
      if (secs >= 1) return Math.min(86_400, secs);
    }
  }
  for (const name of ['x-ratelimit-reset-requests', 'x-ratelimit-reset-tokens']) {
    const raw = headers.get(name)?.trim();
    if (!raw) continue;
    let totalMs = 0;
    let matched = false;
    for (const m of raw.matchAll(/(\d+(?:\.\d+)?)(ms|s|m|h)/gi)) {
      matched = true;
      const val = Number(m[1]);
      const unit = m[2]!.toLowerCase();
      if (unit === 'ms') totalMs += val;
      else if (unit === 's') totalMs += val * 1_000;
      else if (unit === 'm') totalMs += val * 60_000;
      else if (unit === 'h') totalMs += val * 3_600_000;
    }
    if (matched && totalMs > 0) return Math.min(86_400, Math.max(1, Math.ceil(totalMs / 1_000)));
  }
  return undefined;
}

export class GroqProvider implements Provider {
  private readonly key: () => Promise<string>;
  readonly settings: ModelConfig;
  private readonly fetcher: typeof fetch;

  constructor(
    key: () => Promise<string>,
    settings: ModelConfig,
    fetcher: typeof fetch = globalThis.fetch.bind(globalThis),
  ) {
    this.key = key;
    this.settings = settings;
    this.fetcher = fetcher;
  }

  async complete(input: CompletionInput) {
    input.signal.throwIfAborted();
    const compacting = input.kind === 'state';
    const model = compacting ? this.settings.stateModel : this.settings.dialogueModel;
    const outputTokens = compacting
      ? this.settings.stateTokens
      : input.descriptions
        ? this.settings.dialogueDescriptionsTokens
        : this.settings.dialogueTokens;

    if (estimateTokens({ messages: input.messages, schema: input.schema }) + outputTokens + PROVIDER_CONTEXT.safetyReserve > PROVIDER_CONTEXT.hardMax) {
      throw new Failure('CONTEXT_LIMIT', 413);
    }
    const key = await this.key();
    input.signal.throwIfAborted();
    if (!key || key.length > 4096) throw new Failure('MODEL_UNAVAILABLE', 503);

    const payload: Record<string, unknown> = {
      model,
      messages: input.messages,
      temperature: this.settings.temperature,
      top_p: this.settings.topP,
      max_completion_tokens: outputTokens,
      stream: false,
      response_format: {
        type: 'json_schema',
        json_schema: { name: compacting ? 'mikiru_state' : 'mikiru_turn', strict: true, schema: input.schema },
      },
    };
    if (supportsReasoningEffort(model)) {
      payload.reasoning_effort = this.settings.reasoningEffort ?? 'none';
    }

    let response: Response;
    try {
      response = await this.fetcher('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        signal: input.signal,
        body: JSON.stringify(payload),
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

    if (!response.ok) {
      const retryAfterSeconds = response.status === 429 ? parseRetryAfterSeconds(response.headers) : undefined;
      void response.body?.cancel().catch(() => {});
      if (response.status === 429) throw new Failure('RATE_LIMITED', 429, retryAfterSeconds);
      if (response.status === 408 || response.status === 504) throw new Failure('TIMEOUT', 504);
      throw new Failure('MODEL_UNAVAILABLE', 503);
    }

    try {
      const parsed = completionSchema.parse(JSON.parse(await readBoundedText(response, LIMITS.MODEL_BYTES, input.signal)));
      const choice = parsed.choices[0]!;
      if (choice.message.refusal) throw new Error('REFUSAL');
      input.signal.throwIfAborted();
      return {
        text: choice.message.content,
        provider: 'groq' as const,
        ...(parsed.usage ? { usage: { promptTokens: parsed.usage.prompt_tokens, completionTokens: parsed.usage.completion_tokens } } : {}),
      };
    } catch (error) {
      if (input.signal.aborted) {
        if (input.signal.reason instanceof DOMException && input.signal.reason.name === 'TimeoutError') {
          throw new Failure('TIMEOUT', 504);
        }
        throw input.signal.reason ?? error;
      }
      throw new Failure(error instanceof TypeError ? 'MODEL_UNAVAILABLE' : 'MODEL_INVALID_OUTPUT', error instanceof TypeError ? 503 : 502);
    }
  }
}
