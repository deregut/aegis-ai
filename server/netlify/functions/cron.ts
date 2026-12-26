// Netlify scheduled function: runs the scheduler/task tick every 5 minutes.
import { runBackgroundTick } from '../../src/scheduler/runner.js';

export default async () => {
  const result = await runBackgroundTick();
  return new Response(JSON.stringify({ ok: true, ...result }), { headers: { 'content-type': 'application/json' } });
};

export const config = { schedule: '*/5 * * * *' };
