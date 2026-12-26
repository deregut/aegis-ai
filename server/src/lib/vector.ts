import { sql, type SQL } from 'drizzle-orm';

/** Dimensions that have a partial HNSW index (see drizzle/0001_schema.sql). */
export const INDEXED_DIMS = new Set([384, 768, 1024, 1536, 3072]);

export function vectorLiteral(v: number[]): string {
  if (!v.every((x) => Number.isFinite(x))) throw new Error('embedding contains non-finite values');
  return `[${v.join(',')}]`;
}

/**
 * Cosine distance between `column` and `v`, written so Postgres can use the
 * per-dimension partial index: the same cast expression as the index, plus a
 * `vector_dims(col) = dim` filter (also prevents "different dimensions"
 * errors when stored vectors come from another embedding model).
 */
export function cosineDistance(column: SQL, v: number[]): { distance: SQL; filter: SQL } {
  const dim = v.length;
  if (!Number.isInteger(dim) || dim < 1 || dim > 16000) throw new Error('bad embedding dimension');
  const lit = vectorLiteral(v);
  const cast = dim === 3072 ? sql.raw(`halfvec(${dim})`) : sql.raw(`vector(${dim})`);
  return {
    distance: sql`((${column})::${cast} <=> ${lit}::${cast})`,
    filter: sql`(${column} IS NOT NULL AND vector_dims(${column}) = ${sql.raw(String(dim))})`,
  };
}
