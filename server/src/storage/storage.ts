import { AwsClient } from 'aws4fetch';
import { env } from '../env.js';

/** Presigned URLs are short-lived (aws4fetch would default to 24h). */
export const PRESIGN_TTL_SECONDS = 15 * 60;

let client: AwsClient | null = null;
function aws(): AwsClient {
  if (!client) {
    client = new AwsClient({
      accessKeyId: env.S3_ACCESS_KEY_ID,
      secretAccessKey: env.S3_SECRET_ACCESS_KEY,
      region: env.S3_REGION,
      service: 's3',
    });
  }
  return client;
}

export function bucketName(): string {
  return env.S3_BUCKET;
}

function endpoint(): string {
  return env.S3_ENDPOINT.replace(/\/+$/, '');
}

function encodeKey(key: string): string {
  return key.split('/').map(encodeURIComponent).join('/');
}

export function objectUrl(key: string): string {
  return `${endpoint()}/${bucketName()}/${encodeKey(key)}`;
}

/** Object keys the browser may write: files/… only, no traversal or control chars. */
export function isUserObjectKey(key: string): boolean {
  return /^files\/[^\0-\x1f]+$/.test(key) && !key.split('/').some((p) => p === '..' || p === '.' || p === '') && key.length <= 900;
}

export function sanitizeFilename(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? 'file';
  const clean = base.replace(/[\0-\x1f\x7f]/g, '').replace(/[<>:"|?*]/g, '_').trim().slice(0, 200);
  return clean && clean !== '.' && clean !== '..' ? clean : 'file';
}

/** Storage prefix of a file space: one folder per project, `general` for files outside projects. */
export function spacePrefix(projectId: string | null | undefined): string {
  return `files/${projectId || 'general'}/`;
}

export function newObjectKey(filename: string, projectId?: string | null): string {
  return `${spacePrefix(projectId)}${crypto.randomUUID()}/${sanitizeFilename(filename)}`;
}

async function presign(url: string, method: string, headers?: Record<string, string>): Promise<string> {
  const u = new URL(url);
  u.searchParams.set('X-Amz-Expires', String(PRESIGN_TTL_SECONDS));
  const req = await aws().sign(u.toString(), { method, headers, aws: { signQuery: true } });
  return req.url;
}

/** Browser PUT must send exactly this Content-Type (it is part of the signature). */
export function presignPut(key: string, contentType: string): Promise<string> {
  return presign(objectUrl(key), 'PUT', { 'Content-Type': contentType });
}

export function presignGet(key: string, downloadName?: string): Promise<string> {
  const u = new URL(objectUrl(key));
  if (downloadName) u.searchParams.set('response-content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(downloadName)}`);
  return presign(u.toString(), 'GET');
}

export async function multipartStart(key: string, contentType: string): Promise<{ uploadId: string }> {
  const res = await aws().fetch(`${objectUrl(key)}?uploads=`, { method: 'POST', headers: { 'Content-Type': contentType } });
  if (!res.ok) throw new Error(`multipart init failed: ${res.status}`);
  const match = /<UploadId>([^<]+)<\/UploadId>/.exec(await res.text());
  if (!match) throw new Error('multipart init: no UploadId');
  return { uploadId: match[1] };
}

export function multipartPresignPart(key: string, uploadId: string, partNumber: number): Promise<string> {
  if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10000) throw new Error('partNumber must be 1-10000');
  return presign(`${objectUrl(key)}?partNumber=${partNumber}&uploadId=${encodeURIComponent(uploadId)}`, 'PUT');
}

function xmlEscape(s: string): string {
  return s.replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[c]!);
}

export async function multipartComplete(key: string, uploadId: string, parts: { partNumber: number; etag: string }[]): Promise<void> {
  if (!Array.isArray(parts) || !parts.length) throw new Error('parts required');
  const xml = [
    '<CompleteMultipartUpload>',
    ...[...parts]
      .sort((a, b) => a.partNumber - b.partNumber)
      .map((p) => `  <Part><PartNumber>${Number(p.partNumber)}</PartNumber><ETag>${xmlEscape(String(p.etag))}</ETag></Part>`),
    '</CompleteMultipartUpload>',
  ].join('\n');
  const res = await aws().fetch(`${objectUrl(key)}?uploadId=${encodeURIComponent(uploadId)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/xml' },
    body: xml,
  });
  const text = await res.text();
  // S3 can answer 200 with an <Error> body for CompleteMultipartUpload.
  if (!res.ok || /<Error>/.test(text)) throw new Error(`multipart complete failed: ${res.status} ${text.slice(0, 300)}`);
}

export async function multipartAbort(key: string, uploadId: string): Promise<void> {
  await aws().fetch(`${objectUrl(key)}?uploadId=${encodeURIComponent(uploadId)}`, { method: 'DELETE' });
}

export async function headObject(key: string): Promise<{ size: number; contentType: string; etag: string } | null> {
  const res = await aws().fetch(objectUrl(key), { method: 'HEAD' });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`HEAD failed: ${res.status}`);
  return {
    size: Number(res.headers.get('content-length') ?? 0),
    contentType: res.headers.get('content-type') ?? 'application/octet-stream',
    etag: (res.headers.get('etag') ?? '').replace(/"/g, ''),
  };
}

export async function putObject(key: string, body: string | Uint8Array, contentType: string): Promise<void> {
  const res = await aws().fetch(objectUrl(key), { method: 'PUT', headers: { 'Content-Type': contentType }, body: body as BodyInit });
  if (!res.ok) throw new Error(`upload failed: ${res.status} ${(await res.text().catch(() => '')).slice(0, 200)}`);
}

/** Download an object; `maxBytes` caps what is read into memory. */
export async function getObject(key: string, maxBytes = 10_000_000): Promise<{ body: Uint8Array; contentType: string; truncated: boolean }> {
  const res = await aws().fetch(objectUrl(key));
  if (!res.ok) throw new Error(`download failed: ${res.status}`);
  const { readCapped } = await import('../tools/ssrf.js');
  const { body, truncated } = await readCapped(res, maxBytes);
  return { body, contentType: res.headers.get('content-type') ?? 'application/octet-stream', truncated };
}

/** Streamed GET for proxying large objects (e.g. backup download). */
export async function getObjectStream(key: string): Promise<Response> {
  return aws().fetch(objectUrl(key));
}
