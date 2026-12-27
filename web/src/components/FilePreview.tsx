import { useEffect, useState } from 'react';
import { apiUrl } from '../api/client';
import { Button } from './ui';
import MdInner from './MdInner';

export interface PreviewFile { id: string; name: string; mime?: string | null; size: number }

const TEXT_EXT = /\.(txt|md|markdown|csv|tsv|json|jsonl|ya?ml|toml|ini|log|xml|html?|css|scss|js|jsx|ts|tsx|mjs|cjs|py|rb|go|rs|java|kt|c|h|cpp|hpp|cs|php|sh|bash|zsh|sql|r|swift|lua|pl|vue|svelte|dockerfile|gitignore)$/i;

export function previewKind(f: PreviewFile): 'image' | 'pdf' | 'audio' | 'video' | 'markdown' | 'csv' | 'text' | 'office' | null {
  const m = (f.mime ?? '').toLowerCase();
  const n = f.name.toLowerCase();
  if (m.startsWith('image/') && !m.includes('svg')) return 'image';
  if (m === 'application/pdf' || n.endsWith('.pdf')) return 'pdf';
  if (m.startsWith('audio/')) return 'audio';
  if (m.startsWith('video/')) return 'video';
  if (m.includes('officedocument') || /\.(docx|pptx|xlsx)$/.test(n)) return 'office';
  if (/\.(md|markdown)$/.test(n)) return 'markdown';
  if (/\.(csv|tsv)$/.test(n)) return 'csv';
  if (m.startsWith('text/') || m.includes('json') || m.includes('xml') || m.includes('javascript') || TEXT_EXT.test(n)) return 'text';
  return null;
}

function parseCsv(text: string, sep: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') q = false;
      else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === sep) {
      row.push(cell);
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
      if (rows.length >= 500) break;
    } else cell += ch;
  }
  if (cell || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

export default function FilePreview({ file, onClose, onDownload }: { file: PreviewFile; onClose: () => void; onDownload: () => void }) {
  const kind = previewKind(file);
  const src = apiUrl(`/files/${file.id}/content`);
  const [text, setText] = useState<string | null>(null);
  const [err, setErr] = useState('');
  const isText = kind === 'text' || kind === 'markdown' || kind === 'csv' || kind === 'office';
  const tooBig = isText && kind !== 'office' && file.size > 3_000_000;

  useEffect(() => {
    setText(null);
    setErr('');
    if (!isText || tooBig) return;
    fetch(kind === 'office' ? apiUrl(`/files/${file.id}/text`) : src, { credentials: 'include' })
      .then(async (r) => (r.ok ? setText(await r.text()) : setErr(`Could not load the file (HTTP ${r.status}).`)))
      .catch((e) => setErr(String(e)));
  }, [file.id]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  let body: React.ReactNode;
  if (!kind) body = <div style={empty}>No preview for this file type. Download it to open it.</div>;
  else if (tooBig) body = <div style={empty}>This file is too large to preview. Download it to open it.</div>;
  else if (err) body = <div style={{ ...empty, color: '#f87171' }}>{err}</div>;
  else if (kind === 'image') body = <img src={src} alt={file.name} style={{ maxWidth: '100%', maxHeight: '100%', objectFit: 'contain', margin: 'auto', display: 'block' }} />;
  else if (kind === 'pdf') body = <iframe src={src} title={file.name} style={{ width: '100%', height: '100%', border: 0, background: '#fff' }} />;
  else if (kind === 'audio') body = <audio src={src} controls style={{ width: '100%', marginTop: 40 }} />;
  else if (kind === 'video') body = <video src={src} controls style={{ maxWidth: '100%', maxHeight: '100%', margin: 'auto', display: 'block' }} />;
  else if (text === null) body = <div style={empty}>Loading…</div>;
  else if (kind === 'markdown')
    body = (
      <div className="markdown-body" style={{ color: '#e5e7eb', padding: '4px 8px' }}>
        <MdInner>{text}</MdInner>
      </div>
    );
  else if (kind === 'csv') {
    const rows = parseCsv(text, file.name.toLowerCase().endsWith('.tsv') ? '\t' : ',');
    body = (
      <div style={{ overflow: 'auto' }}>
        <table style={{ borderCollapse: 'collapse', fontSize: 13, color: '#e5e7eb' }}>
          <tbody>
            {rows.map((r, i) => (
              <tr key={i} style={{ background: i === 0 ? '#1f2937' : 'transparent' }}>
                {r.map((c, j) => (
                  <td key={j} style={{ border: '1px solid #1f2937', padding: '4px 8px', whiteSpace: 'nowrap' }}>{c}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
        {rows.length >= 500 && <div style={{ ...empty, marginTop: 8 }}>Showing the first 500 rows.</div>}
      </div>
    );
  } else body = <pre style={{ margin: 0, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontSize: 13, color: '#e5e7eb', fontFamily: 'ui-monospace, monospace' }}>{text}</pre>;

  return (
    <div onClick={onClose} style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.7)', zIndex: 60, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 12 }}>
      <div onClick={(e) => e.stopPropagation()} style={{ background: '#0f172a', border: '1px solid #1f2937', borderRadius: 12, width: 'min(1100px, 100%)', height: 'min(88vh, 100%)', display: 'flex', flexDirection: 'column' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '10px 14px', borderBottom: '1px solid #1f2937' }}>
          <div style={{ flex: 1, minWidth: 0, fontWeight: 600, color: '#f1f5f9', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{file.name}</div>
          <Button variant="ghost" onClick={onDownload}>Download</Button>
          <Button variant="ghost" onClick={onClose}>Close</Button>
        </div>
        <div style={{ flex: 1, overflow: 'auto', padding: 14, minHeight: 0 }}>{body}</div>
      </div>
    </div>
  );
}

const empty: React.CSSProperties = { color: '#94a3b8', fontSize: 14, textAlign: 'center', marginTop: 40 };
