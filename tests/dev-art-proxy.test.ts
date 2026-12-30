import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
// @ts-expect-error Dev-only Node helper script.
import { createDevArtworkResolver, DEFAULT_CLOUDFLARE_ALLOWED_ORIGIN } from '../scripts/dev-art-proxy.mjs';
// @ts-expect-error Dev-only Node helper script.
import { diagnoseBackendConfig, startDevFixtureServer } from '../scripts/worker-dev.mjs';
import { artworkFixture } from './artwork-fixture.mjs';

test('dev Cloudflare art proxy sends production Origin server-side, caches in RAM, and falls back local -> fixture when offline', async () => {
  const seenRequests: Array<{ url: string; origin: string | null }> = [];
  const logs: string[] = [];

  const cfResolver = createDevArtworkResolver({
    mode: 'cloudflare',
    upstreamOrigin: 'https://art.example',
    log: (m: string) => logs.push(m),
    fetcher: async (url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      seenRequests.push({ url, origin: headers.get('origin') });
      if (url.includes('/scene/missing')) return new Response(null, { status: 404 });
      return new Response(new Uint8Array(artworkFixture), {
        status: 200,
        headers: { 'Content-Type': 'image/webp', ETag: '"cf-real"' },
      });
    },
  });

  const first = await cfResolver.resolveCharacter('md');
  const second = await cfResolver.resolveCharacter('md');
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('x-mikiru-art-source'), 'cloudflare');
  assert.equal(second.headers.get('x-mikiru-art-source'), 'cloudflare');
  assert.equal(seenRequests.length, 1, 'second call served from session RAM cache');
  assert.equal(seenRequests[0]!.url, 'https://art.example/api/art/mikiru?size=md');
  assert.equal(seenRequests[0]!.origin, DEFAULT_CLOUDFLARE_ALLOWED_ORIGIN);
  assert.equal(await cfResolver.resolveScene('missing'), null);
  assert.ok(logs.some(line => line.includes('cloudflare')));

  // Offline Cloudflare falls back to prepared local assets first, then synthetic fixture.
  await mkdir('.local/test-art-proxy', { recursive: true });
  const localDir = await mkdtemp(resolve('.local/test-art-proxy/run-'));
  await writeFile(resolve(localDir, 'mikiru.webp'), artworkFixture);
  const localFallback = createDevArtworkResolver({
    mode: 'cloudflare',
    localAssetsDir: localDir,
    log: () => {},
    fetcher: async () => { throw new TypeError('offline'); },
  });
  const fromLocal = await localFallback.resolveCharacter('lg');
  assert.equal(fromLocal.headers.get('x-mikiru-art-source'), 'local');

  const fixtureFallback = createDevArtworkResolver({
    mode: 'cloudflare',
    localAssetsDir: resolve(localDir, 'nonexistent'),
    privateDir: null,
    log: () => {},
    fetcher: async () => { throw new TypeError('offline'); },
  });
  const fromFixture = await fixtureFallback.resolveCharacter('sm');
  assert.equal(fromFixture.headers.get('x-mikiru-art-source'), 'fixture');

  // Marin falls back cleanly to local assets when Cloudflare returns 404 for /api/art/marin.
  await writeFile(resolve(localDir, 'marin.webp'), artworkFixture);
  const marinFallback = createDevArtworkResolver({
    mode: 'cloudflare',
    localAssetsDir: localDir,
    privateDir: null,
    log: () => {},
    fetcher: async () => new Response(null, { status: 404 }),
  });
  const marinLocal = await marinFallback.resolveCharacter('md', undefined, 'marin');
  assert.equal(marinLocal.headers.get('x-mikiru-art-source'), 'local');

  // Fixture mode makes zero outbound requests.
  let outboundCalls = 0;
  const offlineFixture = createDevArtworkResolver({
    mode: 'fixture',
    log: () => {},
    fetcher: async () => { outboundCalls++; throw new Error('must not fetch'); },
  });
  const pureFixture = await offlineFixture.resolveCharacter('md');
  assert.equal(pureFixture.headers.get('x-mikiru-art-source'), 'fixture');
  assert.equal(outboundCalls, 0);
});

test('startDevFixtureServer exposes dynamic loopback CORS + X-Mikiru-Art-Source for 127.0.0.1/localhost ports and rejects non-loopback origins', async () => {
  const server = await startDevFixtureServer({
    port: 0,
    origin: 'http://127.0.0.1:5173',
    artMode: 'cloudflare',
    artOrigin: 'https://art.example',
    log: () => {},
    fetcher: async () => new Response(new Uint8Array(artworkFixture), {
      status: 200,
      headers: { 'Content-Type': 'image/webp', ETag: '"cf-alias"' },
    }),
  });
  try {
    for (const devOrigin of ['http://127.0.0.1:5173', 'http://127.0.0.1:5174', 'http://localhost:5175']) {
      const resp = await fetch(new URL('api/art/mikiru-md', server.url), {
        headers: { Origin: devOrigin },
      });
      assert.equal(resp.status, 200);
      assert.equal(resp.headers.get('access-control-allow-origin'), devOrigin);
      assert.equal(resp.headers.get('x-mikiru-art-source'), 'cloudflare');
      assert.equal(resp.headers.get('content-type'), 'image/webp');
      await resp.body?.cancel();
    }
    const denied = await fetch(new URL('api/art/mikiru', server.url), {
      headers: { Origin: 'https://evil.example' },
    });
    assert.equal(denied.status, 403);
    await denied.body?.cancel();
  } finally {
    await server.close();
  }
});

test('diagnoseBackendConfig reports exact missing env key names and private files without leaking secret values', async () => {
  const missingAll = await diagnoseBackendConfig({}, async () => false);
  assert.equal(missingAll.length, 6);
  assert.ok(missingAll.some((m: string) => m.includes('GROQ_API_KEY')));
  assert.ok(missingAll.some((m: string) => m.includes('TURNSTILE_SECRET_KEY')));
  assert.ok(missingAll.some((m: string) => m.includes('.private/spec-mikiru.md')));
  assert.ok(missingAll.some((m: string) => m.includes('.private/spec-marin.md')));
  assert.ok(missingAll.some((m: string) => m.includes('.private/character.webp')));
  assert.ok(missingAll.some((m: string) => m.includes('.private/marin.webp')));

  const missingTurnstile = await diagnoseBackendConfig(
    { GROQ_API_KEY: 'SUPER_SECRET_SHOULD_NEVER_PRINT' },
    async () => true,
  );
  assert.equal(missingTurnstile.length, 1);
  assert.ok(missingTurnstile[0]!.includes('TURNSTILE_SECRET_KEY'));
  assert.equal(missingTurnstile.join('\n').includes('SUPER_SECRET_SHOULD_NEVER_PRINT'), false);
});
