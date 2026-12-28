# Aegis AI Architecture

Aegis AI is a self-hosted, single-owner AI agent workspace: a Hono API server
(`server/`) and a React + Vite SPA (`web/`). Data lives in Postgres with
pgvector (Neon recommended); files live in S3-compatible object storage.

## Layout

```
server/
  src/app.ts            runtime-agnostic Hono app (all API routes)
  src/index.ts          Node entry (Docker / bare metal): migrations, SPA, in-process scheduler
  src/worker.ts         Cloudflare Workers entry (Static Assets + Cron Triggers)
  api/index.ts          Vercel function entry
  netlify/functions/    Netlify functions (API + scheduled tick)
  drizzle/0001_schema.sql   the complete schema (single, idempotent migration)
web/                    React SPA (PWA)
```

## Runtimes

| Target | DB driver | Static files | Background work |
| --- | --- | --- | --- |
| Docker / Node | `pg` pool | served by the Node process | `setInterval` tick every 30 s |
| Cloudflare Workers | Neon HTTP (`[alias]` in wrangler.toml) | Workers Static Assets | Cron Trigger every 5 min |
| Vercel | `pg` (1 connection, use Neon *pooled* URL) | Vercel static | Vercel Cron → `/api/cron` |
| Netlify | `pg` (1 connection, pooled URL) | Netlify static | scheduled function every 5 min |

Rules that keep one code base working everywhere:

- No module reads `process` or env at import time. `env.ts` validates lazily;
  the DB clients, storage client and logger are created on first use. The
  Worker injects bindings with `setEnv()` and only then imports the app.
- Node-only code (static files, `node:dns`, the disk migration reader) is imported only by the
  Node entry or loaded dynamically with a fallback (SSRF uses DNS-over-HTTPS
  when `node:dns` is missing).
- Serverless entries migrate automatically once per instance before the first
  request (`src/db/auto-migrate.ts`, embedded copy of `drizzle/*.sql` in
  `src/db/migrations.generated.ts`; regenerate with `npm run db:embed`).

Serverless limits to know: long agent turns stream over SSE; Vercel needs a
plan that allows `maxDuration: 300`, Netlify streams for at most ~20 s, and a
smart-mode approval can wait up to 5 minutes. Docker/Node or Workers are the
best fit for long autonomous runs.

## Configuration

Environment: `DATABASE_URL`, `S3_*`, `ENCRYPTION_KEY` (32 bytes base64),
`SESSION_SECRET` (32+ chars), `OWNER_PASSWORD` (12+ chars), optional
`CORS_ORIGIN`, `CRON_SECRET`, `LOG_LEVEL`, `AUTO_MIGRATE`. Startup fails with a
readable message when a value is missing, weak or still a placeholder.

Everything else is configured in the UI (Settings, Secrets Vault) and stored in
the database: chat / embedding / rerank providers, default model, web-search
provider, image provider, MCP servers, permission caps for API-token clients.

## Auth

- One owner, created from `OWNER_PASSWORD` on first login (PBKDF2-SHA256,
  210k iterations). A unique index guarantees a single owner row.
- Session: HS256 JWT in an HttpOnly, SameSite=Strict cookie (7 days) with the
  owner's `session_version`; password change and "log out everywhere" bump it
  and revoke every outstanding cookie. Signatures are compared in constant time.
- Login throttling in Postgres (works across serverless instances): 5 failures
  per IP or 50 globally per 15 minutes lock logins for 15 minutes.
- API tokens (`Authorization: Bearer aeg_…`, stored as SHA-256) for MCP clients,
  A2A agents and scripts. Created in the vault page; shown once.
- CSRF: cross-site form posts are rejected (Hono `csrf`); JSON calls are covered
  by SameSite=Strict and CORS.

## Secrets vault

AES-256-GCM with `ENCRYPTION_KEY`. Plaintext never leaves the server.

- Model-facing use (`{{secret:name}}` in `http_request` headers, provider
  fallbacks) requires the target host to match the secret's allowed domains —
  by name, kind or id. A secret without domains can only be attached
  explicitly by the owner to a provider / MCP server / search provider.
- Responses of `http_request` are scrubbed of the secret values that were sent.

## LLM adapters (`server/src/llm/`)

OpenAI-compatible Chat Completions, Anthropic Messages and Gemini
streamGenerateContent, all streaming into one event vocabulary
(`delta`, `reasoning`, `tool_call`, `usage`, `stop`, `done`, `error`).

- OpenAI: tool-call fragments are accumulated by `index`; system prompt is a
  system message; `max_completion_tokens` on the official API.
- Anthropic: `input_json_delta` is assembled per content block; input tokens
  come from `message_start`; history system messages are lifted into `system`;
  consecutive tool results share one user turn.
