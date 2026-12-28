import { db } from '../db/client.js';
import { files } from '../db/schema.js';
import { and, eq, ilike, isNull, or, sql } from 'drizzle-orm';
import { registerTool } from './registry.js';
import { getObject, presignGet } from '../storage/storage.js';
import { displayPath, findFile, normalizeFolderPath, softDeleteFile, splitFilePath, writeTextFile } from '../files/service.js';
import { escapeLike } from '../lib/sqlutil.js';
import { extractableKind, extractText, MAX_EXTRACT_INPUT_BYTES } from '../files/extract.js';

/** The file space a chat may touch: its own project's files, or the General space outside projects. */
const spaceOf = (projectId: string | null | undefined) => (projectId ? eq(files.projectId, projectId) : isNull(files.projectId));

/**
 * File tools operate only in the current chat's file space (its project, or
 * General when the chat has no project) — never in another project's files. Blobs live in object
 * storage; every write/delete is versioned (file_versions) and restorable.
 */

const TEXT_MIME = /^(text\/|application\/(json|xml|javascript|x-yaml|yaml|toml|x-sh|sql|csv|markdown))/;
const TEXT_EXT = /\.(txt|md|markdown|json|ya?ml|toml|csv|tsv|xml|html?|css|js|mjs|cjs|ts|tsx|jsx|py|rb|go|rs|java|kt|c|h|cpp|hpp|cs|sh|sql|ini|cfg|conf|log)$/i;
const MAX_READ = 200_000;

function isTextual(mime: string, name: string): boolean {
  return TEXT_MIME.test(mime) || TEXT_EXT.test(name);
}

registerTool({
  name: 'file_list',
  description: 'List files in the current project file space, optionally under a folder path.',
  schema: { type: 'object', properties: { path: { type: 'string', description: 'folder path (default: everything)' } } },
  permission: 'readonly',
  readonly: true,
  async run(input, ctx) {
    const folder = normalizeFolderPath(input.path);
    const base = and(spaceOf(ctx.projectId), isNull(files.deletedAt));
    const where = folder ? and(base, or(eq(files.path, folder), sql`${files.path} LIKE ${escapeLike(folder) + '/%'} ESCAPE '\\'`)) : base;
    const rows = await db.select().from(files).where(where).limit(500);
    if (!rows.length) return { ok: true, content: '(empty)' };
    return { ok: true, content: rows.map((r) => `${displayPath(r)} (${r.mime}, ${r.size}b, v${r.version})`).join('\n'), data: rows };
  },
});

registerTool({
  name: 'file_read',
  description: 'Read a file from the project file space by path (e.g. "notes/plan.md"). Text files return their content, PDF and Word (.docx) files their extracted text; other binary files return a short-lived download URL.',
  schema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'file path within the project' },
      maxChars: { type: 'integer', description: `max characters to return (default 50000, max ${MAX_READ})` },
    },
    required: ['path'],
  },
  permission: 'readonly',
  readonly: true,
  async run(input, ctx) {
    const { path, name } = splitFilePath(String(input.path ?? input.name ?? ''));
    const row = await findFile(ctx.projectId ?? null, path, name);
    if (!row) return { ok: false, content: `File not found: ${input.path ?? input.name}`, isError: true };
    const max = Math.min(Math.max(Number(input.maxChars) || 50_000, 100), MAX_READ);
    const kind = extractableKind(row.mime, row.name);
    if (kind && row.size <= MAX_EXTRACT_INPUT_BYTES) {
      // PDF / Word: return the document's text.
      try {
        const { body } = await getObject(row.key, MAX_EXTRACT_INPUT_BYTES);
        const r = await extractText(body, kind, max);
        if (r.text) {
          const head = `[Text extracted from ${kind.toUpperCase()} "${displayPath(row)}"${r.pages ? `, ${r.pages} pages` : ''}]\n`;
          return { ok: true, content: head + r.text + (r.truncated ? '\n...[truncated]' : ''), data: { path: displayPath(row), version: row.version, extracted: kind } };
        }
      } catch (e) {
        const url = await presignGet(row.key, row.name);
        return { ok: true, content: `Could not extract text from "${displayPath(row)}": ${(e as Error).message}. Download URL (15 min): ${url}`, data: { url } };
      }
      const url = await presignGet(row.key, row.name);
      return { ok: true, content: `No text found in "${displayPath(row)}" (scanned or image-only document?). Download URL (15 min): ${url}`, data: { url } };
    }
    if (!isTextual(row.mime, row.name)) {
      const url = await presignGet(row.key, row.name);
      return { ok: true, content: `Binary file "${displayPath(row)}" (${row.size}b, ${row.mime}). Download URL (15 min): ${url}`, data: { url } };
    }
    const { body, truncated } = await getObject(row.key, max * 4);
    const text = new TextDecoder().decode(body);
    const out = text.slice(0, max);
    return { ok: true, content: out + (truncated || out.length < text.length ? '\n...[truncated]' : ''), data: { path: displayPath(row), version: row.version } };
  },
});

