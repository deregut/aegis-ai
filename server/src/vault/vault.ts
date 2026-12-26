import { db } from '../db/client.js';
import { secrets } from '../db/schema.js';
import { desc, eq } from 'drizzle-orm';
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

export async function listSecrets(): Promise<SecretRecord[]> {
  const rows = await db.select().from(secrets).orderBy(desc(secrets.createdAt));
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    kind: r.kind,
    allowedDomains: r.allowedDomains,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  }));
}

export interface CreateSecretInput {
  name: string;
  kind?: string;
  value: string;
  allowedDomains?: string[];
}

/** Stores a secret encrypted. Returns the record (never the plaintext). */
export async function createSecret(input: CreateSecretInput): Promise<SecretRecord> {
  const key = await getMasterKey();
  const bundle: CipherBundle = await encryptString(input.value, key);
  const [row] = await db
    .insert(secrets)
    .values({
      name: input.name,
      kind: input.kind ?? 'generic',
      ciphertext: bundle.ciphertext,
      iv: bundle.iv,
      authTag: bundle.authTag,
      allowedDomains: (input.allowedDomains ?? []).filter((d) => d.length > 0),
    })
    .returning();
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    allowedDomains: row.allowedDomains,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export async function updateSecret(id: string, input: Partial<CreateSecretInput>): Promise<SecretRecord | null> {
  const existing = await db.select().from(secrets).where(eq(secrets.id, id));
  if (!existing.length) return null;
  const key = await getMasterKey();
  let bundle: CipherBundle;
  if (input.value) {
    bundle = await encryptString(input.value, key);
  } else {
    bundle = { ciphertext: existing[0].ciphertext, iv: existing[0].iv, authTag: existing[0].authTag };
  }
  const [row] = await db
    .update(secrets)
    .set({
      name: input.name ?? existing[0].name,
      kind: input.kind ?? existing[0].kind,
      ciphertext: bundle.ciphertext,
      iv: bundle.iv,
      authTag: bundle.authTag,
      allowedDomains: input.allowedDomains ?? existing[0].allowedDomains,
      updatedAt: new Date(),
    })
    .where(eq(secrets.id, id))
    .returning();
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    allowedDomains: row.allowedDomains,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export async function deleteSecret(id: string): Promise<boolean> {
  const res = await db.delete(secrets).where(eq(secrets.id, id));
  return !!res;
}

/**
 * Resolve a secret value for an outgoing request to `host`. Returns null if
 * no secret is bound to that host. The caller (adapter/tool) injects it into
 * the request headers; the model never sees it.
 */
export async function resolveSecretForHost(kind: string, host: string): Promise<string | null> {
  // If kind looks like a secret name (provider binding), resolve by exact name.
  const byName = await db.select().from(secrets).where(eq(secrets.name, kind)).limit(1);
  if (byName[0]) {
    try {
      const key = await getMasterKey();
      return await decryptString({ ciphertext: byName[0].ciphertext, iv: byName[0].iv, authTag: byName[0].authTag }, key);
    } catch (err) {
      logger.warn({ err, id: byName[0].id }, 'failed to decrypt secret');
      return null;
    }
  }
  const rows = await db.select().from(secrets).where(eq(secrets.kind, kind));
  const hostLower = host.toLowerCase();
  for (const row of rows) {
    const domains = row.allowedDomains.map((d) => d.toLowerCase());
    if (domains.length === 0) continue;
    const hit = domains.some((d) => hostLower === d || hostLower.endsWith('.' + d));
    if (!hit) continue;
    try {
      const key = await getMasterKey();
      return await decryptString({ ciphertext: row.ciphertext, iv: row.iv, authTag: row.authTag }, key);
    } catch (err) {
      logger.warn({ err, id: row.id }, 'failed to decrypt secret');
      return null;
    }
  }
  return null;
}
