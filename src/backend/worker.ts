import { CHARACTER_IDS, DEFAULT_CHARACTER_ID, type CharacterId } from '../shared/characters.ts';
import { Core } from './core.ts';
import { modelConfig, PRIVATE_LIMITS } from './config.ts';
import { Failure } from './errors.ts';
import { SCENE_ART_NAME, validateRuntime, type CharacterArtSize, type PrivateContent } from './private-content.ts';
import { GroqProvider } from './providers/groq.ts';
import { WorkersAiProvider, type WorkersAiBinding } from './providers/workers-ai.ts';
import { FallbackProvider } from './providers/fallback.ts';
import type { Provider } from './provider.ts';
import { createTurnstileVerifier, RateConcurrencyGuard, type TurnstileVerifier } from './security.ts';
import { createHandler } from './transport.ts';

export type WorkerEnv = {
  ASSETS?: { fetch(request: Request): Promise<Response> };
  AI?: WorkersAiBinding;
  ALLOWED_ORIGIN: string;
  GROQ_API_KEY?: string;
  TURNSTILE_SECRET_KEY?: string;
  MIKIRU_DIALOGUE_MODEL?: string;
  MIKIRU_STATE_MODEL?: string;
  MIKIRU_WORKERS_AI_MODEL?: string;
  MIKIRU_WORKERS_AI_STATE_MODEL?: string;
  MIKIRU_TEMPERATURE?: string;
  MIKIRU_TOP_P?: string;
  MIKIRU_DIALOGUE_TOKENS?: string;
  MIKIRU_DIALOGUE_DESCRIPTIONS_TOKENS?: string;
  MIKIRU_STATE_TOKENS?: string;
  MIKIRU_REASONING_EFFORT?: string;
};

type CreateWorkerOptions = {
  provider?: Provider;
  fetcher?: typeof fetch;
  turnstileVerifier?: TurnstileVerifier;
  skipTurnstileForFixture?: boolean;
  guard?: RateConcurrencyGuard;
};

const CHARACTER_ASSET_PATHS: Record<CharacterId, Record<CharacterArtSize | 'default', string>> = {
  mikiru: {
    sm: '/mikiru-sm.webp',
    md: '/mikiru-md.webp',
    lg: '/mikiru-lg.webp',
    default: '/mikiru.webp',
  },
  marin: {
    sm: '/marin-sm.webp',
    md: '/marin-md.webp',
    lg: '/marin-lg.webp',
    default: '/marin.webp',
  },
};

function normalizeRuntimes(runtimes: string | Record<CharacterId, string>): Record<CharacterId, string> {
  const encoder = new TextEncoder();
  if (typeof runtimes === 'string') {
    const validated = validateRuntime(encoder.encode(runtimes));
    return { mikiru: validated, marin: validated };
  }
  const out = {} as Record<CharacterId, string>;
  for (const id of CHARACTER_IDS) {
    out[id] = validateRuntime(encoder.encode(runtimes[id]));
  }
  return out;
}

async function fetchValidatedWebp(
  assets: NonNullable<WorkerEnv['ASSETS']>,
  requestUrl: string,
  assetPath: string,
  signal: AbortSignal,
): Promise<Response | null> {
  const asset = await assets.fetch(new Request(new URL(assetPath, requestUrl), { signal }));
  if (asset.status === 404) {
    void asset.body?.cancel().catch(() => {});
    return null;
  }
  const length = asset.headers.get('content-length');
  if (
    !asset.ok ||
    asset.headers.get('content-type')?.split(';')[0] !== 'image/webp' ||
    (length !== null && (!/^\d+$/.test(length) || Number(length) > PRIVATE_LIMITS.artBytes))
  ) {
    void asset.body?.cancel().catch(() => {});
    throw new Failure('INTERNAL_ERROR', 503);
  }
  return asset;
}

