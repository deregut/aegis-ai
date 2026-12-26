/**
 * Helpers shared by raw-SQL call sites.
 *
 * drizzle's `db.execute()` returns `{ rows: [...] }` on both node-postgres and
 * neon-http (never a bare array). Every raw query must go through rowsOf().
 */
export function rowsOf<T = Record<string, any>>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  const r = (result as { rows?: unknown })?.rows;
  return Array.isArray(r) ? (r as T[]) : [];
}

/** Escape LIKE/ILIKE wildcards so user input matches literally (use with ESCAPE '\\'). */
export function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (m) => '\\' + m);
}

/** Postgres unique-violation check across drivers. */
export function isUniqueViolation(err: unknown): boolean {
  const e = err as { code?: string; cause?: { code?: string } } | null;
  return e?.code === '23505' || e?.cause?.code === '23505';
}
