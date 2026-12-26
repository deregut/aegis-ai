/*
 * Root entry for hosts that run `node index.js` / `ts-node index.js` from the
 * repository root (Pterodactyl and similar panels, plain VPS, PM2).
 *
 * Builds the web app and the server on first start (or when AEGIS_REBUILD=1),
 * then starts the compiled Node server. Configuration comes from a `.env`
 * file in this folder or from the panel's environment variables.
 */
'use strict';
const { existsSync } = require('node:fs');
const { execSync } = require('node:child_process');
const path = require('node:path');

const root = __dirname;
const serverEntry = path.join(root, 'server', 'dist', 'index.js');
const webIndex = path.join(root, 'web', 'dist', 'index.html');
const rebuild = /^(1|true|yes)$/i.test(String(process.env.AEGIS_REBUILD || ''));

function run(cmd) {
  console.log(`[aegis] ${cmd}`);
  execSync(cmd, { cwd: root, stdio: 'inherit', env: { ...process.env, NODE_ENV: 'development' } });
}

try {
  if (!existsSync(path.join(root, 'node_modules', 'typescript')) || !existsSync(path.join(root, 'node_modules', 'vite'))) {
    // Build tools are devDependencies; install them if the host skipped them.
    run('npm install --include=dev --no-audit --no-fund');
  }
  if (rebuild || !existsSync(webIndex)) run('npm run build -w web');
  if (rebuild || !existsSync(serverEntry)) run('npm run build -w server');
} catch (err) {
  console.error('[aegis] build failed:', err && err.message ? err.message : err);
  process.exit(1);
}

process.chdir(root);
import(require('node:url').pathToFileURL(serverEntry).href).catch((err) => {
  console.error('[aegis] failed to start:', err);
  process.exit(1);
});
