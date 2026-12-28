/**
 * Text extraction for PDF and Word (.docx) files, so they can be read like
 * text files: inlined into chat attachments, returned by file_read and indexed
 * by knowledge-base ingest.
 *
 * Pure JavaScript on every target (Node, Cloudflare Workers, Vercel, Netlify):
 * PDF through unpdf (a serverless build of PDF.js, loaded on first use) and
 * DOCX by unzipping word/document.xml with fflate and reading its text runs.
 */

import { unzipSync } from 'fflate';

/** Largest file that is opened for extraction. */
export const MAX_EXTRACT_INPUT_BYTES = 25_000_000;
/** Most PDF pages read from one file. */
export const MAX_PDF_PAGES = 500;
/** Largest uncompressed XML part read from a .docx. */
const MAX_DOCX_XML_BYTES = 50_000_000;
/** Default cap on returned text (characters). */
export const DEFAULT_MAX_CHARS = 2_000_000;

export type ExtractKind = 'pdf' | 'docx';

export function extractableKind(mime: string | null | undefined, name: string | null | undefined): ExtractKind | null {
  const m = (mime ?? '').toLowerCase();
  const n = (name ?? '').toLowerCase();
  if (m === 'application/pdf' || m === 'application/x-pdf' || n.endsWith('.pdf')) return 'pdf';
  if (m === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' || n.endsWith('.docx')) return 'docx';
  return null;
}

export interface ExtractResult {
  kind: ExtractKind;
  text: string;
  /** text was cut at maxChars, or not every page was read */
  truncated: boolean;
  /** PDF only */
  pages?: number;
}

/** Extract plain text. Throws with a readable message when the file can't be read. */
export async function extractText(bytes: Uint8Array, kind: ExtractKind, maxChars = DEFAULT_MAX_CHARS): Promise<ExtractResult> {
  if (bytes.length > MAX_EXTRACT_INPUT_BYTES) throw new Error(`file is larger than ${Math.round(MAX_EXTRACT_INPUT_BYTES / 1_000_000)} MB; text extraction skipped`);
  const r: { text: string; truncated: boolean; pages?: number } = kind === 'pdf' ? await extractPdf(bytes) : extractDocx(bytes);
  const text = normalize(r.text);
  const cut = text.length > maxChars;
  return { kind, text: cut ? text.slice(0, maxChars) : text, truncated: cut || r.truncated, ...(r.pages !== undefined ? { pages: r.pages } : {}) };
}

function normalize(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/\u0000/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// ── PDF ─────────────────────────────────────────────────────────────────────
async function extractPdf(bytes: Uint8Array): Promise<{ text: string; truncated: boolean; pages: number }> {
  if (!startsWith(bytes, '%PDF-') && !includesHead(bytes, '%PDF-')) throw new Error('not a PDF file');
  const { getDocumentProxy, extractText: pdfText } = await import('unpdf');
  // PDF.js takes ownership of the buffer it is given: pass a copy.
  let doc;
  try {
    doc = await getDocumentProxy(new Uint8Array(bytes));
  } catch (e) {
    const msg = (e as Error)?.message ?? String(e);
    throw new Error(/password/i.test(msg) ? 'the PDF is password-protected' : `the PDF could not be read: ${msg}`);
  }
  try {
    const total = doc.numPages;
    const pages = Array.from({ length: Math.min(total, MAX_PDF_PAGES) }, (_, i) => i + 1);
    const { text } = await pdfText(doc, { pages, mergePages: false });
    const parts = (Array.isArray(text) ? text : [text]).map((t) => t.trim());
    return { text: parts.filter(Boolean).join('\n\n'), truncated: total > MAX_PDF_PAGES, pages: total };
  } finally {
    await doc.loadingTask.destroy().catch(() => {});
  }
}

function startsWith(bytes: Uint8Array, s: string): boolean {
  for (let i = 0; i < s.length; i++) if (bytes[i] !== s.charCodeAt(i)) return false;
  return true;
}

/** Some PDFs have junk before the header; PDF.js accepts it within the first 1 KB. */
function includesHead(bytes: Uint8Array, s: string): boolean {
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, 1024));
  return head.includes(s);
}

// ── DOCX ────────────────────────────────────────────────────────────────────
function extractDocx(bytes: Uint8Array): { text: string; truncated: boolean } {
  if (!(bytes[0] === 0x50 && bytes[1] === 0x4b)) throw new Error('not a .docx file (expected a ZIP container)');
  const parts = unzipParts(bytes, (name) => name === 'word/document.xml' || /^word\/(footnotes|endnotes)\.xml$/.test(name));
  const main = parts['word/document.xml'];
  if (!main) throw new Error('not a Word document (word/document.xml is missing)');
  const out = [docxXmlToText(main)];
  for (const extra of ['word/footnotes.xml', 'word/endnotes.xml']) {
    const t = parts[extra] ? docxXmlToText(parts[extra]) : '';
    if (t.trim()) out.push(t);
  }
  return { text: out.join('\n\n'), truncated: false };
}

function unzipParts(bytes: Uint8Array, want: (name: string) => boolean): Record<string, string> {
  const files = unzipSync(bytes, {
    filter: (f) => {
      if (!want(f.name)) return false;
      if (f.originalSize > MAX_DOCX_XML_BYTES) throw new Error('the document is too large to read');
      return true;
    },
  });
  const out: Record<string, string> = {};
  for (const [name, data] of Object.entries(files)) out[name] = new TextDecoder('utf-8').decode(data);
  return out;
}

/**
 * WordprocessingML → text: one line per paragraph (w:p), tabs for w:tab,
 * line breaks for w:br/w:cr, table cells separated by tabs and rows by lines.
 * Deleted text (w:del / w:delText) and field instructions are skipped.
 */
export function docxXmlToText(xml: string): string {
  const body = xml.replace(/<w:del\b[^>]*>[\s\S]*?<\/w:del>/g, '').replace(/<w:instrText\b[^>]*>[\s\S]*?<\/w:instrText>/g, '');
  let out = '';
  const re = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:t(?:\s[^>]*)?\/>|<w:(tab|br|cr)\b[^>]*\/?>|<\/w:p>|<\/w:tc>|<\/w:tr>|<w:noBreakHyphen\b[^>]*\/>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body))) {
    const tag = m[0];
    if (m[1] !== undefined) out += decodeXml(m[1]);
    else if (m[2] === 'tab') out += '\t';
    else if (m[2] === 'br' || m[2] === 'cr') out += '\n';
    else if (tag === '</w:p>') out += '\n';
    else if (tag === '</w:tc>') out = out.replace(/\n$/, '') + '\t';
    else if (tag === '</w:tr>') out = out.replace(/\t$/, '') + '\n';
    else if (tag.startsWith('<w:noBreakHyphen')) out += '-';
  }
  return out;
}

function decodeXml(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_, e: string) => {
    if (e === 'amp') return '&';
    if (e === 'lt') return '<';
    if (e === 'gt') return '>';
    if (e === 'quot') return '"';
    if (e === 'apos') return "'";
    const code = e.startsWith('#x') ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    try {
      return String.fromCodePoint(code);
    } catch {
      return '';
    }
  });
}