registerTool({
  name: 'file_search',
  description: 'Search files by name or path in the project file space.',
  schema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
  permission: 'readonly',
  readonly: true,
  async run(input, ctx) {
    const q = `%${escapeLike(String(input.query ?? ''))}%`;
    const rows = await db
      .select()
      .from(files)
      .where(and(spaceOf(ctx.projectId), isNull(files.deletedAt), or(ilike(files.name, q), ilike(files.path, q))))
      .limit(200);
    return { ok: true, content: rows.length ? rows.map(displayPath).join('\n') : '(no matches)' };
  },
});

registerTool({
  name: 'file_write',
  description: 'Create or overwrite a text file in the project file space. Previous versions are kept and restorable.',
  schema: {
    type: 'object',
    properties: { path: { type: 'string', description: 'file path, e.g. "docs/summary.md"' }, content: { type: 'string' } },
    required: ['path', 'content'],
  },
  permission: 'project', // versioned and confined to the chat's own file space,
  async run(input, ctx) {
    const content = String(input.content ?? '');
    if (content.length > 5_000_000) return { ok: false, content: 'content too large (5MB max)', isError: true };
    const row = await writeTextFile(ctx.projectId ?? null, String(input.path ?? ''), content);
    return { ok: true, content: `Wrote ${displayPath(row)} (v${row.version}, ${row.size}b).` };
  },
});

registerTool({
  name: 'file_edit',
  description: 'Edit a text file by replacing an exact snippet. old_text must occur exactly once unless replace_all is true.',
  schema: {
    type: 'object',
    properties: {
      path: { type: 'string' },
      old_text: { type: 'string' },
      new_text: { type: 'string' },
      replace_all: { type: 'boolean' },
    },
    required: ['path', 'old_text', 'new_text'],
  },
  permission: 'project', // versioned and confined to the chat's own file space,
  async run(input, ctx) {
    const { path, name } = splitFilePath(String(input.path ?? ''));
    const row = await findFile(ctx.projectId ?? null, path, name);
    if (!row) return { ok: false, content: `File not found: ${input.path}`, isError: true };
    const { body, truncated } = await getObject(row.key, 5_000_000);
    if (truncated) return { ok: false, content: 'file too large to edit', isError: true };
    const text = new TextDecoder().decode(body);
    const oldText = String(input.old_text ?? '');
    if (!oldText) return { ok: false, content: 'old_text required', isError: true };
    const count = text.split(oldText).length - 1;
    if (count === 0) return { ok: false, content: 'old_text not found', isError: true };
    if (count > 1 && !input.replace_all) return { ok: false, content: `old_text occurs ${count} times; pass replace_all or a longer snippet`, isError: true };
    const replacement = String(input.new_text ?? '');
    const next = input.replace_all ? text.split(oldText).join(replacement) : text.replace(oldText, () => replacement);
    const saved = await writeTextFile(ctx.projectId ?? null, displayPath(row), next, row.mime);
    return { ok: true, content: `Edited ${displayPath(saved)} (v${saved.version}).` };
  },
});

registerTool({
  name: 'file_delete',
  description: 'Delete a file from the project file space (soft delete; restorable from versions).',
  schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  permission: 'dangerous',
  async run(input, ctx) {
    const { path, name } = splitFilePath(String(input.path ?? ''));
    const row = await findFile(ctx.projectId ?? null, path, name);
    if (!row) return { ok: false, content: `File not found: ${input.path}`, isError: true };
    await softDeleteFile(row);
    return { ok: true, content: `Deleted ${displayPath(row)} (restorable).` };
  },
});
