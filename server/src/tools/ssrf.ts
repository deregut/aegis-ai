const PRIVATE_PREFIXES = [
  '10.',
  '127.',
  '169.254.',
  '172.16.',
  '172.17.',
  '172.18.',
  '172.19.',
  '172.20.',
  '172.21.',
  '172.22.',
  '172.23.',
  '172.24.',
  '172.25.',
  '172.26.',
  '172.27.',
  '172.28.',
  '172.29.',
  '172.30.',
  '172.31.',
  '192.168.',
  '0.',
];

function isPublicIpv4(ip: string): boolean {
  for (const p of PRIVATE_PREFIXES) {
    if (ip.startsWith(p)) return false;
  }
  if (ip === '::1' || ip.startsWith('fc') || ip.startsWith('fd')) return false;
  if (ip.startsWith('fe8') || ip.startsWith('fe9') || ip.startsWith('fea') || ip.startsWith('feb')) return false;
  if (ip === '::') return false;
  return true;
}

/**
 * DNS resolver abstraction. On Node the default lazily loads node:dns/
 * promises (kept behind a dynamic import so it never enters an edge bundle);
 * on edge runtimes a caller (or the platform adapter) injects a resolver
 * backed by fetch to a DoH endpoint or a native lookup.
 */
export type DnsResolver = (hostname: string) => Promise<string[]>;

export const nodeDnsResolver: DnsResolver = async (hostname) => {
  // Dynamic import keeps node:dns out of serverless bundles; only exercised on
  // Node/self-hosted where it is available.
  const { lookup } = await import('node:dns/promises');
  const r = await lookup(hostname, { all: true });
  return r.map((e) => e.address);
};

export async function assertPublicHost(host: string, resolve: DnsResolver = nodeDnsResolver): Promise<void> {
  const portMatch = /:(\d+)$/.exec(host);
  const hostname = portMatch ? host.slice(0, host.length - portMatch[0].length) : host;
  if (hostname === 'localhost' || hostname === '0.0.0.0') {
    throw new Error('SSRF blocked: localhost/private host is not allowed');
  }
  const isIp = /^\d+\.\d+\.\d+\.\d+$/.test(hostname);
  let addresses: string[];
  try {
    if (isIp) {
      addresses = [hostname];
    } else {
      addresses = await resolve(hostname);
    }
  } catch {
    throw new Error('SSRF blocked: could not resolve host');
  }
  for (const addr of addresses) {
    if (!isPublicIpv4(addr)) {
      throw new Error(`SSRF blocked: ${host} resolves to non-public address ${addr}`);
    }
  }
}

export async function assertPublicUrl(rawUrl: string, resolve?: DnsResolver): Promise<URL> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error('Invalid URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('URL must be http(s)');
  }
  await assertPublicHost(url.hostname, resolve);
  return url;
}
