import { db } from '../db/client.js';
import { secrets } from '../db/schema.js';
import { desc, eq, or } from 'drizzle-orm';
import { getMasterKey, encryptString, decryptString } from '../lib/crypto.js';
import { logger } from '../lib/logger.js';
import type { CipherBundle } from '../lib/crypto.js';

export interface SecretRecord {
  id: string;
  name: string;
  kind: string;
  allowedDomains: string[];
  createdAt: Date;
  updatedAt: Date;
}

type SecretRow = typeof secrets.$inferSelect;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function toRecord(r: SecretRow): SecretRecord {
  return { id: r.id, name: r.name, kind: r.kind, allowedDomains: r.allowedDomains, createdAt: r.createdAt, updatedAt: r.updatedAt };
}

export function normalizeDomains(input: unknown): string[] {
  const list = typeof input === 'string' ? input.split(',') : Array.isArray(input) ? input : [];
  return [...new Set(list.map((d) => String(d).trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/^\*\./, '')).filter(Boolean))];
}

/** host === domain or a subdomain of it. */
export function hostMatches(host: string, domains: string[]): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  return domains.some((d) => h === d || h.endsWith('.' + d));
}

export async function listSecrets(): Promise<SecretRecord[]> {
  const rows = await db.select().from(secrets).orderBy(desc(secrets.createdAt));
  return rows.map(toRecord);
}

export interface CreateSecretInput {
  name: string;
  kind?: string;
  value: string;
  allowedDomains?: string[];
}

/** Stores a secret encrypted. Returns the record (never the plaintext). */
export async function createSecret(input: CreateSecretInput): Promise<SecretRecord> {
  const name = input.name.trim();
  if (!name) throw new Error('name required');
  if (!input.value) throw new Error('value required');
  const bundle: CipherBundle = await encryptString(input.value, await getMasterKey());
  const [row] = await db
    .insert(secrets)
    .values({
      name,
      kind: (input.kind ?? 'generic').trim() || 'generic',
      ciphertext: bundle.ciphertext,
      iv: bundle.iv,
      authTag: bundle.authTag,
      allowedDomains: normalizeDomains(input.allowedDomains ?? []),
    })
    .returning();
  return toRecord(row);
}

export async function updateSecret(id: string, input: Partial<CreateSecretInput>): Promise<SecretRecord | null> {
  const [existing] = await db.select().from(secrets).where(eq(secrets.id, id));
  if (!existing) return null;
  const bundle: CipherBundle = input.value
    ? await encryptString(input.value, await getMasterKey())
    : { ciphertext: existing.ciphertext, iv: existing.iv, authTag: existing.authTag };
  const [row] = await db
    .update(secrets)
    .set({
      name: input.name?.trim() || existing.name,
      kind: input.kind?.trim() || existing.kind,
      ciphertext: bundle.ciphertext,
      iv: bundle.iv,
      authTag: bundle.authTag,
      allowedDomains: input.allowedDomains !== undefined ? normalizeDomains(input.allowedDomains) : existing.allowedDomains,
      updatedAt: new Date(),
    })
    .where(eq(secrets.id, id))
    .returning();
  return toRecord(row);
}

export async function deleteSecret(id: string): Promise<boolean> {
  const rows = await db.delete(secrets).where(eq(secrets.id, id)).returning({ id: secrets.id });
  return rows.length > 0;
}

async function decryptRow(row: SecretRow): Promise<string | null> {
  try {
    return await decryptString({ ciphertext: row.ciphertext, iv: row.iv, authTag: row.authTag }, await getMasterKey());
  } catch (err) {
    logger.warn({ err, id: row.id }, 'failed to decrypt secret');
    return null;
  }
}

/**
 * Read a secret the owner attached to one specific configuration row (e.g. an
 * MCP server's token), by id. The row itself is the binding, so no host check;
 * callers must drop the reference when the row's host changes.
 */
export async function readAttachedSecret(id: string): Promise<{ value: string } | { error: 'missing' | 'decrypt' }> {
  if (!UUID_RE.test(id)) return { error: 'missing' };
  const [row] = await db.select().from(secrets).where(eq(secrets.id, id)).limit(1);
  if (!row) return { error: 'missing' };
  const value = await decryptRow(row);
  return value == null ? { error: 'decrypt' } : { value };
}

/**
 * Pure selection logic (exported for tests): which secret may be sent to `host`?
 * Matches by id, name or kind, and ALWAYS requires the host to be in the
 * secret's allowedDomains. A secret with no domains can never be sent by a
 * model-driven tool.
 */
export function pickSecretForHost<T extends { id: string; name: string; kind: string; allowedDomains: string[] }>(rows: T[], ref: string, host: string): T | null {
  const candidates = rows.filter((r) => r.id === ref || r.name === ref || r.kind === ref);
  // exact id/name first, then kind
  candidates.sort((a, b) => Number(b.id === ref || b.name === ref) - Number(a.id === ref || a.name === ref));
  return candidates.find((r) => r.allowedDomains.length > 0 && hostMatches(host, r.allowedDomains)) ?? null;
}

/**
 * Resolve a secret value for an outgoing request to `host` (model-facing
 * paths: http_request placeholders, provider fallbacks). Domain binding is
 * mandatory.
 */
export async function resolveSecretForHost(ref: string, host: string): Promise<string | null> {
  const where = UUID_RE.test(ref) ? or(eq(secrets.id, ref), eq(secrets.name, ref), eq(secrets.kind, ref)) : or(eq(secrets.name, ref), eq(secrets.kind, ref));
  const rows = await db.select().from(secrets).where(where);
  const row = pickSecretForHost(rows, ref, host);
  return row ? decryptRow(row) : null;
}

/**
 * Resolve a secret the OWNER explicitly attached to a configuration (provider,
 * MCP server, search provider) by id or name. If the secret lists allowed
 * domains, `host` must match one of them; a secret with no domains is usable
 * only through such an explicit owner reference.
 */
export async function resolveSecretRef(ref: string | undefined | null, host: string): Promise<string | null> {
  if (!ref) return null;
  const where = UUID_RE.test(ref) ? or(eq(secrets.id, ref), eq(secrets.name, ref)) : eq(secrets.name, ref);
  const [row] = await db.select().from(secrets).where(where).limit(1);
  if (!row) return null;
  if (row.allowedDomains.length && !hostMatches(host, row.allowedDomains)) {
    logger.warn({ id: row.id, host }, 'secret not bound to this host; refusing to send it');
    return null;
  }
  return decryptRow(row);
}

/** Replace any occurrence of the given secret values in text (defence in depth). */
export function redactSecrets(text: string, values: string[]): string {
  let out = text;
  for (const v of values) if (v && v.length >= 4) out = out.split(v).join('[REDACTED]');
  return out;
}
