/**
 * Plain-text extraction for documents the model cannot read as bytes:
 * PDF (unpdf, works on Node and Workers) and Office Open XML files
 * (DOCX, PPTX, XLSX) via a tiny ZIP reader + DecompressionStream.
 */

export type Extracted = { text: string; kind: 'pdf' | 'docx' | 'pptx' | 'xlsx' } | null;

const lower = (s: string) => s.toLowerCase();

export function extractableKind(name: string, mime = ''): 'pdf' | 'docx' | 'pptx' | 'xlsx' | null {
  const n = lower(name);
  const m = lower(mime);
  if (m === 'application/pdf' || n.endsWith('.pdf')) return 'pdf';
  if (m.includes('wordprocessingml') || n.endsWith('.docx')) return 'docx';
  if (m.includes('presentationml') || n.endsWith('.pptx')) return 'pptx';
  if (m.includes('spreadsheetml') || n.endsWith('.xlsx')) return 'xlsx';
  return null;
}

export async function extractText(name: string, mime: string, bytes: Uint8Array, maxChars = 200_000): Promise<Extracted> {
  const kind = extractableKind(name, mime);
  if (!kind) return null;
  let text = '';
  if (kind === 'pdf') {
    const { extractText: pdfText, getDocumentProxy } = await import('unpdf');
    const pdf = await getDocumentProxy(new Uint8Array(bytes));
    const { text: pages } = await pdfText(pdf, { mergePages: false });
    text = (pages as string[]).map((p, i) => `--- page ${i + 1} ---\n${p.trim()}`).join('\n\n');
  } else {
    const entries = await readZip(bytes);
    if (kind === 'docx') {
      text = xmlToText(entries.get('word/document.xml') ?? '', 'w');
    } else if (kind === 'pptx') {
      const slides = [...entries.keys()]
        .filter((k) => /^ppt\/slides\/slide\d+\.xml$/.test(k))
        .sort((a, b) => Number(a.match(/\d+/)![0]) - Number(b.match(/\d+/)![0]));
      text = slides.map((k, i) => `--- slide ${i + 1} ---\n${xmlToText(entries.get(k)!, 'a')}`).join('\n\n');
    } else {
      text = xlsxToText(entries);
    }
  }
  if (text.length > maxChars) text = `${text.slice(0, maxChars)}\n…(truncated)`;
  return { text, kind };
}

function decodeXml(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, '&');
}

/** Paragraph-aware text from WordprocessingML / DrawingML. */
function xmlToText(xml: string, ns: 'w' | 'a'): string {
  return decodeXml(
    xml
      .replace(new RegExp(`<${ns}:tab\\b[^>]*/>`, 'g'), '\t')
      .replace(new RegExp(`<${ns}:br\\b[^>]*/>`, 'g'), '\n')
      .replace(new RegExp(`</${ns}:p>`, 'g'), '\n')
      .replace(/<\/w:tc>/g, '\t')
      .replace(/<[^>]+>/g, ''),
  )
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function xlsxToText(entries: Map<string, string>): string {
  const shared = [...(entries.get('xl/sharedStrings.xml') ?? '').matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) =>
    decodeXml(m[1].replace(/<[^>]+>/g, '')),
  );
  const sheets = [...entries.keys()].filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/.test(k)).sort();
  return sheets
    .map((k, i) => {
      const rows = [...entries.get(k)!.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)].map((r) =>
        [...r[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)]
          .map((c) => {
            const v = /<v>([\s\S]*?)<\/v>/.exec(c[2] ?? '')?.[1] ?? /<t[^>]*>([\s\S]*?)<\/t>/.exec(c[2] ?? '')?.[1] ?? '';
            return /t="s"/.test(c[1]) ? (shared[Number(v)] ?? '') : decodeXml(v);
          })
          .join('\t'),
      );
      return `--- sheet ${i + 1} ---\n${rows.join('\n')}`;
    })
    .join('\n\n');
}

/** Minimal ZIP reader (stored + deflate), text entries only. */
async function readZip(buf: Uint8Array): Promise<Map<string, string>> {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('not a valid Office file (zip directory missing)');
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const out = new Map<string, string>();
  const dec = new TextDecoder();
  for (let n = 0; n < count && p + 46 <= buf.length; n++) {
    if (dv.getUint32(p, true) !== 0x02014b50) break;
    const method = dv.getUint16(p + 10, true);
    const csize = dv.getUint32(p + 20, true);
    const nameLen = dv.getUint16(p + 28, true);
    const extraLen = dv.getUint16(p + 30, true);
    const commentLen = dv.getUint16(p + 32, true);
    const local = dv.getUint32(p + 42, true);
    const name = dec.decode(buf.subarray(p + 46, p + 46 + nameLen));
    p += 46 + nameLen + extraLen + commentLen;
    if (!/\.xml$/.test(name)) continue;
    const lNameLen = dv.getUint16(local + 26, true);
    const lExtraLen = dv.getUint16(local + 28, true);
    const start = local + 30 + lNameLen + lExtraLen;
    const data = buf.subarray(start, start + csize);
    if (method === 0) out.set(name, dec.decode(data));
    else if (method === 8) out.set(name, dec.decode(await inflateRaw(data)));
  }
  return out;
}

async function inflateRaw(data: Uint8Array): Promise<Uint8Array> {
  const ds = new DecompressionStream('deflate-raw');
  const stream = new Blob([data as BlobPart]).stream().pipeThrough(ds);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
