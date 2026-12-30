import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import sharp from 'sharp';
import { DEFAULT_CHARACTER_ID, isCharacterId } from '../src/shared/characters.ts';
import { validateArtwork, SCENE_ART_NAME } from '../src/backend/private-content.ts';
import { PRIVATE_LIMITS } from '../src/backend/config.ts';
import { artworkFixture } from '../tests/artwork-fixture.mjs';

export const DEFAULT_CLOUDFLARE_ART_ORIGIN = 'https://mikiru.norj.workers.dev';
export const DEFAULT_CLOUDFLARE_ALLOWED_ORIGIN = 'https://micknorj.github.io';

const PRIVATE_FALLBACK_FILES = {
  mikiru: 'character.webp',
  marin: 'marin.webp',
};

const SIZE_SPECS = {
  sm: { maxDim: 640, quality: 84 },
  md: { maxDim: 960, quality: 85 },
  lg: { maxDim: 1600, quality: 86 },
  default: { maxDim: 1600, quality: 86 },
};

function sizeFileName(characterId, size) {
  if (size === 'sm' || size === 'md' || size === 'lg') return `${characterId}-${size}.webp`;
  return `${characterId}.webp`;
}

function parseArtMode(raw) {
  const normalized = (raw ?? 'auto').trim().toLowerCase();
  if (normalized === 'auto' || normalized === 'cloudflare' || normalized === 'local' || normalized === 'fixture') {
    return normalized;
  }
  return 'auto';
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

async function resizeInMemory(rawBytes, normalizedSize) {
  const spec = SIZE_SPECS[normalizedSize] ?? SIZE_SPECS.default;
  const img = sharp(rawBytes, { failOn: 'error' });
  const meta = await img.metadata();
  const width = meta.width ?? 0;
  const height = meta.height ?? 0;
  if (width > 0 && height > 0 && width <= spec.maxDim && height <= spec.maxDim && rawBytes.byteLength <= 256 * 1024) {
    return validateArtwork(new Uint8Array(rawBytes));
  }
  const resized = await img
    .resize({ width: spec.maxDim, height: spec.maxDim, fit: 'inside', withoutEnlargement: true })
    .webp({ quality: spec.quality, effort: 4 })
    .toBuffer();
  return validateArtwork(new Uint8Array(resized));
}

/**
 * Dev-only artwork resolver for local fixture/preview runs.
 * - `auto` (default for `dev:preview`): `.local/worker/assets/` -> `.private/*.webp` (resized
 *   on-the-fly in RAM with `sharp`, never written to tracked dirs) -> Cloudflare read-only proxy
 *   -> synthetic 64px fixture.
 * - `cloudflare`: Cloudflare read-only proxy -> `.local/worker/assets/` -> `.private/*.webp` -> fixture.
 * - `local`: `.local/worker/assets/` -> `.private/*.webp` -> fixture.
 * - `fixture`: synthetic 64px WebP strictly offline (used by deterministic automated tests).
 */
export function createDevArtworkResolver(options = {}) {
  const mode = parseArtMode(options.mode ?? process.env.MIKIRU_DEV_ART_SOURCE);
  const upstreamOrigin = (options.upstreamOrigin ?? process.env.MIKIRU_DEV_ART_ORIGIN ?? DEFAULT_CLOUDFLARE_ART_ORIGIN).replace(/\/+$/, '');
  const upstreamCorsOrigin = options.upstreamCorsOrigin ?? DEFAULT_CLOUDFLARE_ALLOWED_ORIGIN;
  const localAssetsDir = resolve(options.localAssetsDir ?? '.local/worker/assets');
  const privateDir = options.privateDir === null ? null : resolve(options.privateDir ?? '.private');
  const fetcher = options.fetcher ?? globalThis.fetch.bind(globalThis);
  const timeoutMs = options.timeoutMs ?? 6_000;
  const log = options.log ?? (msg => console.log(msg));

  // Session-only RAM cache (never written to disk).
  const ramCache = new Map();
  const announcedSources = new Map();

  const announce = (characterId, source, detail) => {
    if (announcedSources.get(characterId) === source) return;
    announcedSources.set(characterId, source);
    log(`[dev-art] Active ${characterId} artwork source: ${source}${detail ? ` (${detail})` : ''}`);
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

  async function readDiskAsset(dir, fileName, sourceTag, resizeTargetSize = null) {
    if (!dir) return null;
    const cacheKey = `${sourceTag}:${dir}:${fileName}:${resizeTargetSize ?? 'raw'}`;
    if (ramCache.has(cacheKey)) {
      const entry = ramCache.get(cacheKey);
      return entry ? makeWebpResponse(entry.bytes, entry.etag, sourceTag) : null;
    }
    try {
      const raw = new Uint8Array(await readFile(join(dir, fileName)));
      const validated = validateArtwork(raw);
      const bytes = resizeTargetSize ? await resizeInMemory(validated, resizeTargetSize) : validated;
      const etag = await computeEtag(bytes);
      ramCache.set(cacheKey, { bytes, etag });
      return makeWebpResponse(bytes, etag, sourceTag);
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
        ramCache.set(cacheKey, null);
        return null;
      }
      if (error instanceof Error && /WEBP|ARTWORK/i.test(error.message)) {
        log(`[dev-art] Warning: ${fileName} is not valid WebP bytes (re-encode to WebP); falling back.`);
        ramCache.set(cacheKey, null);
        return null;
      }
      throw error;
    }
  }

  async function fixtureResponse(characterId) {
    const cacheKey = `fixture:${characterId}`;
    if (!ramCache.has(cacheKey)) {
      const bytes = new Uint8Array(artworkFixture);
      ramCache.set(cacheKey, { bytes, etag: await computeEtag(bytes) });
    }
    const entry = ramCache.get(cacheKey);
    return makeWebpResponse(entry.bytes, entry.etag, 'fixture');
  }

  async function tryLocal(characterId, normalizedSize) {
    const localFile = sizeFileName(characterId, normalizedSize);
    const defaultFile = `${characterId}.webp`;
    const fromPrepared = (await readDiskAsset(localAssetsDir, localFile, 'local'))
      ?? (localFile !== defaultFile ? await readDiskAsset(localAssetsDir, defaultFile, 'local', normalizedSize) : null);
    if (fromPrepared) {
      announce(characterId, 'local', '.local/worker/assets');
      return fromPrepared;
    }
    const fromPrivate = await readDiskAsset(privateDir, PRIVATE_FALLBACK_FILES[characterId], 'local', normalizedSize);
    if (fromPrivate) {
      announce(characterId, 'local', `.private/${PRIVATE_FALLBACK_FILES[characterId]} (RAM-resized)`);
      return fromPrivate;
    }
    return null;
  }

  async function tryCloudflare(characterId, normalizedSize, signal) {
    const query = normalizedSize === 'default' ? '' : `?size=${normalizedSize}`;
    try {
      const cf = await fetchCloudflare(`/api/art/${characterId}${query}`, signal);
      if (cf) {
        announce(characterId, 'cloudflare', upstreamOrigin);
        return cf;
      }
      if (query) {
        const cfDefault = await fetchCloudflare(`/api/art/${characterId}`, signal);
        if (cfDefault) {
          announce(characterId, 'cloudflare', upstreamOrigin);
          return cfDefault;
        }
      }
    } catch {
      // Offline or unreachable upstream -> fall through cleanly.
    }
    return null;
  }

  return {
    mode,
    async resolveCharacter(size, signal, rawCharacterId = DEFAULT_CHARACTER_ID) {
      const characterId = isCharacterId(rawCharacterId) ? rawCharacterId : DEFAULT_CHARACTER_ID;
      const normalizedSize = size === 'sm' || size === 'md' || size === 'lg' ? size : 'default';

      if (mode === 'auto') {
        const localArt = await tryLocal(characterId, normalizedSize);
        if (localArt) return localArt;
        const cfArt = await tryCloudflare(characterId, normalizedSize, signal);
        if (cfArt) return cfArt;
      } else if (mode === 'cloudflare') {
        const cfArt = await tryCloudflare(characterId, normalizedSize, signal);
        if (cfArt) return cfArt;
        const localArt = await tryLocal(characterId, normalizedSize);
        if (localArt) return localArt;
      } else if (mode === 'local') {
        const localArt = await tryLocal(characterId, normalizedSize);
        if (localArt) return localArt;
      }

      announce(characterId, 'fixture', mode === 'fixture' ? 'offline synthetic 64px' : `${mode} unavailable; fell back to synthetic 64px`);
      return await fixtureResponse(characterId);
    },

    async resolveScene(name, signal) {
      if (!SCENE_ART_NAME.test(name)) return null;
      if (mode === 'auto' || mode === 'local') {
        const localScene = await readDiskAsset(localAssetsDir, `scene-${name}.webp`, 'local');
        if (localScene) return localScene;
      }
      if (mode === 'auto' || mode === 'cloudflare') {
        try {
          const cfScene = await fetchCloudflare(`/api/art/scene/${name}`, signal);
          if (cfScene) return cfScene;
        } catch {
          // Fall through cleanly.
        }
      }
      if (mode === 'cloudflare') {
        return await readDiskAsset(localAssetsDir, `scene-${name}.webp`, 'local');
      }
      return null;
    },
  };
}
