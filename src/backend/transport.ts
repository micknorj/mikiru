import { isCharacterId, type CharacterId } from '../shared/characters.ts';
import { Core } from './core.ts';
import { Failure } from './errors.ts';
import { REQUEST_TIMEOUT_MS } from './config.ts';
import { SCENE_ART_NAME, type CharacterArtSize } from './private-content.ts';
import { RateConcurrencyGuard, TURNSTILE_HEADER, type TurnstileVerifier } from './security.ts';
import { LIMITS } from '../shared/config.ts';
import { readBoundedText } from '../shared/http.ts';

type HandlerOptions = {
  turnstile?: TurnstileVerifier;
  guard?: RateConcurrencyGuard;
  timeoutMs?: number;
};

const VALID_ART_SIZES = new Set<CharacterArtSize>(['sm', 'md', 'lg']);

function parseArtSize(url: URL): CharacterArtSize | undefined {
  const raw = url.searchParams.get('size');
  if (!raw) return undefined;
  return VALID_ART_SIZES.has(raw as CharacterArtSize) ? (raw as CharacterArtSize) : undefined;
}

function clientIp(request: Request): string {
  return request.headers.get('cf-connecting-ip')?.trim() ||
    request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
    'local';
}

// The same Fetch boundary runs in Workers and in the technical test adapter.
export function createHandler(core: Core, allowedOrigin: string, options: HandlerOptions = {}) {
  const originUrl = new URL(allowedOrigin);
  if (originUrl.origin !== allowedOrigin || originUrl.username || originUrl.password) {
    throw new Error('INVALID_ALLOWED_ORIGIN');
  }
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;

  return async (request: Request): Promise<Response> => {
    const headers = new Headers({
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      Vary: 'Origin',
    });
    const requestId = crypto.randomUUID();
    let releaseGuard: (() => void) | undefined;

    try {
      if (request.headers.get('origin') !== allowedOrigin) throw new Failure('INVALID_REQUEST', 403);
      headers.set('Access-Control-Allow-Origin', allowedOrigin);
      const { method } = request;
      const url = new URL(request.url);
      const route = url.pathname;
      const charArtMatch = /^\/api\/art\/([a-z0-9-]+)$/.exec(route);
      const characterArtId: CharacterId | null = charArtMatch && isCharacterId(charArtMatch[1]) ? charArtMatch[1] : null;
      const isCharacterArt = characterArtId !== null;
      const sceneMatch = /^\/api\/art\/scene\/([a-z0-9-]+)$/.exec(route);
      const isSceneArt = sceneMatch !== null && SCENE_ART_NAME.test(sceneMatch[1]!);
      const isArt = isCharacterArt || isSceneArt;
      const isInference = route === '/api/chat' || route === '/api/compact';

      if (!isArt && !isInference) throw new Failure('INVALID_REQUEST', 404);

      if (method === 'OPTIONS') {
        headers.set('Access-Control-Allow-Methods', isArt ? 'GET, HEAD, OPTIONS' : 'POST, OPTIONS');
        headers.set('Access-Control-Allow-Headers', `content-type, if-none-match, ${TURNSTILE_HEADER}`);
        return new Response(null, { status: 204, headers });
      }

      const timeout = AbortSignal.timeout(timeoutMs);
      const signal = AbortSignal.any([request.signal, timeout]);

      if (isArt) {
        if (!['GET', 'HEAD'].includes(method)) throw new Failure('INVALID_REQUEST', 405);
        const art = isCharacterArt
          ? await core.content.artwork(signal, parseArtSize(url), characterArtId)
          : await (core.content.sceneArtwork?.(sceneMatch![1]!, signal) ?? Promise.resolve(null));
        if (!art) throw new Failure('INVALID_REQUEST', 404);
        headers.set('Content-Type', 'image/webp');
        headers.set('Cache-Control', 'private, max-age=3600');
        headers.set('Access-Control-Expose-Headers', 'ETag');
        const etag = art.headers.get('etag');
        if (etag) headers.set('ETag', etag);
        const unchanged = etag && request.headers.get('if-none-match')?.split(',').some(t => t.trim().replace(/^W\//, '') === etag);
        if (unchanged || method === 'HEAD') {
          void art.body?.cancel().catch(() => {});
          return new Response(null, { status: unchanged ? 304 : 200, headers });
        }
        return new Response(art.body, { status: 200, headers });
      }

      if (method !== 'POST') throw new Failure('INVALID_REQUEST', 405);
      if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(request.headers.get('content-type') ?? '')) {
        throw new Failure('INVALID_REQUEST', 415);
      }
      const length = request.headers.get('content-length');
      if (length && (!/^\d+$/.test(length) || Number(length) > LIMITS.BODY_BYTES)) {
        throw new Failure('INVALID_REQUEST', 413);
      }

      const ip = clientIp(request);
      if (options.guard) releaseGuard = options.guard.acquire(ip);
      if (options.turnstile) {
        await options.turnstile.verify(request.headers.get(TURNSTILE_HEADER), ip === 'local' ? null : ip, signal);
      }

      let data: unknown;
      try {
        data = JSON.parse(await readBoundedText(request, LIMITS.BODY_BYTES, signal));
      } catch (error) {
        if (timeout.aborted) throw new Failure('TIMEOUT', 504);
        request.signal.throwIfAborted();
        throw new Failure('INVALID_REQUEST', error instanceof Error && error.message === 'BODY_LIMIT' ? 413 : 400);
      }
      if (timeout.aborted) throw new Failure('TIMEOUT', 504);
      request.signal.throwIfAborted();

      const response = route === '/api/chat' ? await core.chat(data, signal) : await core.compact(data, signal);
      return Response.json(response, { headers });
    } catch (error) {
      let known: Failure;
      if (error instanceof Failure) {
        known = error;
      } else if (error instanceof DOMException && error.name === 'TimeoutError') {
        known = new Failure('TIMEOUT', 504);
      } else {
        known = new Failure('MODEL_UNAVAILABLE', 503);
      }
      if (known.retryAfterSeconds !== undefined) {
        headers.set('Retry-After', String(known.retryAfterSeconds));
        headers.set('Access-Control-Expose-Headers', 'Retry-After');
      }
      return Response.json(
        {
          error: {
            code: known.code,
            requestId,
            ...(known.retryAfterSeconds !== undefined ? { retryAfterSeconds: known.retryAfterSeconds } : {}),
          },
        },
        { status: known.status, headers },
      );
    } finally {
      releaseGuard?.();
    }
  };
}
