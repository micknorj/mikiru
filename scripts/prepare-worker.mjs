import { readFile, writeFile, mkdir, realpath, readdir, lstat, unlink } from 'node:fs/promises';
import { resolve, relative, join, isAbsolute, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import sharp from 'sharp';
import { validateRuntime, validateArtwork, SCENE_ART_NAME } from '../src/backend/private-content.ts';
import { artworkFixture } from '../tests/artwork-fixture.mjs';

const root = resolve(import.meta.dirname, '..');
const ALLOWED_ASSET_NAME = /^(?:mikiru(?:-(?:sm|md|lg))?|scene-[a-z0-9][a-z0-9-]{0,39})\.webp$/;

const CHARACTER_DERIVATIVES = [
  { name: 'mikiru-sm.webp', maxDim: 640, quality: 84 },
  { name: 'mikiru-md.webp', maxDim: 960, quality: 85 },
  { name: 'mikiru-lg.webp', maxDim: 1600, quality: 86 },
];

async function rejectLink(path) {
  try {
    if ((await lstat(path)).isSymbolicLink()) throw new Error('OUTPUT_LINK_NOT_ALLOWED');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

async function encodeDerivative(sourceBytes, maxDim, quality) {
  const image = sharp(sourceBytes, { failOn: 'error' });
  const meta = await image.metadata();
  const width = meta.width ?? 0;
  const height = meta.height ?? 0;
  // Never upscale tiny synthetic fixtures; preserve valid WebP cleanly.
  if (width > 0 && height > 0 && width <= maxDim && height <= maxDim && sourceBytes.byteLength <= 64 * 1024) {
    return validateArtwork(new Uint8Array(sourceBytes));
  }
  const output = await image
    .resize({ width: maxDim, height: maxDim, fit: 'inside', withoutEnlargement: true })
    .webp({ quality, effort: 5 })
    .toBuffer();
  return validateArtwork(new Uint8Array(output));
}

async function collectSceneArtwork(privateDir) {
  const scenes = [];
  let entries;
  try {
    entries = await readdir(privateDir, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return scenes;
    throw error;
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    let slug = null;
    if (entry.name === 'backdrop.webp') {
      slug = 'backdrop';
    } else {
      const m = /^scene-([a-z0-9][a-z0-9-]{0,39})\.webp$/.exec(entry.name);
      if (m && SCENE_ART_NAME.test(m[1])) slug = m[1];
    }
    if (!slug) continue;
    const raw = validateArtwork(await readFile(join(privateDir, entry.name)));
    const encoded = await encodeDerivative(raw, 1600, 82);
    scenes.push({ fileName: `scene-${slug}.webp`, bytes: encoded });
  }
  return scenes;
}

export async function prepareWorker({
  fixture = false,
  dev = false,
  target = '.local/worker',
  runtimePath = '.private/runtime-compact.md',
  artPath = '.private/character.webp',
  sceneDir,
  env = process.env,
} = {}) {
  const directory = resolve(root, target);
  const outputRoot = resolve(root, '.local');
  const child = relative(outputRoot, directory);
  if (!child || child.startsWith('..') || isAbsolute(child)) throw new Error('OUTPUT_MUST_BE_PRIVATE');
  // Check ancestors before mkdir: even a subsequently rejected destination
  // must not create directories through a junction into a public location.
  await rejectLink(outputRoot);
  let ancestor = outputRoot;
  for (const part of child.split(/[\\/]/)) {
    ancestor = join(ancestor, part);
    await rejectLink(ancestor);
  }
  await mkdir(directory, { recursive: true });
  const actualChild = relative(await realpath(outputRoot), await realpath(directory));
  if (actualChild.startsWith('..') || isAbsolute(actualChild)) throw new Error('OUTPUT_MUST_BE_PRIVATE');

  const assets = join(directory, 'assets');
  await rejectLink(assets);
  const plannedFiles = [
    'mikiru.webp',
    ...CHARACTER_DERIVATIVES.map(d => d.name),
  ];
  for (const path of [
    ...plannedFiles.map(name => join(assets, name)),
    ...['runtime.txt', 'entry.ts', 'wrangler.json'].map(name => join(directory, name)),
  ]) {
    await rejectLink(path);
  }

  const runtime = fixture ? 'LOCAL_TECHNICAL_FIXTURE' : validateRuntime(await readFile(resolve(root, runtimePath)));
  let artwork;
  try {
    artwork = fixture ? new Uint8Array(artworkFixture) : validateArtwork(await readFile(resolve(root, artPath)));
  } catch (error) {
    if (error.code !== 'ENOENT' || !dev) throw new Error('PRIVATE_WEBP_REQUIRED');
  }

  await mkdir(assets, { recursive: true });
  const existingAssets = await readdir(assets);
  if (existingAssets.some(name => !ALLOWED_ASSET_NAME.test(name))) {
    throw new Error('ASSETS_DIRECTORY_MUST_CONTAIN_ONLY_WEBP');
  }

  const writtenAssets = new Set();
  if (artwork) {
    let defaultBytes = artwork;
    for (const derivative of CHARACTER_DERIVATIVES) {
      const encoded = await encodeDerivative(artwork, derivative.maxDim, derivative.quality);
      await rejectLink(join(assets, derivative.name));
      await writeFile(join(assets, derivative.name), encoded);
      writtenAssets.add(derivative.name);
      if (derivative.name === 'mikiru-lg.webp') defaultBytes = encoded;
    }
    await writeFile(join(assets, 'mikiru.webp'), defaultBytes);
    writtenAssets.add('mikiru.webp');
  } else if (existingAssets.length) {
    throw new Error('STALE_PRIVATE_ARTWORK');
  }

  const effectiveSceneDir = fixture
    ? null
    : resolve(root, sceneDir ?? dirname(artPath));
  if (effectiveSceneDir) {
    const scenes = await collectSceneArtwork(effectiveSceneDir);
    for (const scene of scenes) {
      const dest = join(assets, scene.fileName);
      await rejectLink(dest);
      await writeFile(dest, scene.bytes);
      writtenAssets.add(scene.fileName);
    }
  }

  // Clean up any stale previously generated scene WebP derivatives.
  for (const name of existingAssets) {
    if (!writtenAssets.has(name)) {
      await unlink(join(assets, name));
    }
  }

  await writeFile(join(directory, 'runtime.txt'), runtime, { mode: 0o600 });
  const worker = relative(directory, join(root, 'src/backend/worker.ts')).replaceAll('\\', '/');
  const fixtureModule = relative(directory, join(root, 'src/backend/fixture.ts')).replaceAll('\\', '/');
  const workerOptions = fixture
    ? '{ provider: fixtureProvider, skipTurnstileForFixture: true }'
    : '';
  await writeFile(
    join(directory, 'entry.ts'),
    `import runtime from './runtime.txt';\nimport { createWorker } from '${worker}';\n${fixture ? `import { fixtureProvider } from '${fixtureModule}';\n` : ''}export default createWorker(runtime${workerOptions ? `, ${workerOptions}` : ''});\n`,
  );

  const config = JSON.parse(await readFile(join(root, 'wrangler.json'), 'utf8'));
  delete config.$schema;
  config.main = './entry.ts';
  config.assets.directory = './assets';
  if (dev) config.vars.ALLOWED_ORIGIN = 'http://127.0.0.1:5173';
  if (fixture) {
    config.secrets.required = [];
    delete config.ai;
  }
  for (const key of [
    'MIKIRU_DIALOGUE_MODEL',
    'MIKIRU_STATE_MODEL',
    'MIKIRU_WORKERS_AI_MODEL',
    'MIKIRU_WORKERS_AI_STATE_MODEL',
    'MIKIRU_TEMPERATURE',
    'MIKIRU_TOP_P',
    'MIKIRU_DIALOGUE_TOKENS',
    'MIKIRU_DIALOGUE_DESCRIPTIONS_TOKENS',
    'MIKIRU_STATE_TOKENS',
    'MIKIRU_REASONING_EFFORT',
  ]) {
    if (env[key]) config.vars[key] = env[key];
  }
  // Never serialize provider keys, Turnstile secrets, process environment, or machine-local paths.
  await writeFile(join(directory, 'wrangler.json'), JSON.stringify(config, null, 2) + '\n');
  return join(directory, 'wrangler.json');
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1] ?? '')).href) {
  try {
    await prepareWorker();
    console.log('Private Worker inputs prepared locally. No deployment performed.');
  } catch {
    console.error('Worker preparation failed. Check the private runtime and WebP inputs.');
    process.exitCode = 1;
  }
}
