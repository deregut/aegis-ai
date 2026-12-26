import { describe, it, expect, vi } from 'vitest';
vi.mock('../db/client.js', () => ({ db: {} }));
import { SKILL_NAME_RE, skillAllowed, validateSkillMd, parseSkillMd } from './skills.js';

describe('skills', () => {
  it('names follow the Agent Skills format', () => {
    for (const ok of ['pdf-report', 'a', 'web2-search']) expect(SKILL_NAME_RE.test(ok)).toBe(true);
    for (const bad of ['PDF', '-x', 'x-', 'a--b', 'a_b', 'a.b', 'x'.repeat(65), '']) expect(SKILL_NAME_RE.test(bad)).toBe(false);
  });
  it('front matter must carry a matching name and a description', () => {
    expect(() => validateSkillMd('a', 'no front matter')).toThrow();
    expect(() => validateSkillMd('a', '---\nname: b\ndescription: x\n---\n')).toThrow(/match/);
    expect(() => validateSkillMd('a', '---\nname: a\n---\n')).toThrow(/description/);
    expect(validateSkillMd('a', '---\nname: a\ndescription: "Does \\"x\\": y"\n---\nbody').description).toBe('Does "x": y');
    expect(parseSkillMd('---\nname: a\ndescription: plain text\n---').description).toBe('plain text');
  });
  it('scope limits a skill to agents and models', () => {
    expect(skillAllowed({ agentIds: [], models: [] }, {})).toBe(true);
    expect(skillAllowed({ agentIds: ['A'], models: [] }, { agentId: null })).toBe(false);
    expect(skillAllowed({ agentIds: ['A'], models: [] }, { agentId: 'A' })).toBe(true);
    expect(skillAllowed({ agentIds: [], models: ['m1'] }, { model: 'm2' })).toBe(false);
    expect(skillAllowed({ agentIds: ['A'], models: ['m1'] }, { agentId: 'A', model: 'm1' })).toBe(true);
  });
});
