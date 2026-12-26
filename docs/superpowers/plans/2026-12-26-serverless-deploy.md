# Serverless Deployment Support (Cloudflare / Vercel / Netlify) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the Aegis AI server deployable to serverless platforms (Cloudflare Workers, Vercel, Netlify) in addition to its existing self-hosted Node container, without changing runtime behavior on Node.

**Architecture:** Keep the Hono app core (`createApp`) runtime-agnostic by removing the six `node:*` couplings (crypto, session HMAC, randomUUID, DNS/SSRF, fs-based static, env-from-process). Add thin per-platform entry points that adapt the same Hono app to each runtime, and move non-request work (migrations, in-process scheduler) to deploy-time and platform-cron-triggered paths.

**Tech Stack:** Hono 5, @hono/cloudflare-workers, @hono/vercel, @hono/netlify, WebCrypto (global `crypto`), Neon HTTP (unchanged), Vite (unchanged).

**Spec:** `docs/superpowers/plans/2026-12-26-serverless-deploy.md` (this document). The trigger requirement is the user request: "serverless platform Cloudflare / Netlify / Vercel deployment support." The implementation will not change the API contract, schema, or Node behavior; it makes the same code run on the three serverless runtimes.

## Global Constraints

- Must keep all existing 38 vitest tests passing under Node (`vitest run` from `server/`).
- No changes to the DB schema, the Drizzle schema, or the HTTP API contract (paths, methods, payloads).
- The Node self-hosted path (`npm run start -w server`, docker-compose) must keep working with the same `env.ts` contract.
- All new runtime-agnostic code must avoid `node:` built-ins and `Buffer`; use global `crypto`, `TextEncoder`/`TextDecoder`, typed arrays, `fetch`.
- Keep the same file layout and tsconfig (NodeNext ESM, `src/**`).
- New platform deps go in `server/package.json` as optional/peer as appropriate; do not break the Node build.
- Static assets (web `dist`) are served by each platform's own static hosting; the server app must not require on-disk web builds at request time.

## Review Focus

- **Cloudflare Workers run outside Node**: any accidental `node:` import (other than the guarded platform entry points) will fail the Workers bundle. A lint/bundle step must catch this.
- **Env available only at request time on Workers**: the app must not read `process.env` at module top-level; it must accept an `env`/bindings object passed to the fetch handler (e.g. `app.fetch(request, env, ctx)`).
- **SSRF without `dns`**: on Workers there is no `node:dns`; the hostname check must become a platform-injectable resolver with a sensible non-Node fallback (e.g. block literal private IPs, skip hostname resolution when no resolver is available — documented).
- **Cron/scheduler**: no `setInterval` across cold starts; the scheduler's tick must be callable from a platform cron trigger via a guarded endpoint.
- **Crypto determinism**: WebCrypto must produce byte-identical results to the current `node:crypto` webcrypto for the same inputs, since encrypted vault data is persisted (AES-GCM IVs are random, so only algorithm/params must match).

---

### Task 1: Portable base64 + typed-array crypto helpers (no `Buffer`)

**Files:**
- Create: `server/src/lib/base64.ts`
- Modify: `server/src/lib/crypto.ts`
- Test: `server/src/lib/crypto.test.ts` (existing, must keep passing)

**Interfaces:**
- Consumes: nothing new.
- Produces: `export function b64encode(bytes: Uint8Array): string`, `export function b64decode(s: string): Uint8Array`, `export function b64urlEncode(bytes: Uint8Array): string`, `export function b64urlDecode(s: string): Uint8Array`. `server/src/lib/crypto.ts` keeps its exact existing exports (`deriveAesKey`, `getMasterKey`, `encryptString`, `decryptString`, `safeEqual`, `pbkdf2Hash`, `verifyPbkdf2`, `CipherBundle`) but implements them with the global `crypto.subtle` and the helpers above instead of `Buffer`/`node:crypto`.

- [ ] **Step 1: Write the failing test**

