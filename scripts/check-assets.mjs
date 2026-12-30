import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

const ALLOWED_WORKER_ASSET = /^(?:(?:mikiru|marin)(?:-(?:sm|md|lg))?|scene-[a-z0-9][a-z0-9-]{0,39})\.webp$/;

async function scan(directory) {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  for (const entry of entries) {
    const file = join(directory, entry.name);
    if (entry.isDirectory()) { await scan(file); continue; }
    if (/\.(png|jpe?g|ttf|otf|woff2?)$/i.test(file)) throw new Error(`Unsupported runtime asset: ${file}`);
    if (/\.(ts|m?js|css|html|json)$/i.test(file)) {
      const text = await readFile(file, 'utf8');
      if (/\.(?:png|jpe?g|ttf|otf|woff2?)\b|image\/(?:png|jpeg)|data:image\//i.test(text)) {
        throw new Error(`Unsupported runtime asset dependency: ${file}`);
      }
    }
  }
}

for (const path of ['src', 'assets', 'dist/frontend', 'dist/worker']) await scan(path);
for (const file of ['scripts/prepare-worker.mjs', 'scripts/build-worker.mjs', 'scripts/worker-dev.mjs']) {
  if (/\.png\b|image\/png/i.test(await readFile(file, 'utf8'))) throw new Error(`PNG deployment dependency: ${file}`);
}

// Private preparation is optional for a public checkout; when present it must be WebP-only.
try {
  const files = await readdir('.local/worker/assets');
  if (files.some(file => !ALLOWED_WORKER_ASSET.test(file))) {
    throw new Error('Worker static assets must contain only allowlisted WebP derivatives.');
  }
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
console.log('WebP-only artwork runtime/deployment paths and zero bundled font checks passed; no PNG or custom font dependency in application builds.');
