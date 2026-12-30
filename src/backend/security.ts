import { Failure } from './errors.ts';

export const TURNSTILE_VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
export const TURNSTILE_HEADER = 'x-turnstile-token';
const MAX_TOKEN_LENGTH = 2_048;

export interface TurnstileVerifier {
  verify(token: string | null, remoteIp: string | null, signal: AbortSignal): Promise<void>;
}

export function createTurnstileVerifier(options: {
  secret: string;
  expectedHostname?: string;
  fetcher?: typeof fetch;
}): TurnstileVerifier {
  const fetcher = options.fetcher ?? globalThis.fetch.bind(globalThis);
  return {
    async verify(token, remoteIp, signal) {
      signal.throwIfAborted();
      if (!token || token.length > MAX_TOKEN_LENGTH || /[\r\n]/.test(token)) {
        throw new Failure('TURNSTILE_FAILED', 403);
      }
      const body = new URLSearchParams({ secret: options.secret, response: token });
      if (remoteIp) body.set('remoteip', remoteIp);
      let response: Response;
      try {
        response = await fetcher(TURNSTILE_VERIFY_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: body.toString(),
          signal,
        });
      } catch (error) {
        signal.throwIfAborted();
        throw new Failure('TURNSTILE_FAILED', 403);
      }
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        throw new Failure('TURNSTILE_FAILED', 403);
      }
      let data: unknown;
      try {
        data = await response.json();
      } catch {
        throw new Failure('TURNSTILE_FAILED', 403);
      }
      if (!data || typeof data !== 'object') throw new Failure('TURNSTILE_FAILED', 403);
      const record = data as { success?: unknown; hostname?: unknown };
      if (record.success !== true) throw new Failure('TURNSTILE_FAILED', 403);
      if (
        options.expectedHostname &&
        typeof record.hostname === 'string' &&
        record.hostname.length > 0 &&
        record.hostname.toLowerCase() !== options.expectedHostname.toLowerCase()
      ) {
        throw new Failure('TURNSTILE_FAILED', 403);
      }
    },
  };
}

/**
 * Lightweight per-IP sliding-window rate limiter and concurrency guard.
 * Zero external storage/paid tiers; bounded in-memory isolate table.
 */
export class RateConcurrencyGuard {
  private readonly maxPerWindow: number;
  private readonly windowMs: number;
  private readonly maxConcurrent: number;
  private readonly maxTrackedIps: number;
  private readonly now: () => number;
  private readonly hits = new Map<string, number[]>();
  private readonly active = new Map<string, number>();

  constructor(options: {
    maxPerWindow?: number;
    windowMs?: number;
    maxConcurrent?: number;
    maxTrackedIps?: number;
    now?: () => number;
  } = {}) {
    this.maxPerWindow = options.maxPerWindow ?? 20;
    this.windowMs = options.windowMs ?? 60_000;
    this.maxConcurrent = options.maxConcurrent ?? 2;
    this.maxTrackedIps = options.maxTrackedIps ?? 2_048;
    this.now = options.now ?? (() => Date.now());
  }

  private prune(nowMs: number): void {
    const cutoff = nowMs - this.windowMs;
    for (const [ip, timestamps] of this.hits) {
      const kept = timestamps.filter(t => t > cutoff);
      if (kept.length) this.hits.set(ip, kept);
      else this.hits.delete(ip);
    }
    while (this.hits.size >= this.maxTrackedIps) {
      const oldestKey = this.hits.keys().next().value;
      if (oldestKey === undefined) break;
      this.hits.delete(oldestKey);
    }
  }

  acquire(ip: string): () => void {
    const nowMs = this.now();
    const key = ip || 'unknown';
    const currentActive = this.active.get(key) ?? 0;
    if (currentActive >= this.maxConcurrent) {
      throw new Failure('RATE_LIMITED', 429, 2);
    }

    if (this.hits.size >= this.maxTrackedIps && !this.hits.has(key)) {
      this.prune(nowMs);
    }
    const cutoff = nowMs - this.windowMs;
    const recent = (this.hits.get(key) ?? []).filter(t => t > cutoff);
    if (recent.length >= this.maxPerWindow) {
      const retryAfterSeconds = Math.max(1, Math.ceil((recent[0]! + this.windowMs - nowMs) / 1_000));
      this.hits.set(key, recent);
      throw new Failure('RATE_LIMITED', 429, retryAfterSeconds);
    }

    recent.push(nowMs);
    this.hits.set(key, recent);
    this.active.set(key, currentActive + 1);

    let released = false;
    return () => {
      if (released) return;
      released = true;
      const count = (this.active.get(key) ?? 1) - 1;
      if (count <= 0) this.active.delete(key);
      else this.active.set(key, count);
    };
  }
}
