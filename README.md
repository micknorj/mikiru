# Mikiru

Mikiru is a character-chat web application from Mick’s Lab. Conversations develop through working memory, mood, and relationship state. Open [Mikiru](https://micknorj.github.io/mikiru/) to start a conversation. The interface uses a single dedicated appearance with system typography, respects `prefers-reduced-motion`, and includes a compact composer options menu for Scene Detail and Reset.

## Development

Use Node.js 24+ and npm.

```sh
npm ci --ignore-scripts
npm run check
```

### Local Visual Preview

Start the single-command local preview (starts the local fixture Worker with **live Cloudflare artwork proxy** on `127.0.0.1:8787` plus Vite dev on `127.0.0.1:5173`, with zero secrets required):

```sh
npm run dev:preview
```

Open `http://127.0.0.1:5173/` to preview the finalized UI (Cinema Widescreen Bleed landing, smoothed Cinematic Depth Push transitions, Open Editorial Rule composer, pure CSS/SVG Twilight Framing Veil backdrop, and shared-design About dialog) with live Mikiru character art fetched read-only from Cloudflare (cached in RAM for the dev session only; falls back automatically to `.local/worker/assets/` then the synthetic 64px fixture when offline). Set `MIKIRU_DEV_ART_SOURCE=local` or `MIKIRU_DEV_ART_SOURCE=fixture` to override the artwork source.

Or run `npm run dev:fixture` and `npm run dev` (with `VITE_API_BASE_URL=http://127.0.0.1:8787/`) in separate terminals. Never place credentials in a `VITE_` setting.

### Verification

- `npm run typecheck` — strict TypeScript checks (`erasableSyntaxOnly`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`).
- `npm test` — unit tests (IndexedDB v1 → v2 migration, context/memory budgeting, Groq & Workers AI fallback, Turnstile verification, rate/concurrency guards, Stop/Retry, 5-attempt sleep wake-up + 20-minute app-managed awake window, mood-glow math, and dev art proxy fallback).
- `npm run build` — production frontend + Worker bundles plus `check-public.mjs` and `check-assets.mjs` verification.
- `npm run test:worker-local` — local Miniflare/workerd integration test with synthetic provider & assets.
- `npm run worker:check -- --fixture` — Wrangler dry-run packaging check using synthetic inputs.
- `npm run test:browser` — offline-deterministic Playwright verification against Vite + fixture server (requires `npx playwright install chromium`).
- `npm run test:browser-cloudflare-art` — verifies live read-only Cloudflare artwork proxying (or graceful offline fallback).
- `npm run test:browser-production` — serves `dist/frontend` at `/mikiru/` with local API interception after building with `VITE_API_BASE_URL=https://api.mikiru.invalid`.

Maintainer inputs stay flat in ignored `.private/`. The `.local/` directory holds disposable prepared Worker files.

## Hosting & Release

- **Frontend (GitHub Pages):** Deployment is owner-initiated via GitHub Actions `workflow_dispatch` (`.github/workflows/pages.yml`). Pull requests and pushes to `main` run verification checks only. Configure optional repository variables `MIKIRU_API_BASE_URL` (defaults to `https://mikiru.norj.workers.dev`) and `MIKIRU_TURNSTILE_SITE_KEY`.
- **Backend (Cloudflare Workers):** The Worker calls Groq as primary inference and automatically falls back to Cloudflare Workers AI (`AI` binding) on outages, rate limits, or timeouts. Store `GROQ_API_KEY` and `TURNSTILE_SECRET_KEY` as Cloudflare Worker Secrets.
- **Private Artwork Pipeline:** `npm run worker:prepare` reads `.private/runtime-compact.md`, `.private/character.webp` (generating sized `sm`/`md`/`lg` WebP derivatives), and optional `.private/backdrop.webp` or `.private/scene-<name>.webp` supporting scene art into `.local/worker/assets/` served strictly through Worker `ASSETS`.

## Privacy & Disclosures

- **Local storage:** Conversation history, working memory, mood, and relationship state stay in this browser’s IndexedDB (shared under the `micknorj.github.io` origin). Your `Scene Detail` preference is stored in `localStorage`.
- **Inference & fallback:** Sending a message transmits only the selected context needed for the reply through a Cloudflare Worker to **Groq** (subject to Groq’s standard retention policy; Mikiru does not claim Zero Data Retention), with automatic fallback to **Cloudflare Workers AI** during outages or rate limits.
- **Anti-abuse:** Invisible **Cloudflare Turnstile** runs on message sends alongside lightweight per-IP Worker rate and concurrency limits.
- **No tracking:** Mikiru has no user accounts, no Mikiru server-side chat database, and no analytics or telemetry.
- **Reset scope:** Reset clears local IndexedDB chats, working memory, and character state (keeping your `Scene Detail` preference). Reset cannot erase messages already processed by upstream inference providers.

## Credits and license

Copyright © 2026 micknorj. All rights reserved. [License](LICENSE)

Mikiru uses Zod under the MIT License. [Third-party notices](assets/public/licenses/)
