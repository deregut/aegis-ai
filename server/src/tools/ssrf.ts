/**
 * SSRF protection for every outbound request a model can influence.
 *
 *  - only http(s), no embedded credentials
 *  - every address the host resolves to must be public (IPv4 + IPv6, incl.
 *    IPv4-mapped / NAT64 / 6to4 forms)
 *  - redirects are followed manually and every hop is re-checked
 *  - response bodies are size-capped and requests time out
 *
 * Residual risk: DNS rebinding between our lookup and fetch's own lookup
 * cannot be closed with the standard fetch API; the short TTL window and the
 * per-hop checks keep it narrow.
 */

export type DnsResolver = (hostname: string) => Promise<string[]>;

// ── IPv4 ─────────────────────────────────────────────────────────────────────
function ipv4ToInt(ip: string): number | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  if (parts.some((p) => p > 255)) return null;
  return ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
}

const V4_BLOCKED: [string, number][] = [
  ['0.0.0.0', 8], // "this" network
  ['10.0.0.0', 8], // private
  ['100.64.0.0', 10], // CGNAT
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local / cloud metadata
  ['172.16.0.0', 12], // private
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // TEST-NET-1
  ['192.88.99.0', 24], // 6to4 relay anycast
  ['192.168.0.0', 16], // private
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // TEST-NET-2
  ['203.0.113.0', 24], // TEST-NET-3
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved + broadcast
];

const V4_RANGES = V4_BLOCKED.map(([base, bits]) => {
  const b = ipv4ToInt(base)!;
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return { net: (b & mask) >>> 0, mask };
});

export function isPublicIpv4(ip: string): boolean {
  const n = ipv4ToInt(ip);
  if (n === null) return false;
  return !V4_RANGES.some((r) => ((n & r.mask) >>> 0) === r.net);
}

// ── IPv6 ─────────────────────────────────────────────────────────────────────
/** Parse an IPv6 literal into 8 16-bit groups (supports :: and trailing dotted IPv4). */
function parseIpv6(ip: string): number[] | null {
  let s = ip.toLowerCase();
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);
  const zone = s.indexOf('%');
  if (zone >= 0) s = s.slice(0, zone);
  if (!s.includes(':')) return null;
  const lastColon = s.lastIndexOf(':');
  const lastPart = s.slice(lastColon + 1);
  if (lastPart.includes('.')) {
    const v4 = ipv4ToInt(lastPart);
    if (v4 === null) return null;
    s = s.slice(0, lastColon + 1) + ((v4 >>> 16) & 0xffff).toString(16) + ':' + (v4 & 0xffff).toString(16);
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const parse = (h: string) => (h ? h.split(':').filter((x) => x !== '').map((x) => (/^[0-9a-f]{1,4}$/.test(x) ? parseInt(x, 16) : NaN)) : []);
  const head = parse(halves[0]);
  const rest = halves.length === 2 ? parse(halves[1]) : [];
  const total = head.length + rest.length;
  if ([...head, ...rest].some(Number.isNaN)) return null;
  if (halves.length === 1 && total !== 8) return null;
  if (total > 8) return null;
  const zeros = new Array(8 - total).fill(0);
  return [...head, ...zeros, ...rest];
}

export function isPublicIpv6(ip: string): boolean {
  const g = parseIpv6(ip);
  if (!g) return false;
  const embeddedV4 = (hi: number, lo: number) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  if (g.every((x) => x === 0)) return false; // ::
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return false; // ::1
  // IPv4-mapped ::ffff:a.b.c.d and IPv4-compatible ::a.b.c.d
  if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || g[5] === 0)) return isPublicIpv4(embeddedV4(g[6], g[7]));
  // NAT64 64:ff9b::/96 and 64:ff9b:1::/48
  if (g[0] === 0x64 && g[1] === 0xff9b) return isPublicIpv4(embeddedV4(g[6], g[7]));
  // 6to4 2002::/16 embeds an IPv4 in groups 1-2
  if (g[0] === 0x2002) return isPublicIpv4(embeddedV4(g[1], g[2]));
  if ((g[0] & 0xfe00) === 0xfc00) return false; // fc00::/7 unique local
  if ((g[0] & 0xffc0) === 0xfe80) return false; // fe80::/10 link-local
  if ((g[0] & 0xffc0) === 0xfec0) return false; // fec0::/10 site-local (deprecated)
  if ((g[0] & 0xff00) === 0xff00) return false; // multicast
  if (g[0] === 0x2001 && g[1] === 0x0db8) return false; // documentation
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return false; // discard-only 100::/64
  if (g[0] === 0x2001 && g[1] === 0) return false; // Teredo 2001::/32
  return true;
}

export function isPublicIp(ip: string): boolean {
  return ip.includes(':') ? isPublicIpv6(ip) : isPublicIpv4(ip);
}

// ── DNS ──────────────────────────────────────────────────────────────────────
/** Node resolver (dynamic import keeps node:dns out of edge bundles). */
export const nodeDnsResolver: DnsResolver = async (hostname) => {
  const { lookup } = await import('node:dns/promises');
  const r = await lookup(hostname, { all: true, verbatim: true });
  return r.map((e) => e.address);
};

