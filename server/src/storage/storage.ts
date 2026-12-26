import { AwsClient } from 'aws4fetch';
import { env } from '../env.js';

export const aws = new AwsClient({
  accessKeyId: env.S3_ACCESS_KEY_ID,
  secretAccessKey: env.S3_SECRET_ACCESS_KEY,
  region: env.S3_REGION,
  service: 's3',
});

export const bucket = env.S3_BUCKET;

function stripTrailingSlash(u: string): string {
  return u.endsWith('/') ? u.slice(0, -1) : u;
}

export const endpoint = stripTrailingSlash(env.S3_ENDPOINT);

export function objectUrl(key: string): string {
  return `${endpoint}/${bucket}/${encodeKey(key)}`;
}

function encodeKey(key: string): string {
  return key.split('/').map(encodeURIComponent).join('/');
}

export async function presignPut(
  key: string,
  contentType: string,
): Promise<string> {
  const url = `${endpoint}/${bucket}/${encodeKey(key)}`;
  const req = await aws.sign(url, {
    method: 'PUT',
    headers: { 'Content-Type': contentType },
    aws: { signQuery: true, sessionToken: undefined },
  });
  return req.url;
}

export async function multipartStart(key: string, contentType: string): Promise<{ uploadId: string }> {
  const url = `${endpoint}/${bucket}/${encodeKey(key)}?uploads=`;
  const res = await aws.fetch(url, { method: 'POST', headers: { 'Content-Type': contentType } });
  if (!res.ok) throw new Error(`multipart init failed: ${res.status}`);
  const text = await res.text();
  const match = /<UploadId>([^<]+)<\/UploadId>/.exec(text);
  if (!match) throw new Error('multipart init: no UploadId');
  return { uploadId: match[1] };
}

export async function multipartPresignPart(
  key: string,
  uploadId: string,
  partNumber: number,
): Promise<string> {
  const url = `${endpoint}/${bucket}/${encodeKey(key)}?partNumber=${partNumber}&uploadId=${encodeURIComponent(uploadId)}`;
  const req = await aws.sign(url, { method: 'PUT', aws: { signQuery: true, sessionToken: undefined } });
  return req.url;
}

export async function multipartComplete(
  key: string,
  uploadId: string,
  parts: { partNumber: number; etag: string }[],
): Promise<void> {
  const xml = [
    '<CompleteMultipartUpload>',
    ...parts
      .sort((a, b) => a.partNumber - b.partNumber)
      .map((p) => `  <Part><PartNumber>${p.partNumber}</PartNumber><ETag>${p.etag}</ETag></Part>`),
    '</CompleteMultipartUpload>',
  ].join('\n');
  const url = `${endpoint}/${bucket}/${encodeKey(key)}?uploadId=${encodeURIComponent(uploadId)}`;
  const res = await aws.fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/xml' },
    body: xml,
  });
  if (!res.ok) throw new Error(`multipart complete failed: ${res.status} ${await res.text()}`);
}

export async function multipartAbort(key: string, uploadId: string): Promise<void> {
  const url = `${endpoint}/${bucket}/${encodeKey(key)}?uploadId=${encodeURIComponent(uploadId)}`;
  await aws.fetch(url, { method: 'DELETE' });
}

export async function presignGet(key: string): Promise<string> {
  const url = `${endpoint}/${bucket}/${encodeKey(key)}`;
  const req = await aws.sign(url, { method: 'GET', aws: { signQuery: true, sessionToken: undefined } });
  return req.url;
}
