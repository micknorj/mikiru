import { spawn } from 'node:child_process';
import { startDevFixtureServer } from './worker-dev.mjs';

const artMode = process.env.MIKIRU_DEV_ART_SOURCE ?? 'cloudflare';
const apiPort = Number(process.env.MIKIRU_DEV_API_PORT ?? 8787);
const vitePort = Number(process.env.MIKIRU_DEV_PORT ?? 5173);

let fixtureServer;
let viteChild;

async function shutdown(code = 0) {
  if (viteChild && !viteChild.killed) viteChild.kill('SIGTERM');
  if (fixtureServer) await fixtureServer.close().catch(() => {});
  process.exit(code);
}

try {
  fixtureServer = await startDevFixtureServer({
    port: apiPort,
    origin: `http://127.0.0.1:${vitePort}`,
    artMode,
  });

  const env = {
    ...process.env,
    DISABLE_TELEMETRY: '1',
    DO_NOT_TRACK: '1',
    VITE_API_BASE_URL: fixtureServer.url.href,
    VITE_TURNSTILE_SITE_KEY: '',
  };

  viteChild = spawn(
    process.execPath,
    ['node_modules/vite/bin/vite.js', '--configLoader', 'native', '--host', '127.0.0.1', '--port', String(vitePort)],
    { stdio: 'inherit', env },
  );

  console.log('');
  console.log('Mikiru local preview running:');
  console.log(`  App:     http://127.0.0.1:${vitePort}/`);
  console.log(`  API/Art: ${fixtureServer.url.href} (source mode: ${artMode})`);
  console.log('Press Ctrl+C to stop both servers.');
  console.log('');

  viteChild.on('exit', code => { void shutdown(code ?? 0); });
  process.once('SIGINT', () => { void shutdown(0); });
  process.once('SIGTERM', () => { void shutdown(0); });
} catch (error) {
  console.error(`Preview startup failed: ${error instanceof Error ? error.message : String(error)}`);
  await shutdown(1);
}
