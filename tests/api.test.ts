import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Api, ApiFailure, apiBase } from '../src/frontend/api.ts';
import { TurnstileBlockedError, TurnstileChallengeError, TurnstileClient, turnstileSiteKey } from '../src/frontend/turnstile.ts';
import { request, response } from './fixtures.ts';
import { LIMITS } from '../src/shared/config.ts';

const base = new URL('http://127.0.0.1:8787/');
const signal = () => new AbortController().signal;

test('429 headers preserve Retry-After even when the error body stalls or fails cleanup', async () => {
  let cancelled = false;
  const api = new Api(
    base,
    async () => new Response(new ReadableStream({ cancel() { cancelled = true; throw new Error('PRIVATE_CLEANUP_ERROR'); } }), {
      status: 429,
      headers: { 'Retry-After': '19' },
    }),
    20,
  );
  const keepAlive = setTimeout(() => {}, 500);
  try {
    await assert.rejects(
      api.chat(request(), signal()),
      (e: unknown) => e instanceof ApiFailure && e.code === 'RATE_LIMITED' && e.retryAfterSeconds === 19,
    );
    assert.equal(cancelled, true);
  } finally {
    clearTimeout(keepAlive);
  }
});

test('API preserves rate-limit, timeout, and Turnstile errors cleanly', async () => {
  for (const [status, body, code] of [
    [429, '<html>slow down</html>', 'RATE_LIMITED'],
    [503, '', 'MODEL_UNAVAILABLE'],
    [504, '', 'TIMEOUT'],
    [403, JSON.stringify({ error: { code: 'TURNSTILE_FAILED' } }), 'TURNSTILE_FAILED'],
  ] as const) {
    const api = new Api(base, async () => new Response(body, { status }));
    await assert.rejects(api.chat(request(), signal()), (e: unknown) => e instanceof ApiFailure && e.code === code);
  }
});

test('API attaches X-Turnstile-Token when provided and surfaces TURNSTILE_BLOCKED when blocked', async () => {
  const r = request();
  let seenToken: string | undefined;
  const api = new Api(
    base,
    async (_url, init) => {
      const headers = init?.headers as Record<string, string>;
      seenToken = headers['X-Turnstile-Token'];
      return new Response(JSON.stringify(response(r)));
    },
    LIMITS.API_TIMEOUT_MS,
    async () => 'fresh-turnstile-token',
  );
  await api.chat(r, signal());
  assert.equal(seenToken, 'fresh-turnstile-token');

  const blocked = new Api(base, async () => { throw new Error('should not fetch'); }, LIMITS.API_TIMEOUT_MS, async () => {
    throw new TurnstileBlockedError();
  });
  await assert.rejects(blocked.chat(r, signal()), (e: unknown) => e instanceof ApiFailure && e.code === 'TURNSTILE_BLOCKED');

  const challengeFailed = new Api(base, async () => { throw new Error('should not fetch'); }, LIMITS.API_TIMEOUT_MS, async () => {
    throw new TurnstileChallengeError('110200');
  });
  await assert.rejects(challengeFailed.chat(r, signal()), (e: unknown) => e instanceof ApiFailure && e.code === 'TURNSTILE_FAILED');
});