/** DNS-over-HTTPS resolver for runtimes without node:dns (Cloudflare Workers). */
export const dohResolver: DnsResolver = async (hostname) => {
  const ask = async (type: 'A' | 'AAAA') => {
    const res = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(hostname)}&type=${type}`, {
      headers: { accept: 'application/dns-json' },
    });
    if (!res.ok) throw new Error(`DoH ${res.status}`);
    const json = (await res.json()) as { Answer?: { type: number; data: string }[] };
    const want = type === 'A' ? 1 : 28;
    return (json.Answer ?? []).filter((a) => a.type === want).map((a) => a.data);
  };
  const [a, aaaa] = await Promise.all([ask('A'), ask('AAAA').catch(() => [] as string[])]);
  return [...a, ...aaaa];
};

let nodeDnsAvailable: boolean | null = null;
/** Default: node:dns when available, DoH otherwise. */
export const defaultResolver: DnsResolver = async (hostname) => {
  if (nodeDnsAvailable !== false) {
    try {
      const r = await nodeDnsResolver(hostname);
      nodeDnsAvailable = true;
      return r;
    } catch (err) {
      if (nodeDnsAvailable === true) throw err; // real lookup failure on Node
      nodeDnsAvailable = false;
    }
  }
  return dohResolver(hostname);
};

const BLOCKED_NAMES = [/^localhost\.?$/i, /\.localhost\.?$/i, /^metadata\.google\.internal\.?$/i, /\.internal\.?$/i, /\.local\.?$/i];

export async function assertPublicHost(host: string, resolve: DnsResolver = defaultResolver): Promise<void> {
  let hostname = host;
  if (hostname.startsWith('[')) hostname = hostname.slice(1, hostname.indexOf(']'));
  else {
    const portMatch = /:(\d+)$/.exec(hostname);
    if (portMatch && hostname.split(':').length === 2) hostname = hostname.slice(0, -portMatch[0].length);
  }
  if (!hostname) throw new Error('SSRF blocked: empty host');
  if (BLOCKED_NAMES.some((re) => re.test(hostname))) throw new Error('SSRF blocked: localhost/private host is not allowed');

  const literal = ipv4ToInt(hostname) !== null || parseIpv6(hostname) !== null;
  let addresses: string[];
  if (literal) addresses = [hostname];
  else {
    try {
      addresses = await resolve(hostname);
    } catch {
      throw new Error('SSRF blocked: could not resolve host');
    }
  }
  if (!addresses.length) throw new Error('SSRF blocked: host has no addresses');
  for (const addr of addresses) {
    if (!isPublicIp(addr)) throw new Error(`SSRF blocked: ${host} resolves to non-public address ${addr}`);
  }
}

export async function assertPublicUrl(rawUrl: string, resolve?: DnsResolver): Promise<URL> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error('Invalid URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('URL must be http(s)');
  if (url.username || url.password) throw new Error('URLs with embedded credentials are not allowed');
  await assertPublicHost(url.hostname, resolve);
  return url;
}

export interface SafeFetchOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  maxRedirects?: number;
  maxBytes?: number;
  timeoutMs?: number;
  resolve?: DnsResolver;
  signal?: AbortSignal;
}

export interface SafeFetchResult {
  status: number;
  headers: Headers;
  url: string;
  body: Uint8Array;
  truncated: boolean;
}

/** Read at most maxBytes of a body. */
export async function readCapped(res: Response, maxBytes: number): Promise<{ body: Uint8Array; truncated: boolean }> {
  if (!res.body) return { body: new Uint8Array(), truncated: false };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.length > maxBytes) {
      chunks.push(value.subarray(0, maxBytes - size));
      size = maxBytes;
      truncated = true;
      await reader.cancel().catch(() => {});
      break;
    }
    chunks.push(value);
    size += value.length;
  }
  const out = new Uint8Array(size);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return { body: out, truncated };
}

/** fetch() with SSRF checks on every hop, manual redirects, timeout and size cap. */
export async function safeFetch(rawUrl: string, opts: SafeFetchOptions = {}): Promise<SafeFetchResult> {
  const maxRedirects = opts.maxRedirects ?? 5;
  const maxBytes = opts.maxBytes ?? 4_000_000;
  const timeout = AbortSignal.timeout(opts.timeoutMs ?? 30_000);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  let url = await assertPublicUrl(rawUrl, opts.resolve);
  let method = (opts.method ?? 'GET').toUpperCase();
  let body = opts.body;
  let headers = { ...(opts.headers ?? {}) };
  for (let hop = 0; ; hop++) {
    const res = await fetch(url.toString(), { method, headers, body: method === 'GET' || method === 'HEAD' ? undefined : body, redirect: 'manual', signal });
    const loc = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && loc) {
      await res.body?.cancel().catch(() => {});
      if (hop >= maxRedirects) throw new Error('too many redirects');
      const next = await assertPublicUrl(new URL(loc, url).toString(), opts.resolve);
      if (next.origin !== url.origin) {
        // never forward credentials to another origin
        headers = Object.fromEntries(Object.entries(headers).filter(([k]) => !/^(authorization|cookie|x-api-key|proxy-authorization)$/i.test(k)));
      }
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
        method = 'GET';
        body = undefined;
      }
      url = next;
      continue;
    }
    const { body: bytes, truncated } = await readCapped(res, maxBytes);
    return { status: res.status, headers: res.headers, url: url.toString(), body: bytes, truncated };
  }
}