- Gemini: key in the `x-goog-api-key` header; `thoughtSignature` is stored with
  the tool call and echoed back; thought parts are reasoning, not answer text;
  tool schemas are reduced to Gemini's OpenAPI subset.

Provider choice: an explicitly requested model always wins; it is routed to a
configured provider of its family, else to an OpenAI-compatible relay, else to
the family's native adapter with a domain-bound vault key.

## Chat engine (`server/src/chat/engine.ts`)

- Messages form a tree (`parent_id`). Each step's assistant message is the
  child of the previous step's last tool result, so a branch is always one
  connected chain; regenerate and edit create sibling branches.
- One assistant message per step carries all of that step's tool calls,
  followed by one tool message per call.
- Context: walk the branch, and when it exceeds the model window minus system
  prompt/tools/reply budget, summarise the oldest part. The stored summary
  records which message it covers and is reused only on branches that contain
  it. The kept tail never starts on an orphaned tool result.
- Spend caps are checked before the turn and before every step.
- Client disconnect aborts the turn; partial output is kept.

## Permissions

Modes: `readonly` (read-only tools only), `smart` (dangerous tools wait for an
owner decision in the approvals inbox / inline in chat, and run only when
**approved**), `root` (no approvals). The effective mode is the agent's mode
when running as an agent, else the project's. API-token clients can only
restrict it and are capped by the `external_permission_mode` setting; nested
`agent_call`s can never exceed the caller's mode, are depth-limited (3) and
cycle-checked. Background runs (tasks, schedules, group chats) never block on
approvals: risky calls are queued and reported.

## Tools

web_fetch / http_request go through `safeFetch`: http(s) only, no embedded
credentials, every resolved address must be public (IPv4 + IPv6 incl.
IPv4-mapped/NAT64/6to4), redirects are followed manually and re-checked per
hop (credentials dropped across origins), 30 s timeout, size caps. Residual
risk: DNS rebinding between the check and fetch's own lookup.

Others: web_search (Tavily / Serper / Jina / SearXNG), file_list/read/search/write/edit/
delete (versioned, soft delete), memory_*, kb_search, skill_load/write,
code_run (QuickJS sandbox, memory/time/stack limits; unavailable on Workers),
image_generate, subagent, todo (per conversation), ask_user (real question
in the inbox), agent_call, and remote MCP tools (`mcp__server__tool`, always
approval-gated).

## Memory and knowledge bases

Embeddings live in an untyped `vector` column, so any provider dimension works;
partial HNSW indexes exist for 384/768/1024/1536 (vector) and 3072 (halfvec),
and every query filters on `vector_dims` so vectors from another model never
collide. Knowledge-base search fuses vector and full-text results (tsvector
OR-query, CJK split into bigrams, GIN index) with Reciprocal Rank Fusion, then
optionally reranks. Ingest chunks text server-side and embeds it when an
embedding provider is configured (otherwise full-text only).

## Console, tasks, A2A, MCP

- Tasks are claimed atomically (`FOR UPDATE SKIP LOCKED`) respecting
  dependencies and concurrency groups, executed by the background tick, with
  lease expiry and up to 3 attempts.
- Group chats: round robin, LLM moderator, or @mention-only; "next speaker"
  runs one agent turn over the recent transcript.
- A2A JSON-RPC at `/api/a2a` (`message/send`, `tasks/send`, `tasks/get`,
  `agents/list`) plus an agent card at `/api/a2a/agent-card`.
- Aegis as an MCP server at `/api/mcp-server` (Streamable HTTP, JSON responses,
  batches); clients authenticate with an API token.
- MCP client: one session per server (re-initialised on 404), protocol header
  on every request, JSON or SSE responses, private hosts only when allowed.

## Scheduler

Rules: once, interval, daily, weekly, 5-field cron (names, ranges, steps,
Vixie dom/dow OR). Time-zone aware; a skipped DST wall time shifts forward by
the gap, a repeated one runs once. A tick claims a run (unique
schedule+slot), advances `next_run_at` *before* executing, runs the payload
prompt (optionally as an agent) and records done/failed. One-off schedules
disable themselves.

## Usage and spend caps

Every model call (chat, summaries, sub-agents, moderator, embeddings, images)
is recorded with an estimated cost; prices are overridable via the
`model_prices` setting. Daily/monthly caps (UTC) block further generation.

## Backup / restore

JSON dump of application tables to object storage (secrets stay encrypted).
Restore validates the file, then deletes and re-inserts everything inside one
transaction, converting values per column type — a failed restore changes
nothing. Owner, API tokens, login throttling and job history are not included.

## Tests

`npm test` (unit, no database needed) and `npm run test:integration` (starts
PGlite — Postgres + pgvector in WASM — and runs the real queries, migrations,
auth, scheduler, task claiming, chat engine and backup round-trip).
