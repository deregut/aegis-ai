/**
 * Accept either an API root ("https://host/v1") or the full endpoint
 * ("https://host/v1/messages") and return the full endpoint.
 */
export function withPathSuffix(url: string, suffix: string): string {
  const u = url.trim().replace(/\/+$/, '');
  return u.endsWith(suffix) ? u : `${u}${suffix}`;
}