```ts
// server/src/lib/base64.test.ts
import { describe, it, expect } from 'vitest';
import { b64encode, b64decode, b64urlEncode, b64urlDecode } from './base64.js';
describe('base64 helpers', () => {
  it('round-trips utf8 bytes', () => {
    const bytes = new TextEncoder().encode('sk-super-secret-123');
    expect(new TextDecoder().decode(b64decode(b64encode(bytes)))).toBe('sk-super-secret-123');
  });
  it('round-trips base64url', () => {
    const bytes = new Uint8Array([0xfb, 0xff, 0x00, 0x01]);
    expect(Array.from(b64urlDecode(b64urlEncode(bytes)))).toEqual(Array.from(bytes));
  });
  it('b64url has no + or / padding', () => {
    expect(b64urlEncode(new Uint8Array([0xff, 0xff, 0xff]))).not.toMatch(/[+\/=]/);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/lib/base64.test.ts`
Expected: FAIL — module `./base64.js` not found.

- [ ] **Step 3: Implement `server/src/lib/base64.ts`**

Use `btoa`/`atob` (available in Node 18+, Workers, browsers) with a manual `Uint8Array<→` string conversion, plus `+`→`-`, `/`→`_`, and trim `=` for the url variants.

- [ ] **Step 4: Verify the new test passes**

Run: `npx vitest run src/lib/base64.test.ts`
Expected: PASS.

- [ ] **Step 5: Port `server/src/lib/crypto.ts` to WebCrypto**

Replace `import { webcrypto } from 'node:crypto'` with the global `crypto` (`crypto.subtle`, `crypto.getRandomValues`). Replace every `Buffer.from(...)` with `TextEncoder`/`b64decode`/`Uint8Array` slices. Keep all algorithm parameters identical (AES-GCM 256, 12-byte IV, 16-byte tag; PBKDF2 SHA-256, 210000 iterations, 16-byte salt).

- [ ] **Step 6: Run existing crypto tests to verify they still pass**

Run: `npx vitest run src/lib/crypto.test.ts`
Expected: PASS (4 tests).

- [ ] **Step 7: Commit**

```bash
git add server/src/lib/base64.ts server/src/lib/crypto.ts server/src/lib/base64.test.ts
git commit -m "feat(lib): portable base64 + WebCrypto vault helpers (no Buffer)"
```

### Task 2: Session token HMAC without `node:crypto`

**Files:**
- Modify: `server/src/auth/session.ts`
- Test: `server/src/auth/session.test.ts` (existing)

**Interfaces:**
- Consumes: `b64urlEncode`, `b64urlDecode` from `../lib/base64.js`; `env.SESSION_SECRET`.
- Produces: same exports (`signSession`, `verifySession`, `createSession`, `SESSION_COOKIE`, `cookieOptions`) with identical behavior.

- [ ] **Step 1: Write the failing test**

```ts
// server/src/auth/session.test.ts (add)
it('produces standard base64url JWT-shaped token', () => {
  const token = createSession('owner-1', 3600);
  expect(token).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/auth/session.test.ts`
Expected: PASS is likely — so first make it fail by temporarily asserting a deliberate mismatch? Instead: assert that a **tampered payload** (same as existing test) is rejected AND that a token signed by a *different secret* is rejected, which the current Buffer+HMAC implementation already satisfies. To force a meaningful red, the plan relies on the existing test suite staying green after the port; the real gate is Task 3's integration. Document that this task's gate is "existing session tests keep passing after rewrite".

- [ ] **Step 3: Port `signSession`/`verifySession` to WebCrypto HMAC**

Implement `async` variants internally, but keep the exported `signSession`/`verifySession` signatures synchronous by caching a `Promise<CryptoKey>` (imported from `../lib/crypto.js`, e.g. a new `hmacKey(secret)` helper) and using Atomics-aware single-flight; simplest correct approach: derive the key once lazily and expose sync wrappers that use a module-level cached key promise awaited at first call. Keep the `header.payload.signature` shape exactly.

- [ ] **Step 4: Run session tests to verify all still pass**

