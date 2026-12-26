import { z } from 'zod';

/**
 * The ONLY values read from the environment. Everything else is configured in
 * the web UI and stored encrypted in the database.
 *
 * This module must stay free of Node built-ins and must never touch
 * `process` at module scope: on Cloudflare Workers there is no `process`
 * global, and platform bindings only arrive per request via setEnv().
 */

const WEAK_PASSWORDS = new Set(['change-me-strong-password', 'changeme', 'password', 'admin']);

function decodeB64Length(s: string): number {
  try {
    return atob(s).length;
  } catch {
    return -1;
  }
}

const EnvSchema = z.object({
  DATABASE_URL: z.string().min(1),
  S3_ENDPOINT: z.string().url(),
  S3_BUCKET: z.string().min(1),
  S3_ACCESS_KEY_ID: z.string().min(1),
  S3_SECRET_ACCESS_KEY: z.string().min(1),
  S3_REGION: z.string().default('us-east-1'),
  ENCRYPTION_KEY: z
    .string()
    .refine((s) => decodeB64Length(s) === 32, 'must be 32 random bytes, base64-encoded')
    .refine((s) => !/^A{43}=$/.test(s), 'must not be the all-zero placeholder from .env.example'),
  SESSION_SECRET: z
    .string()
    .min(32, 'must be at least 32 characters')
    .refine((s) => !s.startsWith('CHANGE_ME'), 'must not be the placeholder from .env.example'),
  OWNER_PASSWORD: z
    .string()
    .min(12, 'must be at least 12 characters')
    .refine((s) => !WEAK_PASSWORDS.has(s), 'must not be a placeholder/default password'),
  PORT: z.coerce.number().default(8787),
  CORS_ORIGIN: z.string().default(''),
  COOKIE_CROSS_SITE: z
    .string()
    .default('false')
    .transform((v) => /^(1|true|yes)$/i.test(v)),
  AUTO_MIGRATE: z.string().default('true'),
  NODE_ENV: z.string().default('production'),
  LOG_LEVEL: z.string().default('info'),
  /** Shared secret for /api/cron (platform cron triggers). Optional; cron route is disabled without it. */
  CRON_SECRET: z.string().default(''),
});

export type Env = z.infer<typeof EnvSchema>;

/** process.env when it exists (Node, Vercel, Netlify, Workers+nodejs_compat), else empty. */
function processEnv(): Record<string, unknown> {
  const p = (globalThis as { process?: { env?: Record<string, unknown> } }).process;
  return p?.env ? { ...p.env } : {};
}

let overrides: Record<string, unknown> = {};
let cached: Env | null = null;

/**
 * Inject platform bindings (e.g. Cloudflare env) before anything reads `env`.
 * Call it at the very top of the platform entrypoint, before dynamic-importing
 * the app.
 */
export function setEnv(bindings: Record<string, unknown>): void {
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(bindings)) if (typeof v === 'string' || typeof v === 'number') clean[k] = v;
  overrides = { ...overrides, ...clean };
  cached = null;
}

export function loadEnv(): Env {
  if (cached) return cached;
  const merged: Record<string, unknown> = { ...processEnv(), ...overrides };
  // Hosting panels (Pterodactyl, Pelican…) assign the port as SERVER_PORT.
  if ((merged.PORT === undefined || merged.PORT === '') && merged.SERVER_PORT) merged.PORT = merged.SERVER_PORT;
  const parsed = EnvSchema.safeParse(merged);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid environment:\n${issues}`);
  }
  cached = parsed.data;
  return cached;
}

/** Live binding: always reflects the latest source (lazy; parsed on first property read). */
export const env: Env = new Proxy({} as Env, {
  get(_t, prop) {
    return (loadEnv() as Record<string, unknown>)[prop as string];
  },
});
