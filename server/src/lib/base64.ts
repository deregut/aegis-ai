// Portable base64 helpers that avoid node:buffer (for edge runtimes).
// The global TextEncoder/TextDecoder and btoa/atob exist in Node 18+ and Workers.

export const utf8encode = (s: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(s);
export const utf8decode = (b: Uint8Array): string => new TextDecoder().decode(b);

export function b64encode(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

export function b64decode(b64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

export function b64urlEncode(bytes: Uint8Array): string {
  return b64encode(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64urlDecode(b64url: string): Uint8Array {
  const b64 = b64url.replace(/-/g, '+').replace(/_/g, '/');
  const pad = b64.length % 4;
  return b64decode(b64 + (pad ? '='.repeat(4 - pad) : ''));
}
