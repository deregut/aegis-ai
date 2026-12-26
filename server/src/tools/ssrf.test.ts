import { describe, it, expect } from 'vitest';
import { assertPublicUrl, assertPublicHost, type DnsResolver } from './ssrf.js';

describe('SSRF protection', () => {
  it('blocks localhost', async () => {
    await expect(assertPublicHost('localhost')).rejects.toThrow();
    await expect(assertPublicUrl('http://127.0.0.1:9000/x')).rejects.toThrow();
  });

  it('blocks private ranges', async () => {
    await expect(assertPublicUrl('http://10.0.0.1/')).rejects.toThrow();
    await expect(assertPublicUrl('http://192.168.1.1/')).rejects.toThrow();
    await expect(assertPublicUrl('http://169.254.169.254/')).rejects.toThrow();
  });

  it('blocks non-http protocols', async () => {
    await expect(assertPublicUrl('file:///etc/passwd')).rejects.toThrow();
    await expect(assertPublicUrl('ftp://example.com/x')).rejects.toThrow();
  });
});

describe('injectable DNS resolver', () => {
  it('uses the injected resolver and blocks a private result', async () => {
    const resolver: DnsResolver = async () => ['10.0.0.5'];
    await expect(assertPublicHost('evil.example.com', resolver)).rejects.toThrow();
  });

  it('allows a public result from the injected resolver', async () => {
    const resolver: DnsResolver = async () => ['93.184.216.34'];
    await expect(assertPublicHost('example.com', resolver)).resolves.toBeUndefined();
  });
});
