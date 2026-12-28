import { describe, it, expect } from 'vitest';
import { zipSync, strToU8 } from 'fflate';
import { extractText, extractableKind, docxXmlToText } from './extract.js';
import { makePdf, makeDocx } from './test-fixtures.js';

const para = (...runs: string[]) => `<w:p>${runs.map((r) => `<w:r><w:t xml:space="preserve">${r}</w:t></w:r>`).join('')}</w:p>`;

describe('extractableKind', () => {
  it('detects PDF and DOCX by mime or extension', () => {
    expect(extractableKind('application/pdf', 'x')).toBe('pdf');
    expect(extractableKind('application/octet-stream', 'Report.PDF')).toBe('pdf');
    expect(extractableKind('application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'x')).toBe('docx');
    expect(extractableKind('', 'notes.docx')).toBe('docx');
    expect(extractableKind('application/msword', 'old.doc')).toBeNull();
    expect(extractableKind('text/plain', 'a.txt')).toBeNull();
  });
});

describe('extractText: pdf', () => {
  it('reads the text of every page', async () => {
    const r = await extractText(makePdf(['Hello from page one', 'Second page (with parens)']), 'pdf');
    expect(r.kind).toBe('pdf');
    expect(r.pages).toBe(2);
    expect(r.text).toContain('Hello from page one');
    expect(r.text).toContain('Second page (with parens)');
    expect(r.truncated).toBe(false);
  });

  it('caps the returned text', async () => {
    const r = await extractText(makePdf(['abcdefghijklmnopqrstuvwxyz']), 'pdf', 5);
    expect(r.text).toBe('abcde');
    expect(r.truncated).toBe(true);
  });

  it('rejects bytes that are not a PDF', async () => {
    await expect(extractText(new TextEncoder().encode('plain text'), 'pdf')).rejects.toThrow(/not a PDF/);
  });
});

describe('extractText: docx', () => {
  it('reads paragraphs, tabs, breaks, tables and entities, skipping deletions', async () => {
    const body =
      para('Title &amp; intro') +
      '<w:p><w:r><w:t>a</w:t></w:r><w:r><w:tab/><w:t>b</w:t><w:br/><w:t>c</w:t></w:r></w:p>' +
      '<w:p><w:del w:id="1"><w:r><w:delText>gone</w:delText></w:r></w:del><w:r><w:t>kept</w:t></w:r></w:p>' +
      `<w:tbl><w:tr><w:tc>${para('r1c1')}</w:tc><w:tc>${para('r1c2')}</w:tc></w:tr><w:tr><w:tc>${para('r2c1')}</w:tc><w:tc>${para('中文 &#x263A;')}</w:tc></w:tr></w:tbl>`;
    const r = await extractText(makeDocx(body), 'docx');
    expect(r.kind).toBe('docx');
    expect(r.text).toBe('Title & intro\na\tb\nc\nkept\nr1c1\tr1c2\nr2c1\t中文 ☺');
  });

  it('rejects a zip without word/document.xml and non-zip bytes', async () => {
    const zip = zipSync({ 'a.txt': strToU8('x') });
    await expect(extractText(zip, 'docx')).rejects.toThrow(/word\/document.xml/);
    await expect(extractText(new TextEncoder().encode('nope'), 'docx')).rejects.toThrow(/ZIP/);
  });

  it('docxXmlToText handles self-closing empty runs', () => {
    expect(docxXmlToText('<w:p><w:r><w:t/></w:r><w:r><w:t>x</w:t></w:r></w:p>')).toBe('x\n');
  });
});
