import { describe, it, expect } from 'vitest';
import { followTurn } from './follow';

/** Scripted server: answers /running from a list (true/false/'err'), counts reloads. */
function harness(answers: (boolean | 'err')[], cancelAfterReloads = Infinity) {
  const log: string[] = [];
  let i = 0;
  let reloads = 0;
  return {
    log,
    deps: {
      isRunning: async () => {
        const a = answers[Math.min(i++, answers.length - 1)];
        log.push(`running:${a}`);
        if (a === 'err') throw new Error('network');
        return a;
      },
      reload: async () => {
        reloads++;
        log.push('reload');
      },
      cancelled: () => reloads >= cancelAfterReloads,
      sleep: async () => {
        log.push('sleep');
      },
    },
  };
}

describe('followTurn', () => {
  it('keeps reloading while the server says the turn runs, and stops after it ends', async () => {
    const h = harness([true, true, true, false]);
    expect(await followTurn(h.deps)).toBe('ended');
    expect(h.log.filter((x) => x === 'reload')).toHaveLength(4);
    // the last reload comes after the server reported the end, so it shows the final answer
    expect(h.log.slice(-2)).toEqual(['running:false', 'reload']);
  });

  it('reloads once more when the turn had already ended at the first check (regression: one reload, then nothing)', async () => {
    const h = harness([false]);
    expect(await followTurn(h.deps)).toBe('ended');
    expect(h.log).toEqual(['running:false', 'reload', 'sleep', 'reload']);
  });

  it('a failed /running check does not end following', async () => {
    const h = harness(['err', 'err', true, false]);
    expect(await followTurn(h.deps)).toBe('ended');
    expect(h.log.filter((x) => x === 'reload')).toHaveLength(4);
  });

  it('gives up after too many unknown answers in a row', async () => {
    const h = harness(['err']);
    expect(await followTurn(h.deps, { maxUnknown: 3 })).toBe('gave_up');
    expect(h.log.filter((x) => x === 'reload')).toHaveLength(3);
  });

  it('stops without further reloads once the view changes (route change / unmount)', async () => {
    const h = harness([true], 2);
    expect(await followTurn(h.deps)).toBe('cancelled');
    expect(h.log.filter((x) => x === 'reload')).toHaveLength(2);
  });

  it('is bounded by maxPolls', async () => {
    const h = harness([true]);
    expect(await followTurn(h.deps, { maxPolls: 5 })).toBe('gave_up');
    expect(h.log.filter((x) => x === 'reload')).toHaveLength(5);
  });
});
