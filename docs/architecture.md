# Aegis AI Architecture

Aegis AI is a self-hosted, single-user AI agent workspace. It runs as ONE
Node.js process in a single Docker container exposing a single port (web UI +
API + background worker + scheduler). All persistence is provided by Neon:
PostgreSQL for relational data + vector search, and Neon Object Storage
(S3-compatible) for files and attachments.

## High-level layout

```
                    ┌──────────────────────────────────────────────┐
   browser (PWA) ──▶│  single Node process (Hono)                  │
                    │  ┌────────────────────────────────────────┐  │
                    │  │ Hono HTTP API   (web UI + REST + SSE)  │  │
                    │  │ Background worker (async jobs, agents) │  │
                    │  │ Scheduler        (cron, DST, leases)   │  │
                    │  └───────┬────────────────────┬───────────┘  │
                    │          │                    │              │
                    └──────────┼────────────────────┼──────────────┘
                               │                    │
                    ┌──────────▼──────┐   ┌─────────▼──────────┐
                    │ Neon Postgres    │   │ Neon Object Storage │
                    │ @neondatabase/   │   │ S3-compatible       │
                    │ serverless HTTP   │   │ SigV4 (aws4fetch)   │
                    │ Drizzle ORM      │   │ presigned + multipart│
                    │ pgvector +        │   └─────────────────────┘
                    │ tsvector          │
                    └──────────────────┘
```

## Process model

Single process, three cooperating loops:

1. **HTTP**: Hono app serving the static `web/dist` build, REST under
   `/api`, SSE for chat streaming (`/api/chat/:id/stream`).
2. **Worker**: a queue drained in-process (a minimal in-memory queue table or
   a `jobs` Postgres table). Agent runs, async tool payloads, and scheduled
   task execution are dispatched here.
3. **Scheduler**: a DST-aware cron tick (see `scheduler/cron.ts`) that claims
   due scheduled tasks with a lease (`pg_advisory_lock` / `FOR UPDATE
   SKIP LOCKED`) so duplicates never run even if the container restarts.

## Configuration split

Only 5 things come from environment variables (see `.env.example`):

