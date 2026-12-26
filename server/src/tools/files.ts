import { db } from '../db/client.js';
import { files } from '../db/schema.js';
import { and, eq, ilike, or, sql } from 'drizzle-orm';
import { registerTool } from './registry.js';
import { presignGet } from '../storage/storage.js';

/**
 * File tools operate in the project file space. Because actual file blobs
 * live in object storage and are uploaded by the browser, these tools manage
 * listing, search, and reading (via presigned GET) of project files. Writes
 * are done through the files API (browser-direct upload), which keeps this
 * single-user workspace consistent.
 */

interface FRow { id: string; name: string; path: string; key: string; mime: string; size: number; version: number; }

registerTool({
  name: 'file_list',
  description: 'List files in the current project file space.',
  schema: { type: 'object', properties: { path: { type: 'string', description: 'folder path (default root)' } } },
  permission: 'project',
  async run(_input, ctx) {
    if (!ctx.projectId) return { ok: false, content: 'No project context.', isError: true };
    const rows = await db.select().from(files).where(and(eq(files.projectId, ctx.projectId), sql`${files.deletedAt} IS NULL`));
    if (!rows.length) return { ok: true, content: '(empty project file space)' };
    const lines = rows.map((r) => `${r.path || '/'}${r.name} (${r.mime}, ${r.size}b, v${r.version})`);
    return { ok: true, content: lines.join('\n'), data: rows };
  },
});

registerTool({
  name: 'file_read',
  description: 'Read a file in the project file space (returns a presigned download URL and content preview).',
  schema: { type: 'object', properties: { name: { type: 'string', description: 'file name (or path)' } }, required: ['name'] },
  permission: 'project',
  async run(input, ctx) {
    if (!ctx.projectId) return { ok: false, content: 'No project context.', isError: true };
    const [row] = await db.select().from(files).where(and(eq(files.projectId, ctx.projectId), eq(files.name, String(input.name)), sql`${files.deletedAt} IS NULL`));
    if (!row) return { ok: false, content: `File not found: ${input.name}`, isError: true };
    const url = await presignGet(row.key);
    return { ok: true, content: `File "${row.name}" (${row.size}b, mime ${row.mime})\nDownload URL: ${url}`, data: { name: row.name, url } };
  },
});

registerTool({
  name: 'file_search',
  description: 'Search files by name or path in the project file space.',
  schema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
  permission: 'project',
  async run(input, ctx) {
    if (!ctx.projectId) return { ok: false, content: 'No project context.', isError: true };
    const q = `%${String(input.query)}%`;
    const rows = await db.select().from(files).where(and(eq(files.projectId, ctx.projectId), or(ilike(files.name, q), ilike(files.path, q)), sql`${files.deletedAt} IS NULL`));
    return { ok: true, content: rows.length ? rows.map((r) => `${r.path}/${r.name}`).join('\n') : '(no matches)' };
  },
});
