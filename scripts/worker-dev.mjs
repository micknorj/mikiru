import { createServer } from 'node:http';
import { access } from 'node:fs/promises';
import { resolve } from 'node:path';
import { prepareWorker } from './prepare-worker.mjs';
import { startLocalWorker } from './local-worker.mjs';
import { createDevArtworkResolver } from './dev-art-proxy.mjs';
import { createWorker } from '../src/backend/worker.ts';
import { fixtureProvider } from '../src/backend/fixture.ts';

const fixture = process.argv.includes('--fixture');
const port = Number(process.env.MIKIRU_DEV_API_PORT ?? 8787);
const allowedOrigin = process.env.ALLOWED_ORIGIN ?? 'http://127.0.0.1:5173';

async function fileExists(path) {
  try { await access(resolve(path)); return true; }
  catch { return false; }
}

/**
 * Inspects non-fixture dev requirements and returns crisp, actionable messages
 * without ever echoing secret values.
 */
export async function diagnoseBackendConfig(env = process.env, exists = fileExists) {
  const missing = [];
  if (!env.GROQ_API_KEY?.trim()) {
    missing.push('Missing GROQ_API_KEY (set it in .private/backend.env or process env).');
  }
  if (!env.TURNSTILE_SECRET_KEY?.trim()) {
    missing.push('Missing TURNSTILE_SECRET_KEY (set it in .private/backend.env or process env).');
  }
  if (!(await exists('.private/spec-mikiru.md'))) {
    missing.push('Missing .private/spec-mikiru.md (Mikiru maintainer runtime prompt file).');
  }
  if (!(await exists('.private/spec-marin.md'))) {
    missing.push('Missing .private/spec-marin.md (Marin maintainer runtime prompt file).');
  }
  if (!(await exists('.private/character.webp'))) {
    missing.push('Missing .private/character.webp (run with --fixture or `npm run dev:preview` to use Cloudflare/synthetic artwork).');
  }
  if (!(await exists('.private/marin.webp'))) {
    missing.push('Missing .private/marin.webp (run with --fixture or `npm run dev:preview` to use local/synthetic artwork).');
  }
  return missing;
}

const LOOPBACK_ORIGIN = /^http:\/\/(?:127\.0\.0\.1|localhost):\d+$/;

/**
 * Starts the local fixture HTTP server wrapping the real Worker Fetch handler
 * plus the dev-only local/Cloudflare/fixture artwork resolver.
 * Accepts any loopback Origin (127.0.0.1 / localhost on any port) in dev/fixture
 * mode only so Vite port fallback (e.g. 5174) never breaks portrait or chat CORS.
 */
