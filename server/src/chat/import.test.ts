import { describe, it, expect } from 'vitest';
import { parseImport, parseMarkdown, ImportError } from './import.js';

/** The same shape GET /conversations/:id/export writes. */
const EXPORT_MD = [
  '# Trip planning',
  '',
  '## user',
  '',
  'Plan a day in Kyoto',
  '',
  '## assistant',
  '',
  '```json',
  '[',
  '  {',
  '    "id": "c1",',
  '    "name": "web_search",',
  '    "arguments": "{\\"q\\":\\"kyoto\\"}"',
  '  }',
  ']',
  '```',
  '',
  '## tool (web_search)',
  '',
  'results…',
  '',
  '## assistant',
  '',
  'Morning: Fushimi Inari.',
  '',
  '```md',
  '## user',
  '(inside a code block, not a section)',
  '```',
  '',
  '## user',
  '',
  'Thanks!',
  '',
].join('\n');

describe('conversation import: Markdown export', () => {
  it('round-trips the app export, dropping tool steps', () => {
    const [c] = parseImport(EXPORT_MD, 'Trip planning.md');
    expect(c.title).toBe('Trip planning');
    expect(c.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(c.messages[0].content).toBe('Plan a day in Kyoto');
    expect(c.messages[1].content).toContain('Morning: Fushimi Inari.');
    expect(c.messages[1].content).toContain('(inside a code block, not a section)');
    expect(c.messages[2].content).toBe('Thanks!');
  });

  it('imports plain Markdown without sections as one user message', () => {
    const c = parseMarkdown('Some notes\n\nmore', 'notes.md');
    expect(c.title).toBe('notes');
    expect(c.messages).toEqual([{ role: 'user', content: 'Some notes\n\nmore' }]);
  });
});

describe('conversation import: JSON', () => {
  it('accepts one conversation with a system prompt', () => {
    const [c] = parseImport(JSON.stringify({ title: 'T', systemPrompt: 'Be brief.', messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }] }));
    expect(c).toEqual({ title: 'T', systemPrompt: 'Be brief.', messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }] });
  });

  it('accepts a list of conversations and { conversations: [...] }', () => {
    const list = [{ title: 'A', messages: [{ role: 'user', content: 'a' }] }, { title: 'B', messages: [{ role: 'user', content: 'b' }] }];
    expect(parseImport(JSON.stringify(list)).map((c) => c.title)).toEqual(['A', 'B']);
    expect(parseImport(JSON.stringify({ conversations: list })).map((c) => c.title)).toEqual(['A', 'B']);
  });

  it('accepts messages API rows: orders by orderNum, skips tools, merges and titles from the first message', () => {
    const rows = [
      { role: 'assistant', content: 'second', orderNum: 2 },
      { role: 'user', content: 'What is 2+2?', orderNum: 1 },
      { role: 'tool', content: 'x', orderNum: 3 },
      { role: 'assistant', content: 'third', orderNum: 4 },
      { role: 'user', content: [{ type: 'text', text: 'parts' }], orderNum: 5 },
    ];
    const [c] = parseImport(JSON.stringify(rows));
    expect(c.title).toBe('What is 2+2?');
    expect(c.messages).toEqual([
      { role: 'user', content: 'What is 2+2?' },
      { role: 'assistant', content: 'second\n\nthird' },
      { role: 'user', content: 'parts' },
    ]);
  });

  it('rejects empty, invalid and unrecognised input', () => {
    expect(() => parseImport('   ')).toThrow(ImportError);
    expect(() => parseImport('{ nope', 'x.json')).toThrow(/not valid JSON/);
    expect(() => parseImport(JSON.stringify({ foo: 1 }))).toThrow(/unrecognised JSON/);
    expect(() => parseImport(JSON.stringify({ messages: [{ role: 'tool', content: 'x' }] }))).toThrow(/no messages/);
  });
});
