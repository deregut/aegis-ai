import { describe, it, expect, vi, afterEach } from 'vitest';
import { assertPublicHost, assertPublicUrl, isPublicIpv4, isPublicIpv6, safeFetch, type DnsResolver } from './tools/ssrf.js';
import { pickSecretForHost, hostMatches, normalizeDomains, redactSecrets } from './vault/vault.js';
import { splitStatements } from './db/migrate.js';
import { buildTsQuery, buildSearchText, chunkText } from './tools/kb.js';
import { walkChain, compressionCut, estimateTokens, type ChainRow } from './chat/engine.js';
import { normalizePayload, toParam } from './backup/backup.js';
import { isUserObjectKey, sanitizeFilename } from './storage/storage.js';
import { normalizeFolderPath, splitFilePath } from './files/service.js';
import { createSession, verifySession } from './auth/session.js';
import { rowsOf, escapeLike } from './lib/sqlutil.js';

const publicResolver: DnsResolver = async () => ['93.184.216.34'];

describe('SSRF: address classification', () => {
  it('blocks every private/special IPv4 range', () => {
    for (const ip of ['0.0.0.0', '10.1.2.3', '100.64.0.1', '127.0.0.1', '169.254.169.254', '172.16.0.1', '172.31.255.255', '192.168.1.1', '198.18.0.1', '224.0.0.1', '255.255.255.255']) {
      expect(isPublicIpv4(ip), ip).toBe(false);
    }
    for (const ip of ['8.8.8.8', '172.32.0.1', '93.184.216.34', '100.128.0.1']) expect(isPublicIpv4(ip), ip).toBe(true);
  });

  it('blocks IPv6 loopback, ULA, link-local and IPv4-mapped/NAT64 private addresses', () => {
    for (const ip of ['::1', '::', '[::1]', 'fc00::1', 'fd12:3456::1', 'fe80::1', 'ff02::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:169.254.169.254', '64:ff9b::10.0.0.1', '2002:0a00:0001::1']) {
      expect(isPublicIpv6(ip), ip).toBe(false);
    }
    expect(isPublicIpv6('2606:4700:4700::1111')).toBe(true);
    expect(isPublicIpv6('::ffff:8.8.8.8')).toBe(true);
  });

  it('rejects literal IPv6 URLs and credentials in URLs', async () => {
    await expect(assertPublicUrl('http://[::1]:8080/')).rejects.toThrow();
    await expect(assertPublicUrl('http://[::ffff:127.0.0.1]/')).rejects.toThrow();
    await expect(assertPublicUrl('https://user:pass@example.com/', publicResolver)).rejects.toThrow();
  });

  it('rejects hosts where ANY resolved address is private', async () => {
    await expect(assertPublicHost('mixed.example', async () => ['93.184.216.34', '10.0.0.1'])).rejects.toThrow();
    await expect(assertPublicHost('foo.internal', publicResolver)).rejects.toThrow();
  });
});

describe('SSRF: redirects are re-checked per hop', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('refuses a public URL that redirects to cloud metadata', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data/' } }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(safeFetch('https://public.example/', { resolve: publicResolver })).rejects.toThrow(/SSRF/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((fetchMock.mock.calls[0] as any)[1].redirect).toBe('manual');
  });

  it('drops credentials when redirected to another origin and caps the body', async () => {
    const calls: any[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: any) => {
      calls.push({ url, init });
      if (calls.length === 1) return new Response(null, { status: 302, headers: { location: 'https://other.example/x' } });
      return new Response('x'.repeat(5000));
    }));
    const r = await safeFetch('https://a.example/', { resolve: publicResolver, headers: { Authorization: 'Bearer s3cret' }, maxBytes: 100 });
    expect(calls[1].init.headers.Authorization).toBeUndefined();
    expect(r.body.length).toBe(100);
    expect(r.truncated).toBe(true);
  });
});

describe('vault: domain binding is mandatory', () => {
  const rows = [
    { id: '1', name: 'openai', kind: 'openai', allowedDomains: ['api.openai.com'] },
    { id: '2', name: 'nodomains', kind: 'generic', allowedDomains: [] as string[] },
  ];
  it('name lookups are domain-checked too (regression: name match bypassed binding)', () => {
    expect(pickSecretForHost(rows, 'openai', 'api.openai.com')?.id).toBe('1');
    expect(pickSecretForHost(rows, 'openai', 'attacker.example')).toBeNull();
    expect(pickSecretForHost(rows, 'nodomains', 'anything.example')).toBeNull();
  });
  it('subdomains match, look-alikes do not', () => {
    expect(hostMatches('eu.api.example.com', ['api.example.com'])).toBe(true);
    expect(hostMatches('evilapi.example.com', ['api.example.com'])).toBe(false);
    expect(normalizeDomains('https://API.example.com/path, *.foo.com')).toEqual(['api.example.com', 'foo.com']);
  });
  it('redacts secret values from tool output', () => {
    expect(redactSecrets('{"auth":"Bearer sk-12345"}', ['sk-12345'])).toBe('{"auth":"Bearer [REDACTED]"}');
  });
});

describe('session tokens', () => {
  it('carry the session version and reject a forged header', async () => {
    const t = await createSession('owner', 3600, 7);
    expect((await verifySession(t))?.ver).toBe(7);
    const [, b, s] = t.split('.');
    const noneHeader = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    expect(await verifySession(`${noneHeader}.${b}.${s}`)).toBeNull();
  });
});