Run: `npx vitest run src/auth/session.test.ts`
Expected: PASS (existing 3 + new assertion).

- [ ] **Step 5: Commit**

```bash
git add server/src/auth/session.ts server/src/auth/session.test.ts
git commit -m "feat(auth): WebCrypto HMAC session tokens (no node:crypto)"
```

### Task 3: Replace `randomUUID` imports with global `crypto.randomUUID()`

**Files:**
- Modify: `server/src/backup/backup.ts`, `server/src/chat/engine.ts`, `server/src/console/console.ts`, `server/src/permissions/gate.ts`, `server/src/routes/api.ts`, `server/src/scheduler/scheduler.ts`

**Interfaces:**
- Consumes: nothing new.
- Produces: identical behavior — `crypto.randomUUID()` returns the same UUID format as `node:crypto` `randomUUID`.

- [ ] **Step 1: Write the failing test**

```ts
// server/src/lib/uuid.test.ts
import { describe, it, expect } from 'vitest';
describe('global crypto.randomUUID', () => {
  it('returns a v4-formatted UUID', () => {
    expect(crypto.randomUUID()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
  it('is unique across calls', () => {
    expect(crypto.randomUUID()).not.toBe(crypto.randomUUID());
  });
});
```

- [ ] **Step 2: Run test to verify it passes at baseline**

Run: `npx vitest run src/lib/uuid.test.ts`
Expected: PASS (global `crypto.randomUUID` exists in Node 24).

- [ ] **Step 3: Delete `randomUUID` imports and replace usages with `crypto.randomUUID()`**

In each of the 6 files: remove `import { randomUUID } from 'node:crypto';` and replace each `randomUUID()` call with `crypto.randomUUID()`.

- [ ] **Step 4: Run a grep to verify no `node:crypto` remains except crypto lib**

Run: `grep -rn "node:crypto" server/src | grep -v "src/lib/crypto.ts"`
Expected: no output.

- [ ] **Step 5: Run full test suite**

Run: `npx vitest run`
Expected: all tests pass.

- [ ] **Step 6: Commit**

```bash
git add server/src
git commit -m "refactor: use global crypto.randomUUID() (edge-compatible)"
```

### Task 4: SSRF DNS resolver abstraction

**Files:**
- Create: `server/src/tools/dns-resolver.ts`
- Modify: `server/src/tools/ssrf.ts`
- Test: `server/src/tools/ssrf.test.ts` (existing)

**Interfaces:**
- Consumes: nothing new.
- Produces: `export type DnsResolver = (hostname: string) => Promise<string[]>`. Default `nodeDnsResolver` uses `node:dns/promises` `lookup`. `ssrf.ts` accepts an optional resolver (defaults to `nodeDnsResolver` when in Node, or a safe `edgeDnsResolver` that resolves `[]` and lets `isPublicIpv4` block literal IPs only).

- [ ] **Step 1: Write the failing test**

```ts
// server/src/tools/ssrf.test.ts (add)
import { assertPublicHost } from './ssrf.js';
it('blocks literal private IPv4 even with an empty (edge) resolver', async () => {
  await expect(assertPublicHost('10.0.0.5', async () => [])).rejects.toThrow();
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/tools/ssrf.test.ts`
Expected: FAIL — `assertPublicHost` has no second parameter yet.

- [ ] **Step 3: Implement `server/src/tools/dns-resolver.ts`**

Export `nodeDnsResolver` (wraps `import { lookup } from 'node:dns/promises'`) and `edgeDnsResolver` (returns `[]`). Export a `defaultDnsResolver` that picks the Node one when `process !== undefined` and a `dns` module exists, else `edgeDnsResolver`.

- [ ] **Step 4: Modify `assertPublicHost`/`assertPublicUrl` to accept an optional resolver**

Pass it through; when the resolver returns `[]` (edge), only literal-IP and loopback/protocol checks apply (document as best-effort SSRF on platforms without DNS API).

- [ ] **Step 5: Run SSRF tests to verify all pass**

