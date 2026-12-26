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

## Deploy serverless

Run `npm run db:migrate` (from your machine or CI, with `DATABASE_URL` set)
before each deploy that changes the schema.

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
