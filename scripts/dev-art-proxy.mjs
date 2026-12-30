import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { validateArtwork, SCENE_ART_NAME } from '../src/backend/private-content.ts';
import { PRIVATE_LIMITS } from '../src/backend/config.ts';
import { artworkFixture } from '../tests/artwork-fixture.mjs';

export const DEFAULT_CLOUDFLARE_ART_ORIGIN = 'https://mikiru.norj.workers.dev';
export const DEFAULT_CLOUDFLARE_ALLOWED_ORIGIN = 'https://micknorj.github.io';

const CHARACTER_SIZE_FILES = {
  sm: 'mikiru-sm.webp',
  md: 'mikiru-md.webp',
  lg: 'mikiru-lg.webp',
  default: 'mikiru.webp',
};

function parseArtMode(raw) {
  const normalized = (raw ?? 'cloudflare').trim().toLowerCase();
  if (normalized === 'cloudflare' || normalized === 'local' || normalized === 'fixture') {
    return normalized;
  }
  return 'cloudflare';
}

function makeWebpResponse(bytes, etag, source) {
  return new Response(new Uint8Array(bytes), {
    status: 200,
    headers: {
      'Content-Type': 'image/webp',
      'Content-Length': String(bytes.byteLength),
      ETag: etag,
      'X-Mikiru-Art-Source': source,
    },
  });
}

async function computeEtag(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', new Uint8Array(bytes));
  const hex = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('').slice(0, 24);
  return `"${hex}"`;
}

/**
 * Dev-only artwork resolver for local fixture/preview runs.
 * - `cloudflare`: fetches read-only from the public Cloudflare Worker artwork endpoint
 *   using the production Origin server-side (zero CORS errors on 127.0.0.1, RAM-only cache,
 *   never writes image bytes to tracked repo files). Falls back cleanly to `.local/worker/assets/`
 *   then synthetic 64px fixture if offline.
 * - `local`: reads from `.local/worker/assets/`, falling back to synthetic fixture.
 * - `fixture`: serves synthetic 64px WebP strictly offline (used by deterministic automated tests).
 */
export function createDevArtworkResolver(options = {}) {
  const mode = parseArtMode(options.mode ?? process.env.MIKIRU_DEV_ART_SOURCE);
  const upstreamOrigin = (options.upstreamOrigin ?? process.env.MIKIRU_DEV_ART_ORIGIN ?? DEFAULT_CLOUDFLARE_ART_ORIGIN).replace(/\/+$/, '');
  const upstreamCorsOrigin = options.upstreamCorsOrigin ?? DEFAULT_CLOUDFLARE_ALLOWED_ORIGIN;
  const localAssetsDir = resolve(options.localAssetsDir ?? '.local/worker/assets');
  const fetcher = options.fetcher ?? globalThis.fetch.bind(globalThis);
  const timeoutMs = options.timeoutMs ?? 6_000;
  const log = options.log ?? (msg => console.log(msg));

  // Session-only RAM cache (never written to disk).
  const ramCache = new Map();
  let announcedSource = null;

  const announce = (source, detail) => {
    if (announcedSource === source) return;
    announcedSource = source;
    log(`[dev-art] Active artwork source: ${source}${detail ? ` (${detail})` : ''}`);
  };

  async function fetchCloudflare(pathAndQuery, signal) {
    const cacheKey = `cf:${pathAndQuery}`;
    if (ramCache.has(cacheKey)) {
      const entry = ramCache.get(cacheKey);
      return entry ? makeWebpResponse(entry.bytes, entry.etag, 'cloudflare') : null;
    }

    const timeout = AbortSignal.timeout(timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const response = await fetcher(`${upstreamOrigin}${pathAndQuery}`, {
      method: 'GET',
      headers: { Origin: upstreamCorsOrigin, Accept: 'image/webp' },
      signal: combined,
    });

    if (response.status === 404) {
      void response.body?.cancel().catch(() => {});
      ramCache.set(cacheKey, null);
      return null;
    }
    const contentType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
    if (!response.ok || contentType !== 'image/webp') {
      void response.body?.cancel().catch(() => {});
      throw new Error(`UPSTREAM_ART_STATUS_${response.status}`);
    }
    const raw = new Uint8Array(await response.arrayBuffer());
    if (raw.byteLength > PRIVATE_LIMITS.artBytes) throw new Error('UPSTREAM_ART_TOO_LARGE');
    const bytes = validateArtwork(raw);
    const etag = response.headers.get('etag') || await computeEtag(bytes);
    ramCache.set(cacheKey, { bytes, etag });
    return makeWebpResponse(bytes, etag, 'cloudflare');
  }

  async function readLocalAsset(fileName) {
    const cacheKey = `local:${fileName}`;
    if (ramCache.has(cacheKey)) {
      const entry = ramCache.get(cacheKey);
      return entry ? makeWebpResponse(entry.bytes, entry.etag, 'local') : null;
    }
    try {
      const raw = new Uint8Array(await readFile(join(localAssetsDir, fileName)));
      const bytes = validateArtwork(raw);
      const etag = await computeEtag(bytes);
      ramCache.set(cacheKey, { bytes, etag });
      return makeWebpResponse(bytes, etag, 'local');
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
        ramCache.set(cacheKey, null);
        return null;
      }
      throw error;
    }
  }

  async function fixtureResponse() {
    const cacheKey = 'fixture:mikiru';
    if (!ramCache.has(cacheKey)) {
      const bytes = new Uint8Array(artworkFixture);
      ramCache.set(cacheKey, { bytes, etag: await computeEtag(bytes) });
    }
    const entry = ramCache.get(cacheKey);
    return makeWebpResponse(entry.bytes, entry.etag, 'fixture');
  }

  return {
    mode,
    async resolveCharacter(size, signal) {
      const normalizedSize = size && size in CHARACTER_SIZE_FILES ? size : 'default';
      const query = normalizedSize === 'default' ? '' : `?size=${normalizedSize}`;

      if (mode === 'cloudflare') {
        try {
          const cf = await fetchCloudflare(`/api/art/mikiru${query}`, signal);
          if (cf) {
            announce('cloudflare', upstreamOrigin);
            return cf;
          }
          // Try unsized endpoint if upstream only serves /api/art/mikiru.
          if (query) {
            const cfDefault = await fetchCloudflare('/api/art/mikiru', signal);
            if (cfDefault) {
              announce('cloudflare', upstreamOrigin);
              return cfDefault;
            }
          }
        } catch {
          // Offline or unreachable upstream -> fall back cleanly below.
        }
      }

      if (mode === 'cloudflare' || mode === 'local') {
        const localFile = CHARACTER_SIZE_FILES[normalizedSize];
        const localArt = (await readLocalAsset(localFile)) ?? (localFile !== 'mikiru.webp' ? await readLocalAsset('mikiru.webp') : null);
        if (localArt) {
          announce('local', mode === 'cloudflare' ? 'Cloudflare unreachable; fell back to .local/worker/assets' : '.local/worker/assets');
          return localArt;
        }
      }

      announce('fixture', mode === 'fixture' ? 'offline synthetic 64px' : `${mode} unavailable; fell back to synthetic 64px`);
      return await fixtureResponse();
    },

    async resolveScene(name, signal) {
      if (!SCENE_ART_NAME.test(name)) return null;
      if (mode === 'cloudflare') {
        try {
          return await fetchCloudflare(`/api/art/scene/${name}`, signal);
        } catch {
          // Fall through to local check if offline.
        }
      }
      if (mode === 'cloudflare' || mode === 'local') {
        return await readLocalAsset(`scene-${name}.webp`);
      }
      return null;
    },
  };
}
