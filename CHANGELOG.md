# Changelog

## Unreleased

- PDF and Word (.docx) text extraction (pure JS on every target: unpdf, fflate): chat attachments are inlined as text, `file_read` returns the text, knowledge bases can index them (from Files or straight from your computer).
- Per-chat system prompt (Options → applied after project/agent instructions) and pinned chats (listed first).
- Light theme: Settings → Appearance (light / dark / system), stored in the browser; all colors are CSS variables.
- Import chats from the Markdown export or JSON; prompt library in the composer (save, edit, delete, insert).
- MCP OAuth 2.1 for remote servers: protected-resource / authorization-server discovery, dynamic client registration (or a client id you enter), PKCE with a callback route, token refresh; tokens are kept encrypted in the Secrets Vault. Header tokens work as before.
- Fix: chat history no longer disappears while a reply with tool calls is streaming (`tool_result` events carry their `parentId`, the client keeps the branch connected; also for regenerate/edit).
- Fix: a chat whose stream dropped (or that you open/refresh while it runs) keeps following the answer until it ends, and Stop works, on serverless/multi-instance hosts too: the running turn's heartbeat and stop request are kept on the conversation row (`turn_id`, `turn_heartbeat_at`, `turn_stop_requested`) instead of only in one instance's memory. Run `npm run db:migrate` before deploying Workers/Vercel/Netlify.

## 1.2.0 — usability pass

- Chat attachments: attach, paste or drop images and files; images go to the model as image input (all three API formats), text files are inlined, other files are referenced for file_read. Attachments live in the chat's own file space.
- Chat search across titles and message text; move a chat to another project; code blocks show their language and a Copy button.

- Streaming survives reverse proxies (no-transform / X-Accel-Buffering headers, padding, heartbeat); turns keep running and are saved if the browser disconnects, with automatic catch-up in the UI; explicit Stop.
- Chat window redesign: your message shows instantly, typing indicator, centred conversation, auto-growing composer, rename chats, timestamps; selectors show the project/agent defaults that apply; regenerate/edit keep the chosen agent.
- Smart mode no longer asks for everyday work: file writes in the chat's own project (versioned), memory, code, image/sub-agent calls run directly; it asks for deleting files, HTTP requests that send data or use a secret, and MCP tools not marked read-only. New Tools page lists every tool and lets you set each to default / always run / always ask / off; agents can be limited to chosen tools.
- Settings → Run limits: tool steps per permission mode, default max output tokens, context window per model.
- Files: in-app preview (images, PDF, audio, video, Markdown, CSV, text/code) and .zip download of a whole space or folder.

- Built-in agents (Writer, Coder, Researcher, Translator, Data Analyst, Proofreader) created on first use, restorable; every agent has temperature / top P / max output tokens that are sent on each request (verified per API format).
- Migrations: the idempotent schema file is re-applied when it changes (checksum), so upgrades reach existing databases.

- Settings: chat providers have no built-in vendors (API format + your Base URL + key), several models per provider, Fetch models with real errors, Test, per-provider save/delete; one embedding and one rerank service with Test; keys typed directly and stored encrypted.
- Agents page (create/edit, model, project, permissions); chat agent picker only when agents exist; deep links from Projects/Agents into Chat.
- Projects show their chats/files/knowledge bases and open a new chat or their files.
- Files: one file space per project plus General, stored under `files/<project|general>/…`; the assistant can only read/write the current chat's space; folders, breadcrumbs, rename/delete.
- Knowledge bases: shared (all chats) or per project; `kb_search` only sees the chat's project and shared bases; add content straight from Files.
- Skills: Agent Skills format enforced (name, description ≤1024, matching front matter), form editor + raw SKILL.md + import, limit a skill to agents and/or models.
- Search: Tavily, Serper, Jina, SearXNG. Every page explains what it is for and shows an empty state; deletes ask first; grouped navigation.

## 1.1.0 — review fixes

### Security
- Denied approvals no longer execute the tool; only `approved` runs it. Expired/aborted approvals are marked `expired`.
- SSRF: manual redirects re-checked per hop, credentials dropped across origins, full IPv4/IPv6 block list (IPv4-mapped, NAT64, 6to4, CGNAT, multicast…), timeouts and body caps; DNS-over-HTTPS on Workers.
- Vault: domain binding is enforced for name, kind and id lookups; provider keys are only sent to their configured host; `http_request` output is scrubbed of the secrets it used.
- `/api/auth/me` requires a session; login throttling (Postgres-backed); constant-time JWT check with pinned header; session revocation (password change, log out everywhere); single-owner guarantee; no default owner password; weak/placeholder env values rejected at startup.
- Request validation (zod) on every route: no mass assignment, UUID checks, reserved settings protected, upload keys restricted to `files/` and verified in storage, restore requires explicit confirmation.
- API tokens for MCP/A2A clients with a configurable permission cap; nested agent calls can't escalate, are depth-limited and cycle-checked; CSRF guard for cookie sessions.

### Data integrity
- Raw SQL results read via `rows` everywhere (memory recall, KB search, usage, caps and status were silently empty).
- Backup/restore rewritten: correct format, type-aware values, one transaction (a failed restore changes nothing), v1 backups still readable.
- Schema merged into one idempotent migration (`0001_schema.sql`) that also upgrades old databases; any embedding dimension supported with per-dimension HNSW indexes; transactional migration runner that understands comments and dollar quoting.
- Folder rename/delete scoped to the project, LIKE wildcards escaped, files inside soft-deleted.

### Agent / chat
- Tool calling fixed for OpenAI (fragments by index), Anthropic (`input_json_delta`) and Gemini (tool names, `thoughtSignature`, thought parts); correct system prompt and token params; usage and stop reasons reported.
- Engine: one assistant message per step, connected message tree, branch-safe compression, spend caps enforced before every step, abort on disconnect, agent instructions/model/mode applied, invalid tool JSON reported to the model.
- Scheduler: once-schedules run once, slots advance before execution, payload prompts actually run (Node, Workers, Vercel, Netlify), fast DST-correct cron with validation.
- Tasks are claimed atomically and executed; group chats can step (round robin / moderator / mention); A2A replies no longer duplicated.
- MCP client sessions, protocol header, SSE parsing, remote tools exposed to the model; MCP server batches and permission caps.
- New/working tools: web_search (Tavily/Brave/Serper), file_write/edit/delete, real file_read, ask_user, per-conversation todo; usage recorded for every paid call.

### Deployment
- Cloudflare Workers boots (no env/process access at import time; Static Assets; valid cron). Vercel and Netlify routing, SPA fallback, cron and function limits fixed.
- Dockerfile added; root lockfile; Node graceful shutdown.

### Web
- New chat: first message works, branches/regenerate/edit, inline approvals and questions, model/mode/agent pickers, export.
- Uploads work (correct key and Content-Type), file versions/restore, KB ingest, memory scopes, skills editor, schedules form, console (agents, tasks, approvals, group chats), Settings page (providers, search, image, permissions, password), API tokens, PWA fixes, code highlighting/KaTeX/Mermaid.

### Tests
- Unit tests no longer need a database; regression tests for every fix above; `npm run test:integration` runs against real Postgres (PGlite + pgvector).
