import type { Completion, CompletionInput, Provider } from '../provider.ts';
import { Failure } from '../errors.ts';

const FALLBACK_CODES = new Set(['RATE_LIMITED', 'MODEL_UNAVAILABLE', 'TIMEOUT']);

/**
 * Sequential primary-then-fallback provider: invokes the free fallback ONLY when
 * the primary provider fails with rate-limit, outage, or timeout. Never runs in parallel.
 */
export class FallbackProvider implements Provider {
  private readonly primary: Provider;
  private readonly fallback: Provider;

  constructor(primary: Provider, fallback: Provider) {
    this.primary = primary;
    this.fallback = fallback;
  }

  async complete(input: CompletionInput): Promise<Completion> {
    try {
      return await this.primary.complete(input);
    } catch (primaryError) {
      if (input.signal.aborted) throw primaryError;
      const shouldFallback = primaryError instanceof Failure && FALLBACK_CODES.has(primaryError.code);
      if (!shouldFallback) throw primaryError;
      try {
        return await this.fallback.complete(input);
      } catch (fallbackError) {
        if (input.signal.aborted) throw fallbackError;
        // Preserve upstream rate-limit cooldown metadata when fallback is also unavailable.
        if (primaryError instanceof Failure && primaryError.code === 'RATE_LIMITED' &&
            fallbackError instanceof Failure && fallbackError.code === 'MODEL_UNAVAILABLE') {
          throw primaryError;
        }
        throw fallbackError;
      }
    }
  }
}
