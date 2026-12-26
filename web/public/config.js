// Aegis AI runtime settings. Edit this file after deploying; no rebuild needed.
//
// apiBase: where the Aegis server runs.
//   ''                          -> same origin (Docker / Node / Workers / Vercel / Netlify full deploy)
//   'https://api.example.com'   -> static-only hosting; the server must list this site's
//                                  origin in CORS_ORIGIN. Prefer a subdomain of the same site
//                                  (app.example.com + api.example.com); for a completely
//                                  different domain also set COOKIE_CROSS_SITE=true on the server.
window.AEGIS_CONFIG = {
  apiBase: '',
};
