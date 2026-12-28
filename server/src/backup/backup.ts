import { db, pool, runInTransaction } from '../db/client.js';
import { backups } from '../db/schema.js';
import { desc, eq, sql } from 'drizzle-orm';
import { getObject, putObject } from '../storage/storage.js';
import { rowsOf } from '../lib/sqlutil.js';
import { logger } from '../lib/logger.js';

/**
 * Logical backup of application data to object storage (JSON).
 *
 * Tables are listed parents-first; restore deletes children-first and inserts
 * parents-first, all inside ONE transaction, so a failed restore leaves the
 * database untouched. Secrets stay encrypted (restoring needs the same
 * ENCRYPTION_KEY). Auth state (owner, API tokens, login throttling), job runs
 * and the backup list itself are intentionally not part of a backup.
 */
export const BACKUP_TABLES = [
  'settings',
  'secrets',
  'projects',
  'conversations',
  'messages',
  'folders',
  'files',
  'file_versions',
  'knowledge_bases',
  'knowledge_chunks',
  'memories',
  'skills',
  'mcp_servers',
  'agents',
  'tasks',
  'group_chats',
  'group_chat_messages',
  'approvals',
  'schedules',
  'usage_events',
  'spend_caps',
  'prompts',
] as const;

const BACKUP_VERSION = 2;

export interface BackupPayload {
  version: number;
  createdAt: string;
  tables: Record<string, Record<string, unknown>[]>;
}

export async function listBackups() {
  return db.select().from(backups).orderBy(desc(backups.createdAt));
}

export async function createBackup(): Promise<{ id: string; key: string; size: number }> {
  const tables: Record<string, Record<string, unknown>[]> = {};
  for (const t of BACKUP_TABLES) {
    // embeddings are dumped as text so they round-trip through JSON
    const cols = await columnInfo(t);
    const select = cols.map((c) => (c.udt === 'vector' ? `${quoteIdent(c.name)}::text AS ${quoteIdent(c.name)}` : quoteIdent(c.name))).join(', ');
    tables[t] = rowsOf(await db.execute(sql.raw(`SELECT ${select} FROM ${quoteIdent(t)}`)));
  }
  const payload: BackupPayload = { version: BACKUP_VERSION, createdAt: new Date().toISOString(), tables };
  const json = JSON.stringify(payload);
  const key = `backups/aegis-${Date.now()}.json`;
  await putObject(key, json, 'application/json');
  const size = new TextEncoder().encode(json).length;
  const [row] = await db.insert(backups).values({ s3Key: key, size, status: 'created' }).returning();
  return { id: row.id, key, size };
}

function quoteIdent(name: string): string {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`invalid identifier: ${name}`);
  return `"${name}"`;
}

interface Column {
  name: string;
  dataType: string;
  udt: string;
}

const columnCache = new Map<string, Column[]>();
async function columnInfo(table: string): Promise<Column[]> {
  const hit = columnCache.get(table);
  if (hit) return hit;
  const { rows } = await pool.query<{ column_name: string; data_type: string; udt_name: string }>(
    `SELECT column_name, data_type, udt_name FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = $1 ORDER BY ordinal_position`,
    [table],
  );
  const cols = rows.map((r) => ({ name: r.column_name, dataType: r.data_type, udt: r.udt_name }));
  columnCache.set(table, cols);
  return cols;
}

/** Convert a JSON value back into a driver parameter for the column's type. */
export function toParam(value: unknown, col: Column): unknown {
  if (value === null || value === undefined) return null;
  if (col.dataType === 'jsonb' || col.dataType === 'json') return JSON.stringify(value);
  if (col.dataType === 'ARRAY') return Array.isArray(value) ? value : value;
  if (col.udt === 'vector') return Array.isArray(value) ? `[${value.join(',')}]` : String(value);
  return value;
}

/** Accept v2 payloads and the broken v1 format (tables stored as `{ rows: [...] }`). */
export function normalizePayload(raw: unknown): BackupPayload {
  const p = raw as { version?: number; createdAt?: string; tables?: Record<string, unknown> };
  if (!p || typeof p !== 'object' || !p.tables || typeof p.tables !== 'object') throw new Error('not an Aegis backup');
  if (p.version !== 1 && p.version !== 2) throw new Error(`unsupported backup version ${p.version}`);
  const tables: Record<string, Record<string, unknown>[]> = {};
  for (const [t, v] of Object.entries(p.tables)) {
    const rows = Array.isArray(v) ? v : Array.isArray((v as { rows?: unknown })?.rows) ? (v as { rows: unknown[] }).rows : null;
    if (!rows) throw new Error(`backup table ${t} is malformed`);
    tables[t] = rows as Record<string, unknown>[];
  }
  return { version: p.version, createdAt: p.createdAt ?? '', tables };
}

export async function restoreBackup(backupId: string): Promise<{ restored: Record<string, number> }> {
  const [backup] = await db.select().from(backups).where(eq(backups.id, backupId));
  if (!backup) throw new Error('backup not found');
  const { body, truncated } = await getObject(backup.s3Key, 2_000_000_000);
  if (truncated) throw new Error('backup too large to restore in this runtime');
  const payload = normalizePayload(JSON.parse(new TextDecoder().decode(body)));

  // Validate everything BEFORE touching the database.
  const statements: { text: string; params?: unknown[] }[] = [];
  const restored: Record<string, number> = {};
  for (const t of [...BACKUP_TABLES].reverse()) statements.push({ text: `DELETE FROM ${quoteIdent(t)}` });
  for (const t of BACKUP_TABLES) {
    const rows = payload.tables[t] ?? [];
    restored[t] = rows.length;
    if (!rows.length) continue;
    const cols = await columnInfo(t);
    const byName = new Map(cols.map((c) => [c.name, c]));
    for (const row of rows) {
      const keys = Object.keys(row).filter((k) => byName.has(k)); // unknown columns (older/newer schema) are skipped
      if (!keys.length) continue;
      const params = keys.map((k) => toParam(row[k], byName.get(k)!));
      const placeholders = keys.map((k, i) => (byName.get(k)!.udt === 'vector' ? `$${i + 1}::vector` : `$${i + 1}`));
      statements.push({
        text: `INSERT INTO ${quoteIdent(t)} (${keys.map(quoteIdent).join(', ')}) VALUES (${placeholders.join(', ')})`,
        params,
      });
    }
  }
  await runInTransaction(statements);
  await db.update(backups).set({ status: 'restored' }).where(eq(backups.id, backupId));
  logger.info({ backupId, restored }, 'backup restored');
  return { restored };
}