// The deployment entry injects private Text modules per character. Public builds contain only this factory.
export function createWorker(runtimes: string | Record<CharacterId, string>, options: CreateWorkerOptions = {}) {
  const privateRuntimes = normalizeRuntimes(runtimes);
  const sharedGuard = options.guard ?? new RateConcurrencyGuard();

  return {
    async fetch(request: Request, env: WorkerEnv): Promise<Response> {
      const content: PrivateContent = {
        async runtime(signal, characterId = DEFAULT_CHARACTER_ID) {
          signal.throwIfAborted();
          return privateRuntimes[characterId];
        },
        async artwork(signal, size, characterId = DEFAULT_CHARACTER_ID) {
          signal.throwIfAborted();
          if (!env.ASSETS) return null;
          // Always address fixed allowlisted assets; request paths never reach the binding directly.
          const paths = CHARACTER_ASSET_PATHS[characterId];
          if (size) {
            const sized = await fetchValidatedWebp(env.ASSETS, request.url, paths[size], signal);
            if (sized) return sized;
          }
          return await fetchValidatedWebp(env.ASSETS, request.url, paths.default, signal);
        },
        async sceneArtwork(name, signal) {
          signal.throwIfAborted();
          if (!env.ASSETS || !SCENE_ART_NAME.test(name)) return null;
          return await fetchValidatedWebp(env.ASSETS, request.url, `/scene-${name}.webp`, signal);
        },
      };

      const settings = modelConfig({
        MIKIRU_DIALOGUE_MODEL: env.MIKIRU_DIALOGUE_MODEL,
        MIKIRU_STATE_MODEL: env.MIKIRU_STATE_MODEL,
        MIKIRU_WORKERS_AI_MODEL: env.MIKIRU_WORKERS_AI_MODEL,
        MIKIRU_WORKERS_AI_STATE_MODEL: env.MIKIRU_WORKERS_AI_STATE_MODEL,
        MIKIRU_TEMPERATURE: env.MIKIRU_TEMPERATURE,
        MIKIRU_TOP_P: env.MIKIRU_TOP_P,
        MIKIRU_DIALOGUE_TOKENS: env.MIKIRU_DIALOGUE_TOKENS,
        MIKIRU_DIALOGUE_DESCRIPTIONS_TOKENS: env.MIKIRU_DIALOGUE_DESCRIPTIONS_TOKENS,
        MIKIRU_STATE_TOKENS: env.MIKIRU_STATE_TOKENS,
        MIKIRU_REASONING_EFFORT: env.MIKIRU_REASONING_EFFORT,
      });
      let provider: Provider;
      if (options.provider) {
        provider = options.provider;
      } else {
        const groq = new GroqProvider(async () => {
          if (!env.GROQ_API_KEY) throw new Failure('MODEL_UNAVAILABLE', 503);
          return env.GROQ_API_KEY;
        }, settings, options.fetcher);
        provider = env.AI
          ? new FallbackProvider(groq, new WorkersAiProvider(env.AI, settings))
          : groq;
      }

      let turnstile: TurnstileVerifier | undefined = options.turnstileVerifier;
      if (!turnstile && !options.skipTurnstileForFixture) {
        let expectedHostname: string | undefined;
        try {
          const parsedOrigin = new URL(env.ALLOWED_ORIGIN);
          if (!['127.0.0.1', 'localhost'].includes(parsedOrigin.hostname)) {
            expectedHostname = parsedOrigin.hostname;
          }
        } catch {
          // createHandler will reject invalid ALLOWED_ORIGIN
        }
        if (env.TURNSTILE_SECRET_KEY) {
          turnstile = createTurnstileVerifier({
            secret: env.TURNSTILE_SECRET_KEY,
            ...(expectedHostname ? { expectedHostname } : {}),
            ...(options.fetcher ? { fetcher: options.fetcher } : {}),
          });
        } else {
          // Fail closed when Turnstile secret is not configured in a real Worker deployment.
          turnstile = {
            async verify() {
              throw new Failure('MODEL_UNAVAILABLE', 503);
            },
          };
        }
      }

      try {
        return await createHandler(new Core(provider, content), env.ALLOWED_ORIGIN, {
          ...(turnstile ? { turnstile } : {}),
          guard: sharedGuard,
        })(request);
      } catch {
        return Response.json(
          { error: { code: 'INTERNAL_ERROR' } },
          { status: 503, headers: { 'Cache-Control': 'no-store' } },
        );
      }
    },
  };
}