export async function startDevFixtureServer({
  port: listenPort = port,
  origin = allowedOrigin,
  artMode = process.env.MIKIRU_DEV_ART_SOURCE ?? 'auto',
  artOrigin = process.env.MIKIRU_DEV_ART_ORIGIN,
  fetcher,
  log = msg => console.log(msg),
} = {}) {
  const resolver = createDevArtworkResolver({ mode: artMode, upstreamOrigin: artOrigin, fetcher, log });
  const worker = createWorker('LOCAL_TECHNICAL_FIXTURE', {
    provider: fixtureProvider,
    skipTurnstileForFixture: true,
  });

  const env = {
    ALLOWED_ORIGIN: origin,
    ASSETS: {
      async fetch(req) {
        const pathname = new URL(req.url).pathname;
        const charMatch = /^\/(mikiru|marin)(?:-(sm|md|lg))?\.webp$/.exec(pathname);
        if (charMatch) {
          return (await resolver.resolveCharacter(charMatch[2], req.signal, charMatch[1])) ?? new Response(null, { status: 404 });
        }
        const sceneMatch = /^\/scene-([a-z0-9][a-z0-9-]{0,39})\.webp$/.exec(pathname);
        if (sceneMatch) return (await resolver.resolveScene(sceneMatch[1], req.signal)) ?? new Response(null, { status: 404 });
        return new Response(null, { status: 404 });
      },
    },
  };

  const server = createServer(async (req, res) => {
    const clientAbort = new AbortController();
    req.once('aborted', () => clientAbort.abort());
    res.once('close', () => { if (!res.writableEnded) clientAbort.abort(); });
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (value !== undefined) headers.set(key, Array.isArray(value) ? value.join(',') : value);
      }
      const method = req.method ?? 'GET';
      const incoming = new URL(req.url ?? '/', `http://127.0.0.1:${listenPort}`);

      // Normalize optional /api/art/(mikiru|marin)-(sm|md|lg) convenience paths to /api/art/<id>?size=...
      const alias = /^\/api\/art\/(mikiru|marin)-(sm|md|lg)$/.exec(incoming.pathname);
      const normalizedUrl = alias
        ? `http://127.0.0.1:${listenPort}/api/art/${alias[1]}?size=${alias[2]}`
        : incoming.href;

      // Capture active art source header from resolver when artwork is requested.
      // Dev/fixture mode allows any loopback Origin (e.g. 5173 or 5174) without weakening production transport.ts.
      const incomingOrigin = headers.get('origin')?.trim() ?? '';
      const effectiveOrigin = LOOPBACK_ORIGIN.test(incomingOrigin) ? incomingOrigin : origin;
      let artSourceHeader = null;
      const wrappedEnv = {
        ...env,
        ALLOWED_ORIGIN: effectiveOrigin,
        ASSETS: {
          async fetch(assetReq) {
            const resp = await env.ASSETS.fetch(assetReq);
            artSourceHeader = resp.headers.get('x-mikiru-art-source');
            return resp;
          },
        },
      };

      const workerResp = await worker.fetch(
        new Request(normalizedUrl, {
          method,
          headers,
          signal: clientAbort.signal,
          ...(method === 'GET' || method === 'HEAD' || method === 'OPTIONS' ? {} : { body: Buffer.concat(chunks) }),
        }),
        wrappedEnv,
      );
      if (res.destroyed) return;
      const outHeaders = Object.fromEntries(workerResp.headers);
      if (artSourceHeader) {
        outHeaders['x-mikiru-art-source'] = artSourceHeader;
        const exposed = outHeaders['access-control-expose-headers'];
        outHeaders['access-control-expose-headers'] = exposed
          ? `${exposed}, X-Mikiru-Art-Source`
          : 'X-Mikiru-Art-Source';
      }
      res.writeHead(workerResp.status, outHeaders);
      res.end(Buffer.from(await workerResp.arrayBuffer()));
    } catch {
      if (res.destroyed) return;
      res.writeHead(500, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end('{"error":{"code":"INTERNAL_ERROR"}}');
    }
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(listenPort, '127.0.0.1', resolveListen);
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : listenPort;
  const url = new URL(`http://127.0.0.1:${actualPort}/`);
  return {
    url,
    mode: resolver.mode,
    close: async () => {
      server.closeAllConnections();
      await new Promise(resolveClose => server.close(() => resolveClose()));
    },
  };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename);
if (isMain) {
  try {
    if (fixture) {
      const devServer = await startDevFixtureServer();
      console.log(`Local fixture Worker ready at ${devServer.url.href} (MIKIRU_DEV_ART_SOURCE=${devServer.mode})`);
      const stop = () => { void devServer.close().finally(() => process.exit(0)); };
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
    } else {
      const missing = await diagnoseBackendConfig();
      if (missing.length) {
        console.error('Local backend Worker could not start due to missing configuration:');
        for (const item of missing) console.error(`  - ${item}`);
        console.error('Tip: Run `npm run dev:preview` (or `npm run dev:fixture`) for local visual development with Cloudflare artwork and no secrets.');
        process.exitCode = 1;
      } else {
        const config = await prepareWorker({ fixture: false, dev: true, target: '.local/worker-dev' });
        const secrets = {
          GROQ_API_KEY: process.env.GROQ_API_KEY,
          TURNSTILE_SECRET_KEY: process.env.TURNSTILE_SECRET_KEY,
        };
        const worker = await startLocalWorker(config, { port, secrets });
        console.log('Local Worker ready at ' + worker.url.href);
        const stop = () => worker.close().catch(() => { process.exitCode = 1; });
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
      }
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'Unknown error';
    console.error(`Local Worker could not start (${reason}).`);
    console.error('Tip: For local visual preview without secrets, run `npm run dev:preview` or `npm run dev:fixture`.');
    process.exitCode = 1;
  }
}
