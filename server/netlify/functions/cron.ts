// Netlify scheduled function: runs the scheduler/task tick every 5 minutes.
// A tick can be the first invocation after a deploy, so it migrates first.
import { runBackgroundTick } from '../../src/scheduler/runner.js';
import { migrationGate } from '../../src/db/auto-migrate.js';

export default async () => {
  const blocked = await migrationGate();
  if (blocked) return blocked;
  const result = await runBackgroundTick();
  return new Response(JSON.stringify({ ok: true, ...result }), { headers: { 'content-type': 'application/json' } });
};

export const config = { schedule: '*/5 * * * *' };
