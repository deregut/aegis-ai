// Reverse proxy that buffers each response completely before sending it (like a misconfigured nginx/CDN).
import http from 'node:http';
http.createServer((req, res) => {
  const up = http.request({ host: '127.0.0.1', port: 8880, path: req.url, method: req.method, headers: req.headers }, (r) => {
    const chunks = [];
    r.on('data', (c) => chunks.push(c));
    r.on('end', () => { const h = { ...r.headers }; delete h['transfer-encoding']; const b = Buffer.concat(chunks); h['content-length'] = b.length; res.writeHead(r.statusCode, h); res.end(b); });
  });
  req.pipe(up);
}).listen(8891);