| Env var | Purpose |
|---------|---------|
| `DATABASE_URL` | Neon Postgres connection (HTTP driver) |
| `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | Neon Object Storage |
| `ENCRYPTION_KEY` | master key for AES-256-GCM secret vault (32 bytes, base64) |
| `SESSION_SECRET` | JWT signing secret (owner auth) |
| `OWNER_PASSWORD` | initial/master owner password (PBKDF2 hash stored in DB on first run) |

Everything else — providers, models, MCP servers, skills, permissions, memory
settings, schedules — is configured in the web UI and stored encrypted in the
database.

## Data layer

### Database (Neon Postgres via @neondatabase/serverless HTTP driver + Drizzle)

- Drizzle ORM with generated migrations embedded in the image; migrations run
  automatically on startup (`migrate.ts`).
- `pgvector` extension provides embeddings. A **partial HNSW index per
  dimension** is used so we can support different embedding dimensions (384,
  768, 1024, 1536, 3072) without index collision:

  ```sql
  CREATE INDEX emb_hnsw_1536 ON knowledge_chunks
    USING hnsw (embedding vector_cosine_ops)
    WHERE embedding IS NOT NULL AND vector_dims(embedding) = 1536;
  ```
- Full-text search uses Postgres `tsvector`. For CJK text, CJK is
  **split into bigrams app-side** before being fed to `to_tsvector`, so Neon
  needs no extra extension. English goes through standard `english` config.
- Hybrid search fuses vector cosine similarity and `ts_rank` with **RRF**
  (Reciprocal Rank Fusion). Optional reranking by a configured provider
  (Jina / Cohere / Voyage) applied on top.
- ENcryption at rest for secrets via the vault (below).

### Object storage (Neon Object Storage, S3-compatible)

- `aws4fetch` signs SigV4 requests. The S3 endpoint is pointed at the Neon
  branch endpoint; auth with a Neon credential.
- The browser uploads directly with **presigned URLs** — the server signs a
  PUT (simple) or initiates/create + upload-part + complete for **multipart**
  over 128 MB. The browser streams parts with signed part URLs.
- Files have a `key`, `bucket`, `size`, `hash`, `mime`, and `version`
  integer. Every overwrite/delete writes a new `file_versions` row so any
  version is restorable. Deletes are soft (retained in `file_versions`).

## Auth

- Single owner. On first run the `OWNER_PASSWORD` is hashed with
  **PBKDF2** (SHA-256, ~210k iterations, per-user salt) and stored.
- Login issues a **JWT signed with HMAC-SHA256** (WebCrypto, symmetric) and
  sets it as an HttpOnly, Secure (when TLS), SameSite=Strict cookie.
- Session is an encrypted cookie; server verifies signature + expiry on every
  request. All routes behind `authMiddleware`.

## Secrets vault

- UI stores provider/API keys (OpenAI, Anthropic, Gemini, Jina, Cohere,
  Voyage, MCP auth, etc.) in the `secrets` table.
- Values are encrypted with **AES-256-GCM using WebCrypto** under the master
  `ENCRYPTION_KEY`. Each secret has a random 12-byte IV; the ciphertext +
  IV + auth tag are stored. Plaintext never touches the DB.
- Keys are **bound to allowed domains** (e.g. only sent to
  `api.openai.com`). The model never sees real values — tools request a key
  by role and the server injects it into the outbound request only.

## LLM adapters

Three protocols implemented on native `fetch` (no vendor SDK):

- `openai` — Chat Completions and Responses.
- `anthropic` — Messages (SSE events).
- `gemini` — generateContent (+ streaming).

Adapters normalize to a common `LlmAdapter` interface:

```ts
interface LlmAdapter {
  stream(messages, opts): AsyncIterable<LlmEvent>;
  // LlmEvent = { type: 'delta' | 'reasoning' | 'tool_call' | 'done' | 'error', ... }
}
```

Tool calling is normalized across providers into a single `tool_call` event
shape.

## Chat engine

- Conversations are **branchable**: a message has a `parent_id`; a reply to a
  non-leaf message creates a new branch. Each branch is addressable.
- `regenerate` re-runs the last assistant turn; `edit` inserts a revised user
  message as a new branch.
- Streaming: SSE pushes markdown deltas; the client renders incrementally.
  The chat page lazy-loads heavy renderers: `react-markdown` + `remark-gfm`
  + `rehype-highlight` (syntax highlighting), `katex` (math), and `mermaid`
  (diagrams), all via dynamic `import()`.
- Tool calls render as cards with status (pending/running/done/error) and
  collapsible input/output. Reasoning turns are collapsible too.
- Export supports Markdown and JSON (tree of branches).

## Tools

`tools/registry.ts` defines a typed tool registry:

```ts
interface Tool {
  name: string;
  description: string;
  schema: JSONSchema;          // parameter schema
  run(input, ctx): Promise<ToolResult>;
  permission: 'safe' | 'project' | 'dangerous';
}
```

Permission gate: on the server, before executing any tool with
`permission: 'dangerous'` (file write/delete, http_request to non-allowlisted
hosts, subagent, code_run in some modes), the engine checks the project's
permission mode (`ask` → approval inbox, `allow` → bypass, `deny` → block).
Approvals are surfaced to the UI's unified **approvals inbox**.

Built-in tools cover the requested surface and are grouped in
`tools/`:

- `web_search`, `web_fetch` — web_fetch has **SSRF protection**: only
  public IPs reachable, blocks link-local/private/loopback/reserved ranges,
  resolves DNS and rejects private IPs, caps redirect jumps and body size.
- `file_list/read/search/write/edit/delete` — operate in the project's file
  space, versioned via object storage for write/delete.
- `kb_search` — hybrid RAG search (above). `memory_*` — three scopes.
- `skill_load`, `skill_write` — SKILL.md format.
- `code_run` — server-side JS through **quickjs-emscripten** (no network,
  time/memory limits); Python executes in-browser via **Pyodide**.
- `http_request` — uses the **secret vault**; model never sees secrets.
- `image_generate` — configured image provider. `subagent`, `todo`,
  `ask_user`.

## Memory

- Three scopes: global / project / conversation, each an embedding-indexed
  collection (with a scope filter + metadata).
- **Top-K semantic recall every turn**: memory is queried before each
  assistant generation and injected into the system context.
- **Auto-extraction**: after each conversation, a background job summarizes
  and writes durable memories.
- **Auto-summarization**: long conversations (> token budget) are summarized
  and the summary loads as context.

## Console (multi-agent)

- An **agent** is bound to a project (own instructions/model/permission).
- **Task dispatch**: tasks carry dependencies, priority, concurrency limits;
  the worker runs a scheduler over a `tasks` table respecting those.
- **Group chats**: `@mentions`; two orchestration modes — round-robin and
  moderator (moderator agent picks the next speaker).
- Unified **approvals inbox** aggregates tool-approval requests across agents.
- Remote agents via the open **A2A protocol** (JSON-RPC 2.0 over
  HTTP/SSE); Aegis AI can register as an A2A agent and call remote ones.

## Scheduler

- Own cron/time-zone parser, **DST-aware** using IANA tz data (Intl).
  Supported schedules: once / interval / daily / weekly / cron.
- **Lease-based claiming**: a scheduled run inserts a `job_runs` row with
  `lease_token` (uuid) and expiry using an atomic
  `INSERT ... ON CONFLICT` + `pg_advisory_xact_lock`, so a crash/restart
  cannot double run. The claim is checked before and during execution; a
  lease is renewed by the heartbeat for long jobs.

## Usage dashboard

- Token + cost events recorded per call: by date/model/conversation/project/
  kind. Costs come from each provider's latest known price table (a small
  config map, editable in UI).
- Daily & monthly spend caps with an 80% warning flag; when a cap is hit,
  generation for the affected scope is blocked (owner can raise).

## Backup / restore

- One-click full backup: exports all app tables (settings, conversations,
  files + versions, KB, memory, skills, MCP, schedules, secrets) to a single
  JSON payload that is written to object storage. Files/versions are also
  backed up (their object keys + metadata; blobs already live in storage).
- Restore: upload/select a backup; server validates schema version, restores
  rows, and restores file metadata. Secrets stay encrypted; a restore into a
  fresh instance with the same `ENCRYPTION_KEY` keeps them usable.

## Web (React + Vite + Tailwind + shadcn/ui)

- Static build served by Hono. PWA (manifest + service worker) for offline.
- Heavy modules lazy-loaded (markdown, mermaid, KaTeX, PDF parsing, DOCX).
- **i18n**: every UI string goes through a key-based `t(key)` catalog with a
  locale registry. English is the only shipped locale; adding a locale =
  adding a locale file, no code changes.

## Observability & security

- Structured JSON logs (pino) per request with request id.
- Error handling: centralized error middleware returning consistent JSON;
  no stack traces leaked to clients.
- SSRF guard on web_fetch and http_request; permission gates on dangerous
  tools; secrets never logged or returned.
- Rate limiting on auth endpoints; constant-time comparison for passwords.

## Container footprint

- Single `FROM node:22-alpine` stage; multi-stage build: web build, server
  build, then a slim `node:22-alpine` runtime. Files under `/home/user`,
  `/workspace` are not needed at runtime (data lives in Neon) so they are not
  copied. No heavyweight daemons; the single Node process owns everything.
