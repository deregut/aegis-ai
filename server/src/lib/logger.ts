import pino from 'pino';

/** Read LOG_LEVEL without touching `process` on runtimes that lack it. */
function level(): string {
  const p = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
  return p?.env?.LOG_LEVEL ?? 'info';
}

export const logger = pino({
  level: level(),
  base: undefined,
  timestamp: pino.stdTimeFunctions.isoTime,
  formatters: {
    level: (label) => ({ level: label }),
  },
  // Never log credentials even if a caller passes them in an object.
  redact: {
    paths: ['*.apiKey', '*.authorization', '*.Authorization', '*.password', '*.value', '*.secret', 'headers.authorization', 'headers.cookie'],
    censor: '[redacted]',
  },
});
