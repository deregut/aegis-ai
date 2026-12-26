import { db } from '../db/client.js';
import { files, fileVersions, type FileRow } from '../db/schema.js';
import { and, eq, isNull } from 'drizzle-orm';
import { bucketName, headObject, newObjectKey, putObject, sanitizeFilename } from '../storage/storage.js';

/** Normalise a folder path: no leading/trailing slashes, no '.'/'..' segments. */
export function normalizeFolderPath(p: unknown): string {
  const parts = String(p ?? '')
    .split('/')
    .map((s) => s.trim())
    .filter((s) => s && s !== '.');
  if (parts.some((s) => s === '..')) throw new Error('path must not contain ".."');
  return parts.join('/');
}

/** Split "a/b/c.txt" into folder "a/b" and name "c.txt". */
export function splitFilePath(full: string): { path: string; name: string } {
  const norm = normalizeFolderPath(full);
  const i = norm.lastIndexOf('/');
  return i < 0 ? { path: '', name: sanitizeFilename(norm) } : { path: norm.slice(0, i), name: sanitizeFilename(norm.slice(i + 1)) };
}

export async function findFile(projectId: string | null, path: string, name: string): Promise<FileRow | undefined> {
  const [row] = await db
    .select()
    .from(files)
    .where(and(projectId ? eq(files.projectId, projectId) : isNull(files.projectId), eq(files.path, path), eq(files.name, name), isNull(files.deletedAt)));
  return row;
}

async function overwriteFile(existing: FileRow, key: string, size: number, mime: string, hash?: string): Promise<FileRow> {
  const version = existing.version + 1;
  const [row] = await db.update(files).set({ key, size, mime, hash: hash ?? null, version }).where(eq(files.id, existing.id)).returning();
  await db.insert(fileVersions).values({ fileId: existing.id, version, key, size, mime, hash: hash ?? null, operation: 'overwrite' });
  return row;
}

/**
 * Register an object the browser uploaded. Verifies the object really exists
 * and takes size/content-type from storage, not from the client. Uploading a
 * file with the same path+name creates a new version.
 */
export async function registerUploadedFile(opts: { key: string; name: string; projectId: string | null; path?: string; mime?: string }): Promise<FileRow> {
  const head = await headObject(opts.key);
  if (!head) throw new Error('uploaded object not found in storage');
  const path = normalizeFolderPath(opts.path);
  const name = sanitizeFilename(opts.name);
  const mime = opts.mime || head.contentType;
  const existing = await findFile(opts.projectId, path, name);
  if (existing) return overwriteFile(existing, opts.key, head.size, mime, head.etag);
  const [row] = await db
    .insert(files)
    .values({ name, path, key: opts.key, bucket: bucketName(), size: head.size, mime, hash: head.etag, projectId: opts.projectId, version: 1 })
    .returning();
  await db.insert(fileVersions).values({ fileId: row.id, version: 1, key: row.key, size: row.size, mime: row.mime, hash: head.etag, operation: 'create' });
  return row;
}

/** Server-side write (file_write / file_edit). Every write is a new object + version row. */
export async function writeTextFile(projectId: string | null, fullPath: string, content: string, mime = 'text/plain; charset=utf-8'): Promise<FileRow> {
  const { path, name } = splitFilePath(fullPath);
  const key = newObjectKey(name, projectId);
  const bytes = new TextEncoder().encode(content);
  await putObject(key, bytes, mime);
  const existing = await findFile(projectId, path, name);
  if (existing) return overwriteFile(existing, key, bytes.length, mime);
  const [row] = await db.insert(files).values({ name, path, key, bucket: bucketName(), size: bytes.length, mime, projectId, version: 1 }).returning();
  await db.insert(fileVersions).values({ fileId: row.id, version: 1, key, size: bytes.length, mime, operation: 'create' });
  return row;
}

export async function softDeleteFile(f: FileRow): Promise<void> {
  await db.update(files).set({ deletedAt: new Date(), version: f.version + 1 }).where(eq(files.id, f.id));
  await db.insert(fileVersions).values({ fileId: f.id, version: f.version + 1, key: f.key, size: f.size, mime: f.mime, operation: 'delete' });
}

/** Restore a file to an older version (blobs are immutable, so this just re-points). */
export async function restoreFileVersion(fileId: string, version: number): Promise<FileRow | null> {
  const [f] = await db.select().from(files).where(eq(files.id, fileId));
  const [v] = await db.select().from(fileVersions).where(and(eq(fileVersions.fileId, fileId), eq(fileVersions.version, version)));
  if (!f || !v || v.operation === 'delete') return null;
  const next = f.version + 1;
  const [row] = await db.update(files).set({ key: v.key, size: v.size, mime: v.mime, hash: v.hash, version: next, deletedAt: null }).where(eq(files.id, fileId)).returning();
  await db.insert(fileVersions).values({ fileId, version: next, key: v.key, size: v.size, mime: v.mime, hash: v.hash, operation: 'overwrite' });
  return row;
}

export function displayPath(f: Pick<FileRow, 'path' | 'name'>): string {
  return f.path ? `${f.path}/${f.name}` : f.name;
}
