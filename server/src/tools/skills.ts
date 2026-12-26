import { db } from '../db/client.js';
import { skills } from '../db/schema.js';
import { desc, eq } from 'drizzle-orm';
import { registerTool } from './registry.js';

function parseSkillMd(skillMd: string): { name: string; description: string } {
  const nameMatch = /^name:\s*(.+)$/m.exec(skillMd);
  const descMatch = /^description:\s*(.+)$/m.exec(skillMd);
  return {
    name: nameMatch?.[1].trim() ?? 'unnamed',
    description: descMatch?.[1].trim() ?? '',
  };
}

registerTool({
  name: 'skill_load',
  description: 'Load a skill (SKILL.md format) and return its instructions and attached file list.',
  schema: { type: 'object', properties: { name: { type: 'string' }, path: { type: 'string' } }, required: ['name'] },
  permission: 'readonly',
  readonly: true,
  async run(input) {
    const [skill] = await db.select().from(skills).where(eq(skills.name, String(input.name)));
    if (!skill) return { ok: false, content: `Skill not found: ${input.name}`, isError: true };
    let body = skill.skillMd;
    if (input.path) {
      const files = skill.files as Record<string, string> | undefined;
      const f = files?.[String(input.path)];
      if (!f) return { ok: false, content: `No file ${input.path} in skill ${skill.name}`, isError: true };
      body = f;
    }
    return { ok: true, content: `${body}\n\n[skill files: ${Object.keys(skill.files as object).join(', ')}]`, data: { name: skill.name, files: Object.keys(skill.files as object) } };
  },
});

registerTool({
  name: 'skill_write',
  description: 'Create or update a skill (SKILL.md format with YAML front matter).',
  schema: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'skill name' },
      content: { type: 'string', description: 'full SKILL.md content' },
      files: { type: 'object', description: 'extra files keyed by path' },
    },
    required: ['name', 'content'],
  },
  permission: 'dangerous',
  async run(input) {
    const name = String(input.name);
    const skillMd = String(input.content);
    const { description } = parseSkillMd(skillMd);
    const files = (input.files as Record<string, string>) ?? {};
    const existing = await db.select().from(skills).where(eq(skills.name, name));
    if (existing.length) {
      await db.update(skills).set({ description, skillMd, files, updatedAt: new Date() }).where(eq(skills.name, name));
    } else {
      await db.insert(skills).values({ name, description, basePath: `skills/${name}`, skillMd, files });
    }
    return { ok: true, content: `Skill "${name}" saved.` };
  },
});

export { parseSkillMd };
