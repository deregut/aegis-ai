import type { Schedule } from '../db/schema.js';
import { tickSchedules } from './scheduler.js';
import { runPendingTasks } from '../console/console.js';
import { runAgentPrompt } from '../console/run.js';
import { expireStaleApprovals } from '../permissions/approvals.js';
import { logger } from '../lib/logger.js';

/**
 * What a scheduled run does. payload:
 *   { prompt: string, agentId?: string, projectId?: string, conversationId?: string }
 * The prompt runs through the chat engine (as the agent when agentId is set),
 * in the given conversation or a new one titled after the schedule.
 */
export async function executeSchedule(s: Schedule): Promise<void> {
  const payload = (s.payload ?? {}) as { prompt?: unknown; agentId?: unknown; projectId?: unknown; conversationId?: unknown };
  const prompt = typeof payload.prompt === 'string' ? payload.prompt.trim() : '';
  if (!prompt) {
    logger.warn({ scheduleId: s.id }, 'schedule has no payload.prompt; nothing to run');
    return;
  }
  const res = await runAgentPrompt({
    content: prompt,
    agentId: typeof payload.agentId === 'string' ? payload.agentId : undefined,
    projectId: typeof payload.projectId === 'string' ? payload.projectId : undefined,
    conversationId: typeof payload.conversationId === 'string' ? payload.conversationId : undefined,
    title: `Schedule: ${s.name}`,
  });
  if (!res.ok) throw new Error(res.error ?? 'scheduled prompt failed');
}

/** One background pass: due schedules, queued console tasks, stale approvals. */
export async function runBackgroundTick(): Promise<{ schedulesRan: number; schedulesFailed: number; tasksRan: number }> {
  const sched = await tickSchedules((s) => executeSchedule(s));
  let tasksRan = 0;
  try {
    tasksRan = await runPendingTasks(3);
  } catch (err) {
    logger.error({ err }, 'task runner failed');
  }
  await expireStaleApprovals().catch((err) => logger.warn({ err }, 'approval expiry failed'));
  return { schedulesRan: sched.ran, schedulesFailed: sched.failed, tasksRan };
}
