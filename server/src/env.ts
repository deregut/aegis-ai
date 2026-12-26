import 'dotenv/config';
import { z } from 'zod';

/**
 * The ONLY values read from the environment. Everything else is configured in
 * the web UI and stored encrypted in the database.
 */
const EnvSchema = z.object({
  DATABASE_URL: z.string().min(1),
  S3_ENDPOINT: z.string().url(),
  S3_BUCKET: z.string().min(1),
  S3_ACCESS_KEY_ID: z.string().min(1),
  S3_SECRET_ACCESS_KEY: z.string().min(1),
  S3_REGION: z.string().default('us-east-1'),
  ENCRYPTION_KEY: z.string().min(20),
  SESSION_SECRET: z.string().min(24),
  OWNER_PASSWORD: z.string().min(8).default('change-me-strong-password'),
  PORT: z.coerce.number().default(8787),
  CORS_ORIGIN: z.string().default(''),
  AUTO_MIGRATE: z.string().default('true'),
  NODE_ENV: z.string().default('production'),
});

export type Env = z.infer<typeof EnvSchema>;

/**
 * Raw source of env values: process.env on Node, platform bindings on edge.
 */
let raw: Record<string, unknown> = process.env;

let cached: Env | null = null;

/**
 * Inject platform bindings (e.g. Cloudflare env, Vercel/Netlify env) before
 * anything reads `env`. On Node this is optional — process.env is already used.
 * Call it at the very top of the platform entrypoint, before dynamic-importing
 * the app (so module-scope readers like db/client.ts and storage.ts see the new
 * values).
 */
export function setEnv(bindings: Record<string, unknown>): void {
  raw = { ...raw, ...bindings };
  cached = null; // invalidate so next access re-parses
}

export function loadEnv(): Env {
  if (cached) return cached;
  const parsed = EnvSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  - ${i.path.join('.')}: ${i.message}`)
      .join('\n');
    throw new Error(`Invalid environment:\n${issues}`);
  }
  cached = parsed.data;
  return cached;
}

/**
 * Live binding: reflects the latest raw source on every property read. This is
 * what modules hold a reference to; after setEnv() the new values are visible
 * even to module-scope readers (as long as they read after setEnv).
 */
export const env: Env = new Proxy({} as Env, {
  get(_t, prop) {
    return (loadEnv() as Record<string, unknown>)[prop as string];
  },
});
