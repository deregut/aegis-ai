export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

declare global {
  interface Window {
    AEGIS_CONFIG?: { apiBase?: string };
  }
}

/**
 * Where the API lives. Empty (default) = same origin as the web app.
 * For static-only hosting set `apiBase` in /config.js, e.g. "https://api.example.com".
 */
export const API_BASE = (typeof window !== 'undefined' ? window.AEGIS_CONFIG?.apiBase ?? '' : '').replace(/\/+$/, '');
export const apiUrl = (path: string) => `${API_BASE}/api${path}`;

const NO_BACKEND =
  'Cannot reach the Aegis server API. If this page is on a static-only host, set apiBase in config.js to your server address (or run the whole project on your server instead).';

/** A static host answers /api/... with index.html or 404: that means there is no backend behind it. */
function assertBackend(res: Response) {
  const ct = res.headers.get('content-type') ?? '';
  if (ct.includes('text/html') || (!API_BASE && (res.status === 404 || res.status === 405) && !ct.includes('json'))) {
    throw new ApiError(502, NO_BACKEND);
  }
}

export async function api<T = any>(path: string, options: RequestInit = {}): Promise<T> {
  const res = await fetch(apiUrl(path), {
    credentials: 'include',
    ...options,
    headers: { 'Content-Type': 'application/json', ...(options.headers ?? {}) },
  }).catch(() => {
    throw new ApiError(502, NO_BACKEND);
  });
  assertBackend(res);
  if (!res.ok) {
    if (res.status === 401 && !location.pathname.startsWith('/login')) {
      location.href = '/login';
      throw new ApiError(401, 'unauthorized');
    }
    const body = await res.json().catch(() => ({}));
    const detail = Array.isArray(body.issues) ? `: ${body.issues.join('; ')}` : '';
    throw new ApiError(res.status, (body.error ?? `HTTP ${res.status}`) + detail);
  }
  if (res.status === 204) return undefined as T;
  const ct = res.headers.get('content-type') ?? '';
  return (ct.includes('json') ? res.json() : res.text()) as Promise<T>;
}

/** Fetch a text endpoint (e.g. SKILL.md). */
export async function apiText(path: string): Promise<string> {
  const res = await fetch(apiUrl(path), { credentials: 'include' });
  if (!res.ok) throw new ApiError(res.status, `HTTP ${res.status}`);
  return res.text();
}

/** Open a download in a new tab (the session cookie is sent with the navigation). */
/**
 * Start a download from the API. A plain link click keeps this page open (the
 * server answers with Content-Disposition: attachment) and carries the session
 * cookie whether the API is on this origin or another one; popup blockers and
 * noopener windows are avoided.
 */
export function apiDownload(path: string) {
  const a = document.createElement('a');
  a.href = apiUrl(path);
  a.rel = 'noopener';
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

/** Read a Server-Sent Events response, calling onEvent for each JSON `data:` payload. */
export { assertBackend, NO_BACKEND };

export async function readEvents(res: Response, onEvent: (ev: any) => void): Promise<void> {
  if (!res.body) return;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let data: string[] = [];
  const flush = () => {
    if (!data.length) return;
    const raw = data.join('\n');
    data = [];
    try {
      onEvent(JSON.parse(raw));
    } catch {
      /* ignore malformed event */
    }
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx: number;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).replace(/\r$/, '');
      buf = buf.slice(idx + 1);
      if (line === '') flush();
      else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    }
  }
  flush();
}

/** Upload a browser File through a presigned PUT and register it. */
export async function uploadFile(file: File, opts: { projectId?: string | null; path?: string } = {}) {
  const contentType = file.type || 'application/octet-stream';
  const { url, key } = await api<{ url: string; key: string }>('/files/presign', {
    method: 'POST',
    body: JSON.stringify({ filename: file.name, contentType, projectId: opts.projectId || null }),
  });
  const put = await fetch(url, { method: 'PUT', body: file, headers: { 'Content-Type': contentType } });
  if (!put.ok) throw new Error(`upload to storage failed (HTTP ${put.status}); check the bucket CORS policy`);
  return api('/files/complete', {
    method: 'POST',
    body: JSON.stringify({ key, filename: file.name, projectId: opts.projectId || null, path: opts.path, mime: contentType }),
  });
}
