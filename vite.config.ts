import { defineConfig, loadEnv } from 'vite';
import { resolve } from 'node:path';

export default defineConfig(({ command, mode }) => {
  const envDir = resolve('.private');
  const loaded = loadEnv(mode, envDir, 'VITE_');
  const apiBaseUrl = process.env.VITE_API_BASE_URL ?? loaded.VITE_API_BASE_URL ?? '';
  const turnstileKey = (process.env.VITE_TURNSTILE_SITE_KEY ?? loaded.VITE_TURNSTILE_SITE_KEY ?? '').trim();
  if (turnstileKey && command === 'build' && !/^[A-Za-z0-9_-]{10,128}$/.test(turnstileKey)) {
    throw new Error('Invalid VITE_TURNSTILE_SITE_KEY format.');
  }

  let apiOrigin = '';
  if (apiBaseUrl) {
    const api = new URL(apiBaseUrl);
    if (api.protocol !== 'https:' && command === 'build') throw new Error('Production API URL must use HTTPS.');
    if (api.username || api.password || api.search || api.hash) throw new Error('Invalid public API URL.');
    apiOrigin = api.origin;
  }

  return {
    base: './',
    envDir,
    publicDir: 'assets/public',
    build: { outDir: 'dist/frontend', sourcemap: false },
    server: {
      fs: {
        strict: true,
        allow: ['src/frontend', 'src/shared', 'assets', 'node_modules', 'index.html'],
        deny: [
          '.env',
          '.env.*',
          '**/.private/**',
          '**/.local/**',
          '**/src/backend/**',
          '**/tests/**',
          '**/mikiru*.png',
          '**/mikiru*.webp',
          '**/*.pem',
          '**/*.key',
        ],
      },
    },
    plugins: [
      {
        name: 'content-policy',
        transformIndexHtml: {
          order: 'pre',
          handler(html) {
            if (command !== 'build') return html;
            const turnstileOrigin = turnstileKey ? ' https://challenges.cloudflare.com' : '';
            const imgSrc = apiOrigin ? `'self' ${apiOrigin}` : "'self'";
            const connectSrc = [
              "'self'",
              ...(apiOrigin ? [apiOrigin] : []),
              ...(turnstileKey ? ['https://challenges.cloudflare.com'] : []),
            ].join(' ');
            const frameSrc = turnstileKey ? 'https://challenges.cloudflare.com' : "'none'";
            const policy = [
              "default-src 'none'",
              `script-src 'self'${turnstileOrigin}`,
              "style-src 'self'",
              "font-src 'none'",
              `img-src ${imgSrc}`,
              `connect-src ${connectSrc}`,
              `frame-src ${frameSrc}`,
              "base-uri 'none'",
              "form-action 'none'",
              "object-src 'none'",
            ].join('; ');
            return html.replace(
              '<meta charset="UTF-8" />',
              `<meta charset="UTF-8" />\n    <meta http-equiv="Content-Security-Policy" content="${policy}" />`,
            );
          },
        },
      },
    ],
  };
});
