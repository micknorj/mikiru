import { z } from 'zod';
import { DEFAULT_CHARACTER_ID, type CharacterId } from '../shared/characters.ts';
import {
  apiErrorSchema, chatResponseSchema, compactResponseSchema,
  type ChatRequest, type CompactRequest, type ErrorCode,
} from '../shared/contracts.ts';
import { LIMITS } from '../shared/config.ts';
import { readBoundedText } from '../shared/http.ts';
import { TurnstileBlockedError, TurnstileChallengeError } from './turnstile.ts';

type ApiFailureCode = ErrorCode | 'NETWORK_ERROR' | 'TIMEOUT' | 'TURNSTILE_BLOCKED';

export class ApiFailure extends Error {
  readonly code: ApiFailureCode;
  readonly retryAfterSeconds: number | undefined;

  constructor(code: ApiFailureCode, retryAfterSeconds?: number) {
    super(code);
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export function apiBase(value = import.meta.env?.VITE_API_BASE_URL ?? (import.meta.env?.DEV ? 'http://127.0.0.1:8787/' : '')): URL | null {
  if (!value) return null;
  const url = new URL(value);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname)))
  ) {
    throw new Error('INVALID_API_URL');
  }
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  return url;
}

export function characterArtUrl(
  base: URL | null,
  size: 'sm' | 'md' | 'lg' = 'md',
  characterId: CharacterId = DEFAULT_CHARACTER_ID,
): string | undefined {
  if (!base) return undefined;
  const url = new URL(`api/art/${characterId}`, base);
  url.searchParams.set('size', size);
  return url.href;
}

export function sceneArtUrl(base: URL | null, name: string): string | undefined {
  if (!base || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(name)) return undefined;
  return new URL(`api/art/scene/${name}`, base).href;
}

function parseHeaderRetryAfter(response: Response): number | undefined {
  const raw = response.headers.get('retry-after')?.trim();
  if (!raw || !/^\d+$/.test(raw)) return undefined;
  const secs = Number(raw);
  return secs >= 1 && secs <= 86_400 ? secs : undefined;
}

type TurnstileTokenProvider = (signal: AbortSignal) => Promise<string | null>;

export class Api {
  readonly base: URL | null;
  private readonly fetcher: typeof fetch;
  private readonly timeoutMs: number;
  private readonly getTurnstileToken: TurnstileTokenProvider | undefined;

  constructor(
    base: URL | null = apiBase(),
    fetcher: typeof fetch = globalThis.fetch.bind(globalThis),
    timeoutMs: number = LIMITS.API_TIMEOUT_MS,
    getTurnstileToken?: TurnstileTokenProvider,
  ) {
    this.base = base;
    this.fetcher = fetcher;
    this.timeoutMs = timeoutMs;
    this.getTurnstileToken = getTurnstileToken;
  }

  private async call<T>(route: string, schema: z.ZodType<T>, body: unknown, signal: AbortSignal): Promise<T> {
    if (!this.base) throw new ApiFailure('MODEL_UNAVAILABLE');
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const combined = AbortSignal.any([signal, timeout]);
    try {
      const headers: Record<string, string> = {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      };
      if (this.getTurnstileToken) {
        try {
          const token = await this.getTurnstileToken(combined);
          if (token) headers['X-Turnstile-Token'] = token;
        } catch (error) {
          signal.throwIfAborted();
          if (timeout.aborted) throw new ApiFailure('TIMEOUT');
          if (error instanceof ApiFailure) throw error;
          if (error instanceof TurnstileChallengeError) throw new ApiFailure('TURNSTILE_FAILED');
          if (error instanceof TurnstileBlockedError) throw new ApiFailure('TURNSTILE_BLOCKED');
          throw new ApiFailure('TURNSTILE_BLOCKED');
        }
      }

      const response = await this.fetcher(new URL(`api/${route}`, this.base), {
        method: 'POST',
        headers,
        credentials: 'omit',
        cache: 'no-store',
        body: JSON.stringify(body),
        signal: combined,
      });

      // The 429 status is authoritative. Never stall on an intermediary's broken body.
      if (response.status === 429) {
        const retryAfter = parseHeaderRetryAfter(response);
        void response.body?.cancel().catch(() => {});
        combined.throwIfAborted();
        throw new ApiFailure('RATE_LIMITED', retryAfter);
      }

      let data: unknown;
      try {
        data = JSON.parse(await readBoundedText(response, LIMITS.BODY_BYTES, combined));
      } catch (error) {
        combined.throwIfAborted();
        if (response.status === 504) throw new ApiFailure('TIMEOUT');
        if (!response.ok) throw new ApiFailure('MODEL_UNAVAILABLE');
        if (error instanceof TypeError) throw new ApiFailure('NETWORK_ERROR');
        throw new ApiFailure('MODEL_INVALID_OUTPUT');
      }
      combined.throwIfAborted();

      if (!response.ok) {
        const parsed = apiErrorSchema.safeParse(data);
        if (parsed.success) {
          throw new ApiFailure(parsed.data.error.code, parsed.data.error.retryAfterSeconds ?? parseHeaderRetryAfter(response));
        }
        if (response.status === 504) throw new ApiFailure('TIMEOUT');
        throw new ApiFailure('MODEL_UNAVAILABLE');
      }

      const parsed = schema.safeParse(data);
      if (!parsed.success) throw new ApiFailure('MODEL_INVALID_OUTPUT');
      return parsed.data;
    } catch (error) {
      // Owner cancellation (reset, Stop button, page close) never creates a retryable failure.
      signal.throwIfAborted();
      if (timeout.aborted) throw new ApiFailure('TIMEOUT');
      if (error instanceof ApiFailure) throw error;
      throw new ApiFailure('NETWORK_ERROR');
    }
  }

  chat(request: ChatRequest, signal: AbortSignal) {
    return this.call('chat', chatResponseSchema, request, signal);
  }

  compact(request: CompactRequest, signal: AbortSignal) {
    return this.call('compact', compactResponseSchema, request, signal);
  }
}
