// Starts PGlite (Postgres + pgvector) on a free port and runs the integration suite against it.
import { spawn } from 'node:child_process';
import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite-pgvector';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';

const port = 55000 + Math.floor(Math.random() * 1000);
const db = await PGlite.create({ extensions: { vector } });
// maxConnections 2: pg-pool destroys a client whose query failed and reconnects
// at once; with 1 the new socket can be refused while the old one closes.
const server = new PGLiteSocketServer({ db, port, host: '127.0.0.1', maxConnections: 2 });
await server.start();

const placeholder = (n) => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(n))));
const child = spawn(process.platform === 'win32' ? 'npx.cmd' : 'npx', ['vitest', 'run', 'src/integration.test.ts'], {
  stdio: 'inherit',
  env: {
    ...process.env,
    TEST_DATABASE_URL: `postgres://postgres@127.0.0.1:${port}/postgres`,
    S3_ENDPOINT: process.env.S3_ENDPOINT ?? 'https://s3.invalid',
    S3_BUCKET: process.env.S3_BUCKET ?? 'test',
    S3_ACCESS_KEY_ID: process.env.S3_ACCESS_KEY_ID ?? 'test',
    S3_SECRET_ACCESS_KEY: process.env.S3_SECRET_ACCESS_KEY ?? 'test',
    ENCRYPTION_KEY: placeholder(32),
    SESSION_SECRET: placeholder(40),
    OWNER_PASSWORD: 'integration-test-password',
    LOG_LEVEL: 'warn',
  },
});
child.on('exit', async (code) => {
  await server.stop();
  await db.close();
  process.exit(code ?? 1);
});