test('TurnstileClient validates sitekeys, retries after failed script load, and classifies error codes cleanly', async () => {
  assert.equal(turnstileSiteKey(''), null);
  assert.equal(turnstileSiteKey(' "0x4AAAAAAA" '), null);
  assert.equal(turnstileSiteKey(' 1x00000000000000000000AA '), '1x00000000000000000000AA');

  const originalWindow = (globalThis as { window?: unknown }).window;
  const originalDocument = (globalThis as { document?: unknown }).document;
  type Listener = () => void;
  type MockEl = {
    tag: string;
    src: string;
    async: boolean;
    defer: boolean;
    dataset: Record<string, string>;
    style: Record<string, string>;
    attrs: Record<string, string>;
    listeners: Map<string, Listener[]>;
    removed: boolean;
    setAttribute(k: string, v: string): void;
    addEventListener(type: string, fn: Listener): void;
    emit(type: string): void;
    remove(): void;
  };
  const headChildren: MockEl[] = [];
  const bodyChildren: MockEl[] = [];
  const makeEl = (tag: string): MockEl => {
    const el: MockEl = {
      tag,
      src: '',
      async: false,
      defer: false,
      dataset: {},
      style: {},
      attrs: {},
      listeners: new Map(),
      removed: false,
      setAttribute(k, v) { el.attrs[k] = v; },
      addEventListener(type, fn) { el.listeners.set(type, [...(el.listeners.get(type) ?? []), fn]); },
      emit(type) { for (const fn of el.listeners.get(type) ?? []) fn(); },
      remove() {
        el.removed = true;
        for (const list of [headChildren, bodyChildren]) {
          const i = list.indexOf(el);
          if (i >= 0) list.splice(i, 1);
        }
      },
    };
    return el;
  };

  let renderOpts: {
    callback: (token: string) => void;
    'error-callback': (code?: string | number) => boolean;
    'expired-callback': () => void;
    'timeout-callback': () => void;
  } | null = null;
  let scriptAttempts = 0;
  let executeMode: 'ok' | '200500' | '110200' | 'expired' = 'ok';
  let resetCount = 0;

  const mockWindow: { turnstile?: unknown } = {};
  const mockDocument = {
    createElement: (tag: string) => makeEl(tag),
    querySelector: (sel: string) => sel === 'script[data-mikiru-turnstile]'
      ? (headChildren.find(el => el.dataset.mikiruTurnstile === '1') ?? null)
      : null,
    head: {
      append(el: MockEl) {
        headChildren.push(el);
        scriptAttempts++;
        queueMicrotask(() => {
          if (scriptAttempts === 1) {
            el.emit('error');
            return;
          }
          mockWindow.turnstile = {
            render(_container: unknown, opts: NonNullable<typeof renderOpts>) {
              renderOpts = opts;
              return 'wid-1';
            },
            reset() { resetCount++; },
            remove() {},
            execute() {
              if (executeMode === 'ok') renderOpts?.callback('tok-live');
              else if (executeMode === '200500') assert.equal(renderOpts?.['error-callback']('200500'), true);
              else if (executeMode === '110200') assert.equal(renderOpts?.['error-callback']('110200'), true);
              else renderOpts?.['expired-callback']();
            },
          };
          el.emit('load');
        });
      },
    },
    body: {
      append(el: MockEl) { bodyChildren.push(el); },
    },
  };

  Object.assign(globalThis, { window: mockWindow, document: mockDocument });
  try {
    const client = new TurnstileClient('1x00000000000000000000AA');
    // Attempt 1: script error rejects with TurnstileBlockedError and removes stale <script>.
    await assert.rejects(client.token(signal()), (e: unknown) => e instanceof TurnstileBlockedError);
    assert.equal(headChildren.length, 0, 'failed script tag is removed so retries can reload');

    // Attempt 2: script loads (async without defer) and yields token.
    assert.equal(await client.token(signal()), 'tok-live');
    assert.equal(scriptAttempts, 2);
    assert.equal(headChildren[0]?.async, true);
    assert.equal(headChildren[0]?.defer, false);

    // Attempt 3: domain/config error 110200 -> TurnstileChallengeError (NOT TurnstileBlockedError).
    executeMode = '110200';
    await assert.rejects(client.token(signal()), (e: unknown) => e instanceof TurnstileChallengeError && e.errorCode === '110200');
    assert.equal(resetCount, 1);

    // Attempt 4: iframe load error 200500 -> TurnstileBlockedError.
    executeMode = '200500';
    await assert.rejects(client.token(signal()), (e: unknown) => e instanceof TurnstileBlockedError);

    // Attempt 5: expired callback -> TurnstileChallengeError.
    executeMode = 'expired';
    await assert.rejects(client.token(signal()), (e: unknown) => e instanceof TurnstileChallengeError && e.errorCode === 'expired');

    client.dispose();
  } finally {
    if (originalWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = originalWindow;
    if (originalDocument === undefined) delete (globalThis as { document?: unknown }).document;
    else (globalThis as { document?: unknown }).document = originalDocument;
  }
});

test('API rejects malformed, oversized and schema-invalid successful responses', async () => {
  for (const body of ['not JSON', '{}', JSON.stringify({ ...response(request()), unexpected: true }), 'x'.repeat(LIMITS.BODY_BYTES + 1)]) {
    await assert.rejects(new Api(base, async () => new Response(body)).chat(request(), signal()), /MODEL_INVALID_OUTPUT/);
  }
  await assert.rejects(new Api(base, async () => new Response(new Uint8Array([255]))).chat(request(), signal()), /MODEL_INVALID_OUTPUT/);
});

test('API distinguishes network failure, timeout and owner cancellation', async () => {
  await assert.rejects(new Api(base, async () => { throw new TypeError('private network details'); }).chat(request(), signal()), /NETWORK_ERROR/);
  const waiting: typeof fetch = async (_url, init) => new Promise((_resolve, reject) => {
    const abort = init!.signal!;
    abort.addEventListener('abort', () => reject(abort.reason), { once: true });
  });
  const keepAlive = setTimeout(() => {}, 500);
  try {
    await assert.rejects(new Api(base, waiting, 20).chat(request(), signal()), /TIMEOUT/);
  } finally {
    clearTimeout(keepAlive);
  }
  const owner = new AbortController();
  const attempt = new Api(base, waiting).chat(request(), owner.signal);
  owner.abort();
  await assert.rejects(attempt, (e: unknown) => e instanceof DOMException && e.name === 'AbortError');
});

test('API uses only the configured ingress, no browser credentials, and validates a response before accepting it', async () => {
  const r = request();
  const api = new Api(base, async (url, init) => {
    assert.equal(String(url), 'http://127.0.0.1:8787/api/chat');
    assert.equal(init!.credentials, 'omit');
    assert.equal(init!.cache, 'no-store');
    assert.deepEqual(JSON.parse(String(init!.body)), r);
    return new Response(JSON.stringify(response(r)));
  });
  assert.equal((await api.chat(r, signal())).baseRevision, r.baseRevision);
  for (const value of ['http://external.example/', 'https://user:secret@example.com/', 'https://example.com/?key=secret', 'https://example.com/#secret']) {
    assert.throws(() => apiBase(value));
  }
  assert.equal(apiBase('https://example.com/mikiru')!.pathname, '/mikiru/');
});
