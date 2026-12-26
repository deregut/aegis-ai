import { db } from '../db/client.js';
import { skills } from '../db/schema.js';
import { asc, eq } from 'drizzle-orm';
import { registerTool } from './registry.js';

/** Agent Skills spec: 1-64 chars, lowercase letters, digits and single hyphens, no leading/trailing hyphen. */
export const SKILL_NAME_RE = /^(?=.{1,64}$)[a-z0-9]+(-[a-z0-9]+)*$/;
export const SKILL_DESCRIPTION_MAX = 1024;

/** Parse the YAML front matter of a SKILL.md (name/description, quoted or not). */
export function parseSkillMd(skillMd: string): { name: string; description: string } {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(skillMd);
  const block = fm ? fm[1] : skillMd;
  const field = (k: string) => {
    const m = new RegExp(`^${k}:\\s*(.+)$`, 'm').exec(block);
    if (!m) return '';
    const v = m[1].trim();
    if (v.startsWith('"')) {
      try {
        return String(JSON.parse(v));
      } catch {
        /* not JSON: fall through */
      }
    }
    return v.replace(/^(['"])(.*)\1$/, '$2');
  };
  return { name: field('name') || 'unnamed', description: field('description') };
}

export function validateSkillName(name: string): string {
  const n = name.trim().toLowerCase();
  if (!SKILL_NAME_RE.test(n)) throw new Error('skill name must be 1-64 characters: lowercase letters, digits and single hyphens (e.g. pdf-report), not starting or ending with a hyphen');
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

/** Check a SKILL.md against the Agent Skills format; returns the parsed front matter. */
export function validateSkillMd(name: string, skillMd: string): { name: string; description: string } {
  if (!/^---\r?\n[\s\S]*?\r?\n---/.test(skillMd)) throw new Error('SKILL.md must start with YAML front matter between --- lines');
  const fm = parseSkillMd(skillMd);
  if (fm.name !== name) throw new Error(`front matter name "${fm.name}" must match the skill name "${name}"`);
  if (!fm.description) throw new Error('front matter needs a description (what the skill does and when to use it)');
  if (fm.description.length > SKILL_DESCRIPTION_MAX) throw new Error(`description is longer than ${SKILL_DESCRIPTION_MAX} characters`);
  return fm;
}

export async function upsertSkill(name: string, skillMd: string, files?: Record<string, string>, scope?: { agentIds?: string[]; models?: string[] }) {
  const n = validateSkillName(name);
  const { description } = validateSkillMd(n, skillMd);
  const [existing] = await db.select().from(skills).where(eq(skills.name, n));
  const agentIds = scope?.agentIds ?? existing?.agentIds ?? [];
  const models = scope?.models ?? existing?.models ?? [];
  if (existing) {
    await db.update(skills).set({ description, skillMd, files: files ?? existing.files, agentIds, models, updatedAt: new Date() }).where(eq(skills.name, n));
  } else {
    await db.insert(skills).values({ name: n, description, basePath: `skills/${n}`, skillMd, files: files ?? {}, agentIds, models });
  }
  return n;
}

/** Whether a skill may be used by this agent (null = default assistant) and model. */
export function skillAllowed(s: { agentIds?: string[] | null; models?: string[] | null }, who: { agentId?: string | null; model?: string | null }): boolean {
  const agents = s.agentIds ?? [];
  const models = s.models ?? [];
  if (agents.length && !(who.agentId && agents.includes(who.agentId))) return false;
  if (models.length && !(who.model && models.includes(who.model))) return false;
  return true;
}

/** Compact list injected into the system prompt so the model knows what it can load. */
export async function skillIndex(who: { agentId?: string | null; model?: string | null } = {}, limit = 50): Promise<string> {
  const all = await db.select({ name: skills.name, description: skills.description, agentIds: skills.agentIds, models: skills.models }).from(skills).orderBy(asc(skills.name));
  const rows = all.filter((r) => skillAllowed(r, who)).slice(0, limit);
  if (!rows.length) return '';
  return 'Available skills (load with skill_load before using):\n' + rows.map((r) => `- ${r.name}: ${r.description || '(no description)'}`).join('\n');
}

registerTool({
  name: 'skill_load',
  description: 'Load a skill (SKILL.md format) and return its instructions and attached file list, or one attached file via `path`.',
  schema: { type: 'object', properties: { name: { type: 'string' }, path: { type: 'string' } }, required: ['name'] },
  permission: 'readonly',
  readonly: true,
  async run(input, ctx) {
    const [found] = await db.select().from(skills).where(eq(skills.name, String(input.name ?? '').trim().toLowerCase()));
    const skill = found && skillAllowed(found, ctx) ? found : undefined;
    if (!skill) {
      const all = (await db.select({ name: skills.name, agentIds: skills.agentIds, models: skills.models }).from(skills).orderBy(asc(skills.name)).limit(200)).filter((r) => skillAllowed(r, ctx));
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
  description: 'Create or update a skill in Agent Skills format: SKILL.md with YAML front matter (name: lowercase-hyphenated and equal to the skill name; description: what it does and when to use it, max 1024 chars), then Markdown instructions.',
  schema: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'skill name: lowercase letters, digits, single hyphens (e.g. pdf-report)' },
      content: { type: 'string', description: 'full SKILL.md content' },
      files: { type: 'object', description: 'extra files keyed by relative path' },
    },
    required: ['name', 'content'],
  },
  permission: 'safe', // the owner sees and can edit every skill on the Skills page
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
