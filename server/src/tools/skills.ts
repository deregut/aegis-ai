import { db } from '../db/client.js';
import { skills } from '../db/schema.js';
import { asc, eq } from 'drizzle-orm';
import { registerTool } from './registry.js';

export const SKILL_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** Parse the YAML front matter of a SKILL.md (name/description, quoted or not). */
export function parseSkillMd(skillMd: string): { name: string; description: string } {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(skillMd);
  const block = fm ? fm[1] : skillMd;
  const field = (k: string) => {
    const m = new RegExp(`^${k}:\\s*(.+)$`, 'm').exec(block);
    return m ? m[1].trim().replace(/^(['"])(.*)\1$/, '$2') : '';
  };
  return { name: field('name') || 'unnamed', description: field('description') };
}

export function validateSkillName(name: string): string {
  const n = name.trim().toLowerCase();
  if (!SKILL_NAME_RE.test(n)) throw new Error('skill name must be 1-64 chars: lowercase letters, digits, ".", "_" or "-"');
  return n;
}

/** Validate attached files: relative paths only, string contents, bounded size. */
export function validateSkillFiles(files: unknown): Record<string, string> {
  if (files == null) return {};
  if (typeof files !== 'object' || Array.isArray(files)) throw new Error('files must be an object of path → content');
  const out: Record<string, string> = {};
  let total = 0;
  for (const [p, c] of Object.entries(files as Record<string, unknown>)) {
    if (!p || p.startsWith('/') || p.split('/').some((s) => s === '..' || s === '')) throw new Error(`invalid skill file path: ${p}`);
    const content = String(c ?? '');
    total += content.length;
    out[p] = content;
  }
  if (total > 2_000_000) throw new Error('skill files too large (2MB max)');
  return out;
}

export async function upsertSkill(name: string, skillMd: string, files?: Record<string, string>) {
  const n = validateSkillName(name);
  const { description } = parseSkillMd(skillMd);
  const [existing] = await db.select().from(skills).where(eq(skills.name, n));
  if (existing) {
    await db.update(skills).set({ description, skillMd, files: files ?? existing.files, updatedAt: new Date() }).where(eq(skills.name, n));
  } else {
    await db.insert(skills).values({ name: n, description, basePath: `skills/${n}`, skillMd, files: files ?? {} });
  }
  return n;
}

/** Compact list injected into the system prompt so the model knows what it can load. */
export async function skillIndex(limit = 50): Promise<string> {
  const rows = await db.select({ name: skills.name, description: skills.description }).from(skills).orderBy(asc(skills.name)).limit(limit);
  if (!rows.length) return '';
  return 'Available skills (load with skill_load before using):\n' + rows.map((r) => `- ${r.name}: ${r.description || '(no description)'}`).join('\n');
}

registerTool({
  name: 'skill_load',
  description: 'Load a skill (SKILL.md format) and return its instructions and attached file list, or one attached file via `path`.',
  schema: { type: 'object', properties: { name: { type: 'string' }, path: { type: 'string' } }, required: ['name'] },
  permission: 'readonly',
  readonly: true,
  async run(input) {
    const [skill] = await db.select().from(skills).where(eq(skills.name, String(input.name ?? '').trim().toLowerCase()));
    if (!skill) {
      const all = await db.select({ name: skills.name }).from(skills).orderBy(asc(skills.name)).limit(100);
      return { ok: false, content: `Skill not found: ${input.name}. Available: ${all.map((s) => s.name).join(', ') || '(none)'}`, isError: true };
    }
    const files = (skill.files ?? {}) as Record<string, string>;
    if (input.path) {
      const f = files[String(input.path)];
      if (f === undefined) return { ok: false, content: `No file ${input.path} in skill ${skill.name}`, isError: true };
      return { ok: true, content: f };
    }
    const names = Object.keys(files);
    return { ok: true, content: `${skill.skillMd}\n\n[skill files: ${names.join(', ') || 'none'}]`, data: { name: skill.name, files: names } };
  },
});

registerTool({
  name: 'skill_write',
  description: 'Create or update a skill (SKILL.md format with YAML front matter: name, description).',
  schema: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'skill name (lowercase, digits, . _ -)' },
      content: { type: 'string', description: 'full SKILL.md content' },
      files: { type: 'object', description: 'extra files keyed by relative path' },
    },
    required: ['name', 'content'],
  },
  permission: 'dangerous',
  async run(input) {
    try {
      const files = input.files === undefined ? undefined : validateSkillFiles(input.files);
      const n = await upsertSkill(String(input.name ?? ''), String(input.content ?? ''), files);
      return { ok: true, content: `Skill "${n}" saved.` };
    } catch (e) {
      return { ok: false, content: (e as Error).message, isError: true };
    }
  },
});
