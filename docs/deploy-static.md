# Deploying the web app as static files (front end and back end on separate hosts)

The static zip is only the front end. It must reach a running Aegis server.
If you run the whole project on one host (Docker, Node, panel), you do not need
the static zip at all: the server already serves the web app.

There are three places to configure. Nothing else needs changing.

## 1. Static host: `config.js` (inside the zip)

Unzip, open `config.js` in the root and set the server's address:

```js
window.AEGIS_CONFIG = {
  apiBase: 'https://api.example.com',   // the Aegis server, no trailing slash, no /api
};
```

Upload every file in the zip to the site root (keep the `assets/` folder).
No rebuild is needed when you change `config.js` later. If your host caches
aggressively, purge the cache after editing it.

SPA routing: `_redirects` (Netlify/Cloudflare Pages) and `404.html` are included,
so deep links like `/chat/…` load the app. On other hosts, rewrite all unknown
paths to `/index.html`.

## 2. Server: environment variables

Set these where the server runs (panel "Startup/Variables", Docker `-e` or
`docker-compose.yml`, Vercel/Netlify project env vars, `wrangler secret put` on
Workers). Restart the server afterwards.

Required on every deployment:

| Variable | Value |
|---|---|
| `DATABASE_URL` | Postgres connection string (e.g. Neon) |
| `S3_ENDPOINT` | Object storage endpoint, e.g. `https://<account>.r2.cloudflarestorage.com` |
| `S3_BUCKET` | Bucket name |
| `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` | Storage keys |
| `S3_REGION` | Usually `auto` (R2) or the bucket's region; default `us-east-1` |
| `ENCRYPTION_KEY` | 32 random bytes, base64: `openssl rand -base64 32` |
| `SESSION_SECRET` | At least 32 random characters: `openssl rand -hex 32` |
| `OWNER_PASSWORD` | Your login password, at least 12 characters |

Extra, only for static front end on another host:

| Variable | Value |
|---|---|
| `CORS_ORIGIN` | The static site's origin, exactly as the browser shows it: `https://app.example.com` (scheme + host, no path, no trailing slash). Several: comma-separated. |
| `COOKIE_CROSS_SITE` | `true` only when the static site and the server are on **different registrable domains** (e.g. `app.pages.dev` + `api.example.com`). Leave `false` for `app.example.com` + `api.example.com`. Requires HTTPS on both. |

Optional: `PORT` (or `SERVER_PORT` on panels), `LOG_LEVEL`, `AUTO_MIGRATE`
(default `true`, creates/updates tables on start), `CRON_SECRET`.

## 3. Object storage: bucket CORS rule

Uploads and previews go straight from the browser to the bucket, so the bucket
must allow the static site's origin:

```json
[
  {
    "AllowedOrigins": ["https://app.example.com"],
    "AllowedMethods": ["GET", "PUT", "HEAD"],
    "AllowedHeaders": ["*"],
    "ExposeHeaders": ["ETag"],
    "MaxAgeSeconds": 3600
  }
]
```

(Cloudflare R2: bucket → Settings → CORS policy. AWS S3: bucket → Permissions → CORS.)
If you also open the app on the server's own address, add that origin too.

## Check

1. Open `https://api.example.com/api/health` → `{"ok":true,"db":true,…}` (`"db":false` = check `DATABASE_URL`).
2. Open the static site → login page. "Cannot reach the Aegis server API" means
   `apiBase` is wrong or the server is down.
3. Login works but every request says unauthorized → `CORS_ORIGIN` does not match
   exactly, or `COOKIE_CROSS_SITE` must be `true` (different domains).
4. File upload fails ("Failed to fetch" or "check the bucket CORS policy") → step 3.

## Example

Static site on Cloudflare Pages at `https://aegis-web.pages.dev`, server at
`https://aegis.example.com`:

- `config.js`: `apiBase: 'https://aegis.example.com'`
- server: `CORS_ORIGIN=https://aegis-web.pages.dev`, `COOKIE_CROSS_SITE=true`
- bucket CORS: `AllowedOrigins: ["https://aegis-web.pages.dev"]`
