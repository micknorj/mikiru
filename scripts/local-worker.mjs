import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { build } from 'esbuild';
import { Log, LogLevel, Miniflare, convertV4MiniflareOptions } from 'miniflare';

export async function startLocalWorker(configPath, { port = 0, secrets = {} } = {}) {
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  const directory = dirname(configPath);
  const required = config.secrets?.required ?? [];
  for (const name of required) {
    if (typeof secrets[name] !== 'string' || !secrets[name]) throw new Error('LOCAL_WORKER_SECRET_REQUIRED');
  }

  const { outputFiles } = await build({
    entryPoints: [resolve(directory, config.main)],
    bundle: true, format: 'esm', platform: 'browser', target: 'es2022',
    loader: { '.txt': 'text' }, write: false, logLevel: 'silent',
  });
  const { binding, run_worker_first, html_handling, not_found_handling } = config.assets;
  const runtime = new Miniflare({
    ...convertV4MiniflareOptions({
      host: '127.0.0.1',
      port,
      name: config.name,
      compatibilityDate: config.compatibility_date,
      modules: true,
      script: outputFiles[0].text,
      bindings: { ...config.vars, ...Object.fromEntries(required.map(name => [name, secrets[name]])) },
      assets: {
        directory: resolve(directory, config.assets.directory), binding, run_worker_first,
        routerConfig: { has_user_worker: true },
        assetConfig: { html_handling, not_found_handling },
      },
      log: new Log(LogLevel.NONE),
    }),
    enableDevRegistry: false,
    logRequests: false,
    telemetry: { enabled: false },
  });
  try {
    const url = await runtime.ready;
    return { url, close: () => runtime.dispose() };
  } catch (error) {
    await runtime.dispose().catch(() => {});
    throw error;
  }
}