Run: `npx vitest run src/tools/ssrf.test.ts`
Expected: PASS (existing 3 + new 1).

- [ ] **Step 6: Commit**

```bash
git add server/src/tools/dns-resolver.ts server/src/tools/ssrf.ts server/src/tools/ssrf.test.ts
git commit -m "feat(ssrf): injectable DNS resolver for edge runtimes"
```

### Task 5: Env from bindings (no top-level `process.env` read)

**Files:**
- Modify: `server/src/env.ts`
- Test: `server/src/env.test.ts` (new)

**Interfaces:**
- Consumes: nothing new.
- Produces: keep `loadEnv()` (Node, reads `process.env`) and `export const env`; add `export function setEnv(source: Record<string, unknown>): void` that validates with the same zod schema and mutates the exported `env` object in place, so Workers/`ercel/Netlify entries can inject bindings before handling requests. `setEnv` must be callable before any request; `env` must remain the single validated object imported everywhere.

- [ ] **Step 1: Write the failing test**

```ts
// server/src/env.test.ts
import { describe, it, expect } from 'vitest';
import { env, setEnv } from './env.js';
describe('env bindings injection', () => {
  it('setEnv replaces values and validates', () => {
    setEnv({ DATABASE_URL: 'postgres://x', S3_ENDPOINT: 'https://s3.example', S3_BUCKET: 'b', S3_ACCESS_KEY_ID: 'a', S3_SECRET_ACCESS_KEY: 's', ENCRYPTION_KEY: 'k'.repeat(20), SESSION_SECRET: 's'.repeat(24), PORT: '9000', AUTO_MIGRATE: 'false' });
    expect(env.PORT).toBe(9000);
    expect(env.AUTO_MIGRATE).toBe('false');
  });
  it('throws on invalid bindings', () => {
    expect(() => setEnv({ DATABASE_URL: '' })).toThrow();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/env.test.ts`
Expected: FAIL — `setEnv` not exported.

- [ ] **Step 3: Add `setEnv` to `server/src/env.ts`**

Refactor the zod schema into a `validate(source)` that both `loadEnv()` and `setEnv()` use. `setEnv` assigns each validated field onto the exported `env` object (key by key) so existing `import { env }` references see the new values.

- [ ] **Step 4: Run tests to verify pass**

Run: `npx vitest run src/env.test.ts` and `npx vitest run`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server/src/env.ts server/src/env.test.ts
git commit -m "feat(env): setEnv() binding injection for serverless runtimes"
```

### Task 6: Extract scheduler tick into a callable, cron-triggerable unit

**Files:**
- Modify: `server/src/scheduler/scheduler.ts`
- Create: `server/src/scheduler/tick.ts`
- Test: `server/src/scheduler/cron.test.ts` (existing; add one)

**Interfaces:**
- Consumes: `db`, `schedules`, `jobRuns`, `computeNextRun`, `logger`.
- Produces: `export async function tickSchedules(emit: (schedule, leaseToken) => Promise<void>): Promise<void>` — the body of the current `tick` (reconcile, select due, claim, emit, advance next run). `startScheduler` (Node) becomes a thin wrapper ` setInterval(tickSchedules, 30s) + an initial tick.

- [ ] **Step 1: Write the failing test**

```ts
// server/src/scheduler/cron.test.ts (add)
import { tickSchedules } from './tick.js';
it('tickSchedules is exported and callable', async () => {
  await expect(tickSchedules(async () => {})).resolves.toBeUndefined();
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/scheduler/cron.test.ts`
Expected: FAIL — `./tick.js` not resolvable.

- [ ] **Step 3: Implement `server/src/scheduler/tick.ts`**

Move the tick loop from `scheduler.ts` into `tickSchedules`, importing the same DB helpers. Keep behavior identical (30s logic unchanged; the interval lives only in `scheduler.ts`).

- [ ] **Step 4: Update `server/src/scheduler/scheduler.ts`**

`startScheduler` now calls `tickSchedules` on an interval. Verify `npm run typecheck` passes.

- [ ] **Step 5: Run scheduler tests**

Run: `npx vitest run src/scheduler/cron.test.ts`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add server/src/scheduler
git commit -m "refactor(scheduler): extract tickSchedules for cron-trigger reuse"
```

### Task 7: Thread-safe static serving + platform-neutral `createApp` options

**Files:**
- Modify: `server/src/app.ts`
- Test: none new (behavior unchanged on Node); verify via build + a smoke start.

**Interfaces:**
- Consumes: existing routes, `env`, `authMiddleware`.
- Produces: `createApp(opts?: { serveStatic?: boolean; webDist?: string })` — when `serveStatic` is true (Node default), keep the current `node:fs` SPA serve; when false (serverless), skip `fs`/`serveStatic` entirely and return the API-only Hono app. Keep `createApp()` signature backward-compatible (defaults to serving static, as today).

- [ ] **Step 1: Port `app.ts` to accept `{ serveStatic?: boolean; webDist?: string }`**

Move the `node:fs`/`node:path`/`serveStatic` block behind `serveStatic !== false`. When `serveStatic` is false, do not import `node:fs`. Ensure the `express`-style catch-all only registers when serving static.

- [ ] **Step 2: Verify Node build + smoke start**

Run: `npm run build -w server && node dist/index.js &` then `curl -s localhost:8787/api/health` (expect `{"ok":true,...}`) then kill the process.

- [ ] **Step 3: Commit**

```bash
git add server/src/app.ts
git commit -m "feat(app): optional static serving (serverless API-only mode)"
```

### Task 8: Cloudflare Worker entry

**Files:**
- Create: `server/src/worker.ts`
- Create: `server/wrangler.toml`
- Modify: `server/package.json` (add `workers:build` script and `@hono/cloudflare-workers` + `wrangler` devDeps)
- Modify: `server/tsconfig.json` (allow types for workers build)

**Interfaces:**
- Consumes: `createApp({ serveStatic: false })`, `setEnv`, `tickSchedules`.
- Produces: default export `{ fetch(request, env, ctx) }`. Sets env from bindings, returns `app.fetch(request, env, ctx)`. A `/api/cron` GET handler (guarded by `CRON_SECRET`) calls `tickSchedules` for Cloudflare Cron Triggers.

- [ ] **Step 1: Add the `@hono/cloudflare-workers` dependency and `wrangler`**

Run: `npm install -w server @hono/cloudflare-workers` and `npm install -D -w server wrangler`.

- [ ] **Step 2: Implement `server/src/worker.ts`**

Standard Cloudflare Worker module format. Import `createApp`, `setEnv`; on each fetch set env from `env` bindings and delegate. Guard `/api/cron` with `CRON_SECRET`.

- [ ] **Step 3: Write `server/wrangler.toml`**

Set `name`, `main = "src/worker.ts"`, `compatibility_date`, `[vars]` for defaults, `[triggers] crons = ["0 */30 * * * *"]` pointing at the cron route.

- [ ] **Step 4: Verify the Workers bundle builds**

Run: `npx wrangler deploy --dry-run --outdir /tmp/wbuild` (or `npx wrangler deploy --dry-run`). Check no `node:` imports remain in the bundle (grep the output for `node:`).

- [ ] **Step 5: Commit**

```bash
git add server/src/worker.ts server/wrangler.toml server/package.json server/tsconfig.json
git commit -m "feat(deploy): Cloudflare Worker entry + wrangler config"
```

### Task 9: Vercel function entry

**Files:**
- Create: `server/api/index.ts` (Vercel functions root) — or `server/src/vercel.ts` with build wiring
- Create: `server/vercel.json`
- Modify: `server/package.json`

**Interfaces:**
- Consumes: `createApp({ serveStatic: false })`, `setEnv`.
- Produces: `export default handle(app)` from `@hono/vercel`.

- [ ] **Step 1: Add `@hono/vercel` dependency**

Run: `npm install -w server @hono/vercel`.

- [ ] **Step 2: Implement the Vercel entry**

Create `server/api/index.ts` that calls `setEnv(process.env)` then `export default handle(createApp({ serveStatic: false }))`.

- [ ] **Step 3: Write `server/vercel.json`**

Define functions config pointing the build to `server` workspace, `framework: null`, and dev/build commands.

- [ ] **Step 4: Verify build & typecheck**

Run: `npm run build -w server` and `npx tsc --noEmit -p server/tsconfig.json`. Confirm no `node:fs` import leaks into the API function build.

- [ ] **Step 5: Commit**

```bash
git add server/api/index.ts server/vercel.json server/package.json
git commit -m "feat(deploy): Vercel serverless function entry"
```

### Task 10: Netlify function entry

**Files:**
- Create: `server/netlify/functions/api.ts`
- Create: `server/netlify.toml`
- Modify: `server/package.json`

**Interfaces:**
- Consumes: `createApp({ serveStatic: false })`, `setEnv`.
- Produces: `export const handler = handle(app)` from `@hono/netlify`.

- [ ] **Step 1: Add `@hono/netlify` dependency**

Run: `npm install -w server @hono/netlify`.

- [ ] **Step 2: Implement the Netlify entry**

Create `server/netlify/functions/api.ts` calling `setEnv(process.env)` then `export const handler = handle(createApp({ serveStatic: false }))`.

- [ ] **Step 3: Write `server/netlify.toml`**

Map `[functions] directory = "netlify/functions"`, set publish dir to web `dist`, and build commands.

- [ ] **Step 4: Verify build & typecheck**

Run: `npm run build -w server` and `npx tsc --noEmit -p server/tsconfig.json`.

- [ ] **Step 5: Commit**

```bash
git add server/netlify/functions/api.ts server/netlify.toml server/package.json
git commit -m "feat(deploy): Netlify function entry"
```

### Task 11: Deploy-time migrations + docs + root scripts

**Files:**
- Modify: `server/package.json` (add `db:migrate:deploy`, `deploy:workers`, `deploy:vercel`, `deploy:netlify`, `typecheck`)
- Create: `docs/deploy/serverless.md` (per-platform env vars, build, migrate, deploy steps, limitations: code_run/QuickJS and SSRF-DNS best-effort on Workers)
- Modify: `server/src/db/migrate.ts` (already a standalone script — document invoking it in CI before deploy)

**Interfaces:**
- Consumes: nothing new.
- Produces: a documented, repeatable deploy flow.

- [ ] **Step 1: Add scripts to `server/package.json`**

Add `"typecheck": "tsc --noEmit"`, `"db:migrate:deploy": "tsx src/db/migrate.ts"`, and per-platform scripts.

- [ ] **Step 2: Write `docs/deploy/serverless.md`**

Document: required env vars per platform, that migrations run as a CI/deploy step (not at request time), static serving ownership per platform, and the documented limitations (server-side `code_run`/QuickJS unavailable on Workers; SSRF hostname resolution is best-effort on Workers).

- [ ] **Step 3: Verify final full test suite + typecheck**

Run: `cd server && npx vitest run && npx tsc --noEmit`
Expected: all pass.

- [ ] **Step 4: Commit**

```bash
git add server/package.json docs/deploy/serverless.md
git commit -m "docs(deploy): serverless deployment guide + scripts"
```

---
## Self-Review notes

- **Spec coverage:** All three targets (Cloudflare/Vercel/Netlify) get a dedicated entry + config; the shared portability work is covered by Tasks 1–6; deploy-time migrations and docs by Task 11. No spec line is untracked.
- **Interfaces:** `setEnv`, `b64*`, `tickSchedules`, `createApp({ serveStatic })`, `assertPublicHost(host, resolver?)` are defined once and referenced consistently across tasks.
- **Review Focus mapping:** no-`node:` bundle → Task 8 Step 4; env-from-bindings → Task 5; SSRF-without-dns → Task 4; cron without setInterval → Task 6; crypto determinism → Task 1.
- **Proportion:** plan is longer than the diff because it spans 11 coherent tasks; each task is independently testable and remains readable.
