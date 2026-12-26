export const VERSION = '1.1.0';
const started = Date.now();

export function VERSION_INFO() {
  return { version: VERSION, uptimeSeconds: Math.round((Date.now() - started) / 1000) };
}
