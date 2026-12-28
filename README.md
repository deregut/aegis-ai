# Aegis AI

Self-hosted, single-owner AI agent workspace: chat with tool use and approvals,
projects, files, memory, knowledge bases (RAG), skills, MCP (client and
server), multi-agent console, schedules, usage caps and backups.

See `docs/architecture.md` for how it works.

## Requirements

- Node.js 20+
- Postgres with pgvector (Neon works out of the box)
- S3-compatible object storage, with a CORS rule allowing `PUT` and `GET`
  from your app's origin (the browser uploads directly via presigned URLs)

## Configure

Copy `.env.example` to `.env` and fill every required value. The server will
not start with missing, weak or placeholder values.

## Run with Docker

```bash
docker compose up -d --build
# open http://localhost:8787 and log in with OWNER_PASSWORD
```

Migrations run automatically on start (`AUTO_MIGRATE=true`).

## Run locally

```bash
npm ci
npm run db:migrate
npm run dev            # API on :8787, web on :5173
```

## Game/VPS panels (Pterodactyl and similar)

Upload the repository, keep the startup / main file as `index.js` and put
your settings in the panel's variables or a `.env` file in the root. On first
start `index.js` installs the build tools if needed, builds the web app and
the server, then starts it (`AEGIS_REBUILD=1` forces a rebuild after an
update). Node.js 20 or newer. The panel's assigned port (`SERVER_PORT`) is used
automatically; open the panel's address and port in the browser.

## Static-only hosting for the web app

Some platforms only accept static files. Build the web app (`npm ci && npm run build -w web`), upload the contents of
`web/dist`, and run the server somewhere else (Docker, a panel,
Workers…). Then:

1. In the uploaded `config.js`, set `apiBase` to the server's address,
   e.g. `'https://api.example.com'` (no rebuild needed).
2. On the server set `CORS_ORIGIN` to the web app's origin,
   e.g. `https://app.example.com`.
3. Best: put both on the same site (`app.example.com` + `api.example.com`).
   If the domains are completely different, also set `COOKIE_CROSS_SITE=true`
   (HTTPS required; some browsers block third-party cookies, so same-site is
   more reliable).

`_redirects` (Netlify / Cloudflare Pages) and `404.html` (GitHub Pages) are
included so deep links like `/chat/…` load the app.

## Deploy serverless

Migrations run automatically: each serverless instance (Workers, Vercel,
Netlify, including the scheduled tick) applies any pending schema change once,
before it handles its first request, so merge → auto-deploy needs no manual
step. A brand-new empty database gets the whole schema on the first request.
Concurrent instances are safe (Postgres advisory lock), and an up-to-date
database costs one quick query per instance start. If a migration fails, the
API answers `503` with the error and retries on the next request.

Running `npm run db:migrate` yourself (from your machine or CI, with
`DATABASE_URL` set) is optional. To turn automatic migration off, set
`AUTO_MIGRATE=false`; then run `npm run db:migrate` before each deploy that
changes the schema.

**Cloudflare Workers**

```bash
npm ci && npm run build -w web
cd server
npx wrangler secret put DATABASE_URL   # repeat for S3_*, ENCRYPTION_KEY, SESSION_SECRET, OWNER_PASSWORD
npx wrangler deploy
```

**Vercel** — create a project with Root Directory `server`; set the env vars
(use Neon's pooled connection string) and `CRON_SECRET`. `server/vercel.json`
builds the web app into `public/`, routes `/api/*` to the function and
schedules `/api/cron`.

**Netlify** — set Base directory to `server`; set the env vars (pooled
connection string). `server/netlify.toml` builds the web app; the API and the
scheduled tick are Netlify Functions.

## First steps after login

1. Secrets Vault: add your model API key with its allowed domain (e.g.
   `api.openai.com`).
2. Settings → chat providers: add a provider and pick the key.
3. Optional: embedding provider (memory + knowledge-base search), web search
   provider, image provider.

## Tests

```bash
npm test                    # unit tests, no database needed
npm run test:integration    # real Postgres (PGlite + pgvector, started automatically)
npm run typecheck
```
