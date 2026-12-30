import { readFile, writeFile, mkdir, mkdtemp } from 'node:fs/promises';
import { dirname, join, resolve, relative } from 'node:path';
import assert from 'node:assert/strict';
import { prepareWorker } from '../../scripts/prepare-worker.mjs';
import { startLocalWorker } from '../../scripts/local-worker.mjs';
import { request } from '../fixtures.ts';

await mkdir('.local/worker-local-tests', { recursive: true });
const target = await mkdtemp(resolve('.local/worker-local-tests/run-'));
const config = await prepareWorker({ fixture: true, dev: true, target: relative(process.cwd(), target), env: {} });
const value = JSON.parse(await readFile(config, 'utf8'));
value.secrets.required = ['GROQ_API_KEY', 'TURNSTILE_SECRET_KEY'];
await writeFile(config, JSON.stringify(value));

const workerModule = relative(dirname(config), resolve('src/backend/worker.ts')).replaceAll('\\', '/');
const fixtureModule = relative(dirname(config), resolve('src/backend/fixture.ts')).replaceAll('\\', '/');
await writeFile(
  join(target, 'entry.ts'),
  `import { createWorker } from '${workerModule}';
import { fixtureProvider } from '${fixtureModule}';
export default createWorker('LOCAL_TECHNICAL_FIXTURE', { fetcher: async (url, init) => {
  if (String(url).includes('turnstile')) {
    const params = new URLSearchParams(String(init.body));
    const ok = params.get('secret') === 'LOCAL_TURNSTILE_SECRET' && params.get('response') === 'LOCAL_TURNSTILE_TOKEN';
    return Response.json({ success: ok });
  }
  if (init.headers.Authorization !== 'Bearer LOCAL_TEST_KEY') throw new Error('SECRET_NOT_LOADED');
  const body = JSON.parse(init.body);
  const result = await fixtureProvider.complete({
    kind: body.response_format?.json_schema.name === 'mikiru_turn' ? 'turn' : 'state',
    schema: body.response_format?.json_schema.schema,
    messages: [],
    signal: init.signal,
  });
  return Response.json({ choices: [{ message: { content: result.text }, finish_reason: 'stop' }] });
} });\n`,
);

await assert.rejects(() => startLocalWorker(config), /LOCAL_WORKER_SECRET_REQUIRED/);
const worker = await startLocalWorker(config, {
  secrets: { GROQ_API_KEY: 'LOCAL_TEST_KEY', TURNSTILE_SECRET_KEY: 'LOCAL_TURNSTILE_SECRET' },
});
try {
  const origin = { Origin: 'http://127.0.0.1:5173' };
  const base = worker.url.origin;

  // Missing Turnstile token is rejected cleanly.
  const denied = await fetch(`${base}/api/chat`, {
    method: 'POST',
    headers: { ...origin, 'Content-Type': 'application/json' },
    body: JSON.stringify(request()),
  });
  assert.equal(denied.status, 403);
  assert.equal((await denied.json()).error.code, 'TURNSTILE_FAILED');

  // Valid Turnstile token + Groq secret succeeds.
  const response = await fetch(`${base}/api/chat`, {
    method: 'POST',
    headers: { ...origin, 'Content-Type': 'application/json', 'X-Turnstile-Token': 'LOCAL_TURNSTILE_TOKEN' },
    body: JSON.stringify(request()),
  });
  assert.equal(response.status, 200);
  const accepted = await response.json();
  assert.equal(accepted.reply, '[Local fixture] The technical chat flow is working.');
  assert.ok(accepted.acceptedStatePatch);

  // Sized character WebP derivatives work for both characters; unknown character/scene art returns clean 404; direct filenames blocked.
  const artwork = await fetch(`${base}/api/art/mikiru?size=md`, { headers: origin });
  assert.equal(artwork.status, 200);
  assert.equal(artwork.headers.get('content-type'), 'image/webp');
  await artwork.body?.cancel();
  const marinArtwork = await fetch(`${base}/api/art/marin?size=sm`, { headers: origin });
  assert.equal(marinArtwork.status, 200);
  assert.equal(marinArtwork.headers.get('content-type'), 'image/webp');
  await marinArtwork.body?.cancel();
  assert.equal((await fetch(`${base}/api/art/unknown`, { headers: origin })).status, 404);
  assert.equal((await fetch(`${base}/api/art/scene/backdrop`, { headers: origin })).status, 404);
  assert.equal((await fetch(`${base}/mikiru.webp`, { headers: origin })).status, 404);
  assert.equal((await fetch(`${base}/mikiru-md.webp`, { headers: origin })).status, 404);
  assert.equal((await fetch(`${base}/marin-sm.webp`, { headers: origin })).status, 404);
  console.log('Local workerd passed required secret loading, Turnstile verification, structured Worker/Groq turn validation, sized WebP artwork, optional scene art 404, and direct-filename isolation.');
} finally {
  await worker.close();
}
