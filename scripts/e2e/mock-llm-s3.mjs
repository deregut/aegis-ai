import http from 'node:http';
import fs from 'node:fs';
const store = new Map();
http.createServer(async (req, res) => {
  const path = new URL(req.url, 'http://x').pathname;
  const chunks = []; for await (const c of req) chunks.push(c); const raw = Buffer.concat(chunks);
  if (!path.startsWith('/v1/')) {
    res.setHeader('access-control-allow-origin', '*'); res.setHeader('access-control-allow-methods', 'PUT,GET,HEAD,DELETE'); res.setHeader('access-control-allow-headers', '*');
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    if (req.method === 'PUT') { store.set(path, { body: raw, type: req.headers['content-type'] || 'application/octet-stream' }); res.writeHead(200, { etag: '"e"' }); return res.end(); }
    if (req.method === 'DELETE') { store.delete(path); res.writeHead(204); return res.end(); }
    const o = store.get(path); if (!o) { res.writeHead(404); return res.end('<Error><Code>NoSuchKey</Code></Error>'); }
    let b = o.body; const r = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    if (r) { b = b.subarray(+r[1], r[2] ? +r[2] + 1 : undefined); res.writeHead(206, { 'content-type': o.type, 'content-length': b.length, 'content-range': `bytes ${r[1]}-${+r[1] + b.length - 1}/${o.body.length}` }); }
    else res.writeHead(200, { 'content-type': o.type, 'content-length': b.length });
    return res.end(req.method === 'HEAD' ? undefined : b);
  }
  const body = raw.length ? JSON.parse(raw) : {};
  if (path.endsWith('/models')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ data: [{ id: 'm-echo' }] })); }
  fs.writeFileSync(process.env.ECHO_FILE || 'last-llm-request.json', JSON.stringify(body));
  if (body.model === 'm-slow') {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (let i = 1; i <= 10; i++) { res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: `word${i} ` } }] }) + '\n\n'); await new Promise((r) => setTimeout(r, 400)); }
    res.write('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] }) + '\n\n');
    return res.end('data: [DONE]\n\n');
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const ev = (o) => res.write('data: ' + JSON.stringify(o) + '\n\n');
  ev({ choices: [{ delta: { content: 'I see it' } }] });
  ev({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 120, completion_tokens: 8, total_tokens: 128 } });
  res.end('data: [DONE]\n\n');
}).listen(9920);
