import { spawn } from 'node:child_process';
import { startDevFixtureServer } from './worker-dev.mjs';

const artMode = process.env.MIKIRU_DEV_ART_SOURCE ?? 'auto';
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
    { stdio: ['inherit', 'pipe', 'inherit'], env },
  );

  let announced = false;
  viteChild.stdout.on('data', chunk => {
    const text = chunk.toString();
    process.stdout.write(text);
    if (!announced) {
      const match = /Local:\s+(http:\/\/(?:127\.0\.0\.1|localhost):\d+\/)/i.exec(text.replace(/\x1b\[[0-9;]*m/g, ''));
      if (match) {
        announced = true;
        const boundUrl = match[1];
        console.log('');
        console.log('Mikiru local preview ready:');
        console.log(`  App:     ${boundUrl}`);
        console.log(`  API/Art: ${fixtureServer.url.href} (source mode: ${artMode}, dynamic loopback CORS enabled)`);
        console.log('Press Ctrl+C to stop both servers.');
        console.log('');
      }
    }
  });

  viteChild.on('exit', code => { void shutdown(code ?? 0); });
  process.once('SIGINT', () => { void shutdown(0); });
  process.once('SIGTERM', () => { void shutdown(0); });
} catch (error) {
  console.error(`Preview startup failed: ${error instanceof Error ? error.message : String(error)}`);
  await shutdown(1);
}