describe('migration splitter', () => {
  it('keeps ; inside quotes, comments and dollar-quoted bodies', () => {
    const sqlText = `-- don't split; here
CREATE TABLE a (x text DEFAULT 'a;b');
/* block; comment */
CREATE FUNCTION f() RETURNS int AS $$ BEGIN RETURN 1; END; $$ LANGUAGE plpgsql;
SELECT 'it''s; fine';`;
    const out = splitStatements(sqlText);
    expect(out).toHaveLength(3);
    expect(out[1]).toContain('RETURN 1; END;');
    expect(out[2]).toContain("'it''s; fine'");
  });
  it('splits the real schema file', async () => {
    const { readFile } = await import('node:fs/promises');
    const src = await readFile(new URL('../drizzle/0001_schema.sql', import.meta.url), 'utf8');
    const stmts = splitStatements(src);
    expect(stmts.length).toBeGreaterThan(50);
    expect(stmts.every((s) => !s.startsWith('--'))).toBe(true);
  });
});

describe('knowledge base text search', () => {
  it('builds a safe OR tsquery (CJK bigrams, no operators from user input)', () => {
    expect(buildTsQuery("hello & world | !x")).toBe("'hello' | 'world' | 'x'");
    expect(buildTsQuery('向量資料庫')).toBe("'向量' | '量資' | '資料' | '料庫'");
    expect(buildTsQuery("'; DROP TABLE x; --")).toBe("'drop' | 'table' | 'x'");
    expect(buildSearchText('AB 中文')).toBe('ab 中文');
  });
  it('chunks long text with overlap and no empty chunks', () => {
    const text = Array.from({ length: 50 }, (_, i) => `Paragraph ${i}. ${'word '.repeat(40)}`).join('\n\n');
    const chunks = chunkText(text, 1000, 100);
    expect(chunks.length).toBeGreaterThan(5);
    expect(chunks.every((c) => c.length > 0 && c.length <= 1000)).toBe(true);
  });
});

describe('chat engine history', () => {
  const row = (id: string, parentId: string | null, role: string, content = 'x'.repeat(400)): ChainRow => ({ id, parentId, role, content, reasoning: null, toolCallId: null, toolCalls: null, orderNum: 0 });
  it('walks one branch only, in order, and survives cycles', () => {
    const all = [row('u1', null, 'user'), row('a1', 'u1', 'assistant'), row('t1', 'a1', 'tool'), row('a2', 't1', 'assistant'), row('a1b', 'u1', 'assistant')];
    expect(walkChain(all, 'a2').map((r) => r.id)).toEqual(['u1', 'a1', 't1', 'a2']);
    expect(walkChain(all, 'a1b').map((r) => r.id)).toEqual(['u1', 'a1b']);
    const cyc = [row('x', 'y', 'user'), row('y', 'x', 'assistant')];
    expect(walkChain(cyc, 'x')).toHaveLength(2);
  });
  it('never starts the kept tail on a tool result', () => {
    const rows = [row('u1', null, 'user'), row('a1', 'u1', 'assistant'), row('t1', 'a1', 'tool'), row('t2', 't1', 'tool'), row('a2', 't2', 'assistant')];
    const cut = compressionCut(rows, estimateTokens('x'.repeat(400)) * 2.5);
    expect(rows[cut].role).not.toBe('tool');
  });
});

describe('backup format', () => {
  it('accepts the broken v1 shape ({ rows }) and v2 arrays', () => {
    const v1 = normalizePayload({ version: 1, tables: { settings: { rows: [{ key: 'a' }], fields: [] } } });
    expect(v1.tables.settings).toEqual([{ key: 'a' }]);
    expect(() => normalizePayload({ version: 3, tables: {} })).toThrow();
    expect(() => normalizePayload({ version: 2, tables: { x: 'bad' } })).toThrow();
  });
  it('serialises per column type', () => {
    expect(toParam({ a: 1 }, { name: 'v', dataType: 'jsonb', udt: 'jsonb' })).toBe('{"a":1}');
    expect(toParam(['x'], { name: 'v', dataType: 'jsonb', udt: 'jsonb' })).toBe('["x"]');
    expect(toParam(['a.com'], { name: 'd', dataType: 'ARRAY', udt: '_text' })).toEqual(['a.com']);
    expect(toParam([1, 2], { name: 'e', dataType: 'USER-DEFINED', udt: 'vector' })).toBe('[1,2]');
  });
});

describe('storage keys and paths', () => {
  it('only accepts files/… keys without traversal', () => {
    expect(isUserObjectKey('files/abc/report.pdf')).toBe(true);
    expect(isUserObjectKey('backups/aegis-1.json')).toBe(false);
    expect(isUserObjectKey('files/../backups/x')).toBe(false);
    expect(isUserObjectKey('files//x')).toBe(false);
    expect(sanitizeFilename('../../etc/passwd')).toBe('passwd');
  });
  it('normalises folder paths', () => {
    expect(normalizeFolderPath('/a//b/ ')).toBe('a/b');
    expect(() => normalizeFolderPath('a/../b')).toThrow();
    expect(splitFilePath('docs/plan.md')).toEqual({ path: 'docs', name: 'plan.md' });
  });
});

describe('sql helpers', () => {
  it('rowsOf handles drizzle { rows } results (regression: results were treated as arrays)', () => {
    expect(rowsOf({ rows: [{ a: 1 }], fields: [] })).toEqual([{ a: 1 }]);
    expect(rowsOf([{ a: 1 }])).toEqual([{ a: 1 }]);
    expect(rowsOf(undefined)).toEqual([]);
  });
  it('escapes LIKE wildcards', () => {
    expect(escapeLike('50%_off\\')).toBe('50\\%\\_off\\\\');
  });
});
