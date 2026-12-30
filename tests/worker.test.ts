import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir, mkdir, mkdtemp, writeFile, symlink } from 'node:fs/promises';
import { resolve, relative } from 'node:path';
import { createWorker, type WorkerEnv } from '../src/backend/worker.ts';
import { fixtureProvider } from '../src/backend/fixture.ts';
import { request } from './fixtures.ts';
import { createHandler } from '../src/backend/transport.ts';
import { Core } from '../src/backend/core.ts';
import { RateConcurrencyGuard, TURNSTILE_HEADER, TURNSTILE_VERIFY_URL } from '../src/backend/security.ts';
import { artworkFixture } from './artwork-fixture.mjs';
// @ts-expect-error JavaScript preparation helper is executed in Node, never in a Worker.
import { prepareWorker } from '../scripts/prepare-worker.mjs';

const origin = 'https://micknorj.github.io';
const env = (asset: (req: Request) => Promise<Response> = async () => new Response(null, { status: 404 })): WorkerEnv => ({
  ALLOWED_ORIGIN: origin,
  ASSETS: { fetch: asset },
});

function http(path: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}) {
  return new Request(`https://worker.example${path}`, {
    method,
    headers: { Origin: origin, 'Content-Type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

test('Worker passes env into modelConfig, verifies Turnstile, calls Groq, and fails closed without secrets', async () => {
  const groqBodies: Record<string, unknown>[] = [];
  const turnstileCalls: string[] = [];
  const worker = createWorker('SYNTHETIC_CHARACTER', {
    fetcher: async (url, init) => {
      if (String(url) === TURNSTILE_VERIFY_URL) {
        const params = new URLSearchParams(String(init?.body));
        turnstileCalls.push(params.get('response') ?? '');
        const ok = params.get('secret') === 'turnstile-secret' && params.get('response') === 'valid-token';
        return Response.json({ success: ok, hostname: 'micknorj.github.io' });
      }
      groqBodies.push(JSON.parse(String(init?.body)));
      const r = await fixtureProvider.complete({ kind: 'turn', schema: {}, messages: [], signal: new AbortController().signal });
      return Response.json({ choices: [{ message: { content: r.text }, finish_reason: 'stop' }] });
    },
  });

  const fullEnv: WorkerEnv = {
    ...env(),
    GROQ_API_KEY: 'synthetic-test-key',
    TURNSTILE_SECRET_KEY: 'turnstile-secret',
    MIKIRU_DIALOGUE_MODEL: 'qwen/qwen3.8-27b',
    MIKIRU_DIALOGUE_TOKENS: '1800',
  };

  // Missing Turnstile token -> 403 TURNSTILE_FAILED.
  const noToken = await worker.fetch(http('/api/chat', 'POST', request()), fullEnv);
  assert.equal(noToken.status, 403);
  assert.equal((await noToken.json()).error.code, 'TURNSTILE_FAILED');

  // Invalid Turnstile token -> 403 TURNSTILE_FAILED.
  const badToken = await worker.fetch(http('/api/chat', 'POST', request(), { [TURNSTILE_HEADER]: 'bad-token' }), fullEnv);
  assert.equal(badToken.status, 403);

  // Valid Turnstile token -> 200 and env model config applied.
  const ok = await worker.fetch(http('/api/chat', 'POST', request(), { [TURNSTILE_HEADER]: 'valid-token' }), fullEnv);
  assert.equal(ok.status, 200);
  assert.equal(groqBodies[0]!.max_completion_tokens, 1800);
  assert.deepEqual(turnstileCalls, ['bad-token', 'valid-token']);

  // Missing secrets fail closed with 503.
  assert.equal((await worker.fetch(http('/api/chat', 'POST', request(), { [TURNSTILE_HEADER]: 'valid-token' }), env())).status, 503);
});

test('Worker automatically falls back to free Cloudflare Workers AI binding when Groq returns 429 or 503', async () => {
  let groqCalls = 0;
  let aiCalls = 0;
  const worker = createWorker('SYNTHETIC_CHARACTER', {
    skipTurnstileForFixture: true,
    fetcher: async () => {
      groqCalls++;
      return new Response('rate limited', { status: 429, headers: { 'Retry-After': '10' } });
    },
  });

  const aiEnv: WorkerEnv = {
    ...env(),
    GROQ_API_KEY: 'synthetic-key',
    AI: {
      async run() {
        aiCalls++;
        const r = await fixtureProvider.complete({ kind: 'turn', schema: {}, messages: [], signal: new AbortController().signal });
        return { response: r.text };
      },
    },
  };

  const res = await worker.fetch(http('/api/chat', 'POST', request()), aiEnv);
  assert.equal(res.status, 200);
  assert.equal(groqCalls, 1);
  assert.equal(aiCalls, 1);
});

test('Worker lightweight per-IP rate and concurrency guard returns 429 with Retry-After', async () => {
  let nowMs = 1_000;
  const guard = new RateConcurrencyGuard({ maxPerWindow: 2, windowMs: 60_000, maxConcurrent: 1, now: () => nowMs });
  const worker = createWorker('SYNTHETIC_CHARACTER', { provider: fixtureProvider, skipTurnstileForFixture: true, guard });

  const ipHeaders = { 'CF-Connecting-IP': '203.0.113.5' };
  assert.equal((await worker.fetch(http('/api/chat', 'POST', request(), ipHeaders), env())).status, 200);
  assert.equal((await worker.fetch(http('/api/chat', 'POST', request(), ipHeaders), env())).status, 200);
  const limited = await worker.fetch(http('/api/chat', 'POST', request(), ipHeaders), env());
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('retry-after'), '60');
  const payload = await limited.json();
  assert.equal(payload.error.code, 'RATE_LIMITED');
  assert.equal(payload.error.retryAfterSeconds, 60);

  nowMs += 61_000;
  assert.equal((await worker.fetch(http('/api/chat', 'POST', request(), ipHeaders), env())).status, 200);
});

test('Worker streams sized character WebP (mikiru & marin) and optional scene WebP with CORS, HEAD, 304, and no path bypass', async () => {
  const paths: string[] = [];
  const environment = env(async req => {
    const pathname = new URL(req.url).pathname;
    paths.push(pathname);
    if (['/mikiru.webp', '/mikiru-md.webp', '/marin-sm.webp', '/scene-backdrop.webp'].includes(pathname)) {
      return new Response(new Uint8Array(artworkFixture), {
        headers: { 'Content-Type': 'image/webp', 'Content-Length': String(artworkFixture.length), ETag: '"test-art"' },
      });
    }
    return new Response(null, { status: 404 });
  });
  const worker = createWorker({ mikiru: 'SYNTHETIC_MIKIRU', marin: 'SYNTHETIC_MARIN' }, { provider: fixtureProvider, skipTurnstileForFixture: true });

  const sized = await worker.fetch(http('/api/art/mikiru?size=md'), environment);
  assert.equal(sized.status, 200);
  assert.equal(sized.headers.get('access-control-allow-origin'), origin);
  assert.match(sized.headers.get('cache-control')!, /private/);

  const marinThumb = await worker.fetch(http('/api/art/marin?size=sm'), environment);
  assert.equal(marinThumb.status, 200);
  assert.equal(marinThumb.headers.get('content-type'), 'image/webp');

  const scene = await worker.fetch(http('/api/art/scene/backdrop'), environment);
  assert.equal(scene.status, 200);
  assert.equal(scene.headers.get('content-type'), 'image/webp');

  assert.equal((await worker.fetch(http('/api/art/unknown'), environment)).status, 404);
  assert.equal((await worker.fetch(http('/api/art/scene/missing'), environment)).status, 404);
  assert.equal((await worker.fetch(http('/api/art/scene/%2e%2e'), environment)).status, 404);
  assert.equal((await worker.fetch(http('/api/art/scene/Bad_Name'), environment)).status, 404);
  assert.equal((await worker.fetch(http('/mikiru-md.webp'), environment)).status, 404);
  assert.equal((await worker.fetch(http('/marin-sm.webp'), environment)).status, 404);
  assert.equal((await worker.fetch(http('/scene-backdrop.webp'), environment)).status, 404);

  const head = await worker.fetch(http('/api/art/mikiru', 'HEAD'), environment);
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  assert.equal((await worker.fetch(http('/api/art/mikiru', 'GET', undefined, { 'If-None-Match': 'W/"test-art"' }), environment)).status, 304);
  assert.deepEqual(paths, ['/mikiru-md.webp', '/marin-sm.webp', '/scene-backdrop.webp', '/scene-missing.webp', '/mikiru.webp', '/mikiru.webp']);
});

test('Fetch boundary rejects invalid UTF-8 and streamed oversized input before inference', async () => {
  let calls = 0;
  const handler = createHandler(new Core({ complete: async () => { calls++; throw new Error(); } }, { runtime: async () => 'SYNTHETIC_CHARACTER', artwork: async () => null }), origin);
  for (const [body, expected] of [[new Uint8Array([255]), 400], [new Uint8Array(256 * 1024 + 1), 413]] as const) {
    const response = await handler(new Request('https://worker.example/api/chat', { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body }));
    assert.equal(response.status, expected);
  }
  assert.equal(calls, 0);
});

test('private deployment preparation generates sized WebP derivatives + optional scene art and never serializes credentials', async () => {
  await mkdir('.local/test-worker', { recursive: true });
  const directory = await mkdtemp(resolve('.local/test-worker/run-'));
  await writeFile(resolve(directory, 'input.md'), 'SYNTHETIC_CHARACTER');
  await writeFile(resolve(directory, 'input.webp'), artworkFixture);
  await writeFile(resolve(directory, 'backdrop.webp'), artworkFixture);
  await writeFile(resolve(directory, 'scene-rain.webp'), artworkFixture);

  const configPath = await prepareWorker({
    target: relative(process.cwd(), resolve(directory, 'prepared')),
    runtimePath: relative(process.cwd(), resolve(directory, 'input.md')),
    artPath: relative(process.cwd(), resolve(directory, 'input.webp')),
    env: { GROQ_API_KEY: 'synthetic-private-key', TURNSTILE_SECRET_KEY: 'synthetic-turnstile-secret' },
  });
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  assert.equal(config.assets.run_worker_first, true);
  assert.equal(config.assets.binding, 'ASSETS');
  assert.equal(config.ai.binding, 'AI');
  assert.equal(config.send_metrics, false);
  const assets = (await readdir(resolve(directory, 'prepared/assets'))).sort();
  assert.deepEqual(assets, [
    'marin-lg.webp', 'marin-md.webp', 'marin-sm.webp', 'marin.webp',
    'mikiru-lg.webp', 'mikiru-md.webp', 'mikiru-sm.webp', 'mikiru.webp',
    'scene-backdrop.webp', 'scene-rain.webp',
  ]);
  for (const name of ['wrangler.json', 'entry.ts', 'runtime-mikiru.txt', 'runtime-marin.txt']) {
    const text = await readFile(resolve(directory, 'prepared', name), 'utf8');
    assert.equal(text.includes('synthetic-private-key'), false);
    assert.equal(text.includes('synthetic-turnstile-secret'), false);
  }
  assert.equal(await readFile(resolve(directory, 'prepared/runtime-mikiru.txt'), 'utf8'), 'SYNTHETIC_CHARACTER');
  assert.equal(await readFile(resolve(directory, 'prepared/runtime-marin.txt'), 'utf8'), 'SYNTHETIC_CHARACTER');
  await assert.rejects(prepareWorker({ target: 'assets/public/private-inputs' }), /OUTPUT_MUST_BE_PRIVATE/);
  await writeFile(resolve(directory, 'prepared/assets/forbidden.txt'), 'synthetic');
  await assert.rejects(prepareWorker({
    target: relative(process.cwd(), resolve(directory, 'prepared')),
    runtimePath: relative(process.cwd(), resolve(directory, 'input.md')),
    artPath: relative(process.cwd(), resolve(directory, 'input.webp')),
  }), /ASSETS_DIRECTORY/);
});

test('Worker preparation requires existing WebP and never consumes or converts a source PNG', async () => {
  await mkdir('.local/test-worker', { recursive: true });
  const directory = await mkdtemp(resolve('.local/test-worker/webp-only-'));
  const runtimePath = relative(process.cwd(), resolve(directory, 'input.md'));
  const artPath = relative(process.cwd(), resolve(directory, 'input.webp'));
  const target = relative(process.cwd(), resolve(directory, 'prepared'));
  await writeFile(resolve(directory, 'input.md'), 'SYNTHETIC_CHARACTER');
  const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0, 0, 0, 0, 0]);
  await writeFile(resolve(directory, 'source.png'), png);
  await assert.rejects(prepareWorker({ target, runtimePath, artPath }), /PRIVATE_WEBP_REQUIRED/);
  await writeFile(resolve(directory, 'input.webp'), png);
  await assert.rejects(prepareWorker({ target, runtimePath, artPath }), /PRIVATE_WEBP_REQUIRED/);
  await writeFile(resolve(directory, 'input.webp'), artworkFixture);
  await prepareWorker({ target, runtimePath, artPath });
  assert.deepEqual((await readdir(resolve(directory, 'prepared/assets'))).sort(), [
    'marin-lg.webp', 'marin-md.webp', 'marin-sm.webp', 'marin.webp',
    'mikiru-lg.webp', 'mikiru-md.webp', 'mikiru-sm.webp', 'mikiru.webp',
  ]);
});

async function linkDirectory(target: string, path: string) {
  try {
    await symlink(target, path, process.platform === 'win32' ? 'junction' : 'dir');
    return true;
  } catch (error) {
    if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') return false;
    throw error;
  }
}

test('private preparation rejects redirected asset and parent directories before writing', async context => {
  await mkdir('.local/test-worker', { recursive: true });
  const directory = await mkdtemp(resolve('.local/test-worker/link-'));
  const prepared = resolve(directory, 'prepared');
  const elsewhere = resolve(directory, 'elsewhere');
  await mkdir(prepared);
  await mkdir(elsewhere);
  if (!await linkDirectory(elsewhere, resolve(prepared, 'assets'))) {
    context.skip('Windows sandbox denies directory junction creation.');
    return;
  }
  await assert.rejects(prepareWorker({ target: relative(process.cwd(), prepared), fixture: true, dev: true }), /OUTPUT_LINK_NOT_ALLOWED/);
  assert.deepEqual(await readdir(elsewhere), []);
});

test('active runtime/configuration contains no AWS dependencies, R2, KV, ZDR claim, or automatic Worker deployment', async () => {
  const packageText = await readFile('package.json', 'utf8');
  assert.doesNotMatch(packageText, /@aws-sdk|build-backend|lambda/i);
  for (const path of ['wrangler.json', 'src/backend/worker.ts', 'src/backend/transport.ts', '.github/workflows/pages.yml']) {
    const text = await readFile(path, 'utf8');
    assert.doesNotMatch(text, /r2_buckets|\bR2\b|kv_namespaces|MIKIRU_ZDR_CONFIRMED|aws-sdk|wrangler deploy/i);
  }
  const pagesWorkflow = await readFile('.github/workflows/pages.yml', 'utf8');
  assert.match(pagesWorkflow, /if:\s*github\.event_name\s*==\s*'workflow_dispatch'/);
  assert.match(pagesWorkflow, /api\/chat/);
  assert.match(pagesWorkflow, /api\/art\/mikiru/);
  assert.match(pagesWorkflow, /x-turnstile-token/);
  assert.match(pagesWorkflow, /TURNSTILE_FAILED/);
  assert.match(pagesWorkflow, /MIKIRU_TURNSTILE_SITE_KEY/);
  const backendFiles = await readdir('src/backend');
  assert.equal(backendFiles.some(name => /aws|lambda|local-content|local-server/i.test(name)), false);
});
