# Mikiru

Mikiru is a character-chat web application from Mick’s Lab featuring **Mikiru** and **Marin Kitagawa**. Each character maintains separate local working memory, mood, sleep cadence, and relationship state in your browser. Open [Mikiru](https://micknorj.github.io/mikiru/) to start a conversation, and switch characters or reset the active character anytime from the compact options menu beside Send.

## Development

Use Node.js 24+ and npm.

```sh
npm ci --ignore-scripts
npm run check
```

### Local Visual Preview

Start the single-command local preview (starts the local fixture Worker with **live Cloudflare artwork proxy + local `.private/` fallback** on `127.0.0.1:8787` plus Vite dev on `127.0.0.1:5173`, with zero secrets required):

```sh
npm run dev:preview
```

- Open the printed `http://127.0.0.1:<port>/` URL for local preview (Mikiru reads `.local/worker/assets/`, `.private/character.webp`, or live read-only Cloudflare artwork; Marin reads `.local/worker/assets/` or `.private/marin.webp` locally with synthetic 64px fallback when absent).
- Set `MIKIRU_DEV_ART_SOURCE=local` or `MIKIRU_DEV_ART_SOURCE=fixture` to override the artwork source. Never place credentials in a `VITE_` setting.

### Verification

- `npm run typecheck` — strict TypeScript checks (`erasableSyntaxOnly`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`).
- `npm test` — unit tests (IndexedDB `v1 → v3` and `v2 → v3` migration, per-character isolation & reset, context/memory budgeting, Groq & Workers AI fallback, Turnstile verification, rate/concurrency guards, Stop/Retry, Mikiru & Marin night-owl sleep schedules, mood-glow math, and dev art proxy fallback).
- `npm run build` — production frontend + Worker bundles plus `check-public.mjs` and `check-assets.mjs` verification.
- `npm run test:worker-local` — local Miniflare/workerd integration test with synthetic provider & assets.
- `npm run worker:check -- --fixture` — Wrangler dry-run packaging check using synthetic inputs.
- `npm run test:browser` — offline-deterministic Playwright verification against Vite + fixture server (requires `npx playwright install chromium`).
- `npm run test:browser-cloudflare-art` — verifies live read-only Cloudflare artwork proxying (or graceful offline fallback).
- `npm run test:browser-production` — serves `dist/frontend` at `/mikiru/` with local API interception.

Maintainer inputs stay flat in ignored `.private/`. The `.local/` directory holds disposable prepared Worker files.

## Hosting & Release

- **Frontend (GitHub Pages):** Deployment is owner-initiated via GitHub Actions `workflow_dispatch` (`.github/workflows/pages.yml`). Pull requests and pushes to `main` run verification checks only. Configure repository variables `MIKIRU_API_BASE_URL` (defaults to `https://mikiru.norj.workers.dev`) and `MIKIRU_TURNSTILE_SITE_KEY`.
- **Backend (Cloudflare Workers):** The Worker calls Groq as primary inference and automatically falls back to Cloudflare Workers AI (`AI` binding) on outages, rate limits, or timeouts. Store `GROQ_API_KEY` and `TURNSTILE_SECRET_KEY` as Cloudflare Worker Secrets.
- **Private Artwork & Prompt Pipeline:** `npm run worker:prepare` reads `.private/spec-mikiru.md`, `.private/spec-marin.md`, `.private/character.webp`, `.private/marin.webp` (generating sized `sm`/`md`/`lg` WebP derivatives for both characters), and optional `.private/backdrop.webp` or `.private/scene-<name>.webp` supporting scene art into `.local/worker/assets/` served strictly through Worker `ASSETS`.

## Privacy & Disclosures

- **Local storage:** Conversation history, working memory, mood, and relationship state for each character stay in this browser’s IndexedDB (shared under the `micknorj.github.io` origin). Your `Scene Detail` preference and active character selection are stored in `localStorage`.
- **Inference & fallback:** Sending a message transmits only the selected context needed for the reply through a Cloudflare Worker to **Groq** (subject to Groq’s standard retention policy; Mikiru does not claim Zero Data Retention), with automatic fallback to **Cloudflare Workers AI** during outages or rate limits.
- **Anti-abuse:** Invisible **Cloudflare Turnstile** runs on message sends alongside lightweight per-IP Worker rate and concurrency limits.
- **No tracking:** Mikiru has no user accounts, no Mikiru server-side chat database, and no analytics or telemetry.
- **Reset scope:** Reset clears only the active character’s local IndexedDB chats, working memory, and character state (keeping other characters and your `Scene Detail` preference). Reset cannot erase messages already processed by upstream inference providers.

## Credits and license

Copyright © 2026 micknorj. All rights reserved. [License](LICENSE)

Alternate fan characters such as Marin Kitagawa are unofficial and excluded from original-work ownership claims.

Mikiru uses Zod under the MIT License. [Third-party notices](assets/public/licenses/)
