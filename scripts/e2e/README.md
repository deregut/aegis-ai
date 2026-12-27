# Split-deployment end-to-end check

Reproduces a real split deployment locally: static front end and API on different
origins over HTTPS, a mock OpenAI-compatible model that streams slowly, and a mock S3.

1. `node mock-llm-s3.mjs` (LLM on /v1, S3 on everything else, port 9920)
2. Server: `CORS_ORIGIN=https://app.aegis.test:8443 S3_ENDPOINT=http://127.0.0.1:9920 … npm start` (port 8880)
   - cross-site variant: front on `https://aegis-front.dev:8443` and `COOKIE_CROSS_SITE=true`
3. `node static-host.mjs ../../web/dist 5173` with `config.js` → `apiBase: 'https://api.aegis.test:8444'`
4. Self-signed cert for `*.aegis.test` and `aegis-front.dev`, then
   `node tls-proxy.mjs 8443 5173` and `node tls-proxy.mjs 8444 8880`
5. Add a chat provider with Base URL `http://127.0.0.1:9920/v1`, model `m-slow`
6. `FRONT=https://app.aegis.test:8443 API=https://api.aegis.test:8444 node split-deploy.mjs`

It checks login cookie, progressive streaming, reload persistence, attachment upload and
thumbnails, file preview, zip download, chat export and logout.
`buffering-proxy.mjs` simulates a proxy that buffers whole responses (port 8891 → 8880).
