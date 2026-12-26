import { db } from '../db/client.js';
import { backups } from '../db/schema.js';
import { sql } from 'drizzle-orm';
import { aws, bucket, endpoint } from '../storage/storage.js';
import { logger } from '../lib/logger.js';
import { pool } from '../db/client.js';

const BACKUP_TABLES = [
  'settings', 'secrets', 'projects', 'conversations', 'messages', 'files',
  'file_versions', 'knowledge_bases', 'knowledge_chunks', 'memories',
  'skills', 'mcp_servers', 'agents', 'tasks', 'group_chats',
  'group_chat_messages', 'approvals', 'schedules', 'spend_caps',
] as const;

export async function createBackup(): Promise<{ backupId: string; key: string }> {
  const payload: { version: number; createdAt: string; tables: Record<string, any[]> } = { version: 1, createdAt: new Date().toISOString(), tables: {} };
  for (const t of BACKUP_TABLES) {
    const rows = await db.execute(sql`SELECT * FROM ${sql.raw(t)}`);
    payload.tables[t as string] = rows as unknown as any[];
  }
  const json = JSON.stringify(payload);
  const key = `backups/backup-${Date.now()}-${crypto.randomUUID().slice(0, 8)}.json`;
  const url = `${endpoint}/${bucket}/${key}`;
  const res = await aws.fetch(url, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: json,
  });
  if (!res.ok) throw new Error(`backup upload failed: ${res.status}`);
  const [backup] = await db.insert(backups).values({ s3Key: key, size: json.length, status: 'created' }).returning();
  logger.info({ key }, 'backup created');
  return { backupId: backup.id, key };
}

export async function listBackups() {
  return db.select().from(backups).orderBy(sql`created_at DESC`);
}

export async function restoreBackup(backupId: string): Promise<{ ok: boolean; message: string }> {
  const [backup] = await db.select().from(backups).where(sql`id = ${backupId}`);
  if (!backup) return { ok: false, message: 'backup not found' };
  const url = `${endpoint}/${bucket}/${backup.s3Key}`;
  const res = await aws.fetch(url);
  if (!res.ok) return { ok: false, message: `backup fetch failed: ${res.status}` };
  const payload: any = await res.json();
  if (payload.version !== 1) return { ok: false, message: 'unsupported backup version' };
  const tables = payload.tables as Record<string, any[]>;

  const client = pool;

  for (const t of BACKUP_TABLES) {
    const rows = tables[t];
    if (!rows) continue;
    await client.query(`DELETE FROM ${t}`);
    if (!rows.length) continue;
    for (const row of rows) {
      const cols = Object.keys(row);
      const values = cols.map((c) => {
        const v = row[c];
        if (v === undefined || v === null) return null;
        if (typeof v === 'object') return JSON.stringify(v);
        return v;
      });
      const placeholders = cols.map((_, i) => `$${i + 1}`).join(', ');
      const colList = cols.join(', ');
      await client.query(`INSERT INTO ${t} (${colList}) VALUES (${placeholders})`, values);
    }
  }
  logger.info('backup restored');
  return { ok: true, message: 'restore completed' };
}
