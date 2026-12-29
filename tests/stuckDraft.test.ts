import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createAdvisor, EMPTY_ADVICE } from '../lib/live/advisor.ts';
import type { AdviceState } from '../lib/live/advisor.ts';
import { EMPTY_LEDGER } from '../lib/ledger.ts';
import { splitQueue } from '../lib/queueOrder.ts';
import { createStore } from '../lib/store.ts';
import type { MeetingBrief } from '../types.ts';

const CARD = 'GIST: Ship the pilot first\nSCRIPT: I would start with the pilot so we can measure real latency before committing budget to the broader rollout.\n';

function ctx() {
  return {
    config: { projectGoal: 'g', projectMemory: '', briefing: '', selectedModel: 'm' },
    segments: [],
    names: {},
    interim: [],
    ledger: EMPTY_LEDGER,
    startedAt: 0,
  };
}

/** Fetch that hangs (never streams) until aborted. */
function hangingFetch(calls: { n: number }): typeof fetch {
  return ((_: unknown, init?: RequestInit) => {
    calls.n++;
    return new Promise((_res, rej) => {
      init?.signal?.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError')));
    });
  }) as unknown as typeof fetch;
}

describe('stuck draft watchdog', () => {
  it('cancels a hung draft, retries once, then surfaces a clear error', async () => {
    const store = createStore<AdviceState>(EMPTY_ADVICE);
    const calls = { n: 0 };
    const advisor = createAdvisor({ store, getContext: ctx, fetch: hangingFetch(calls), stallMs: 30, maxDraftMs: 200 });
    advisor.request({ reason: 'manual', at: Date.now() });
    await advisor.idle();
    assert.equal(calls.n, 2, 'one automatic retry');
    assert.equal(store.get().draft, null);
    assert.match(store.get().error ?? '', /too long/i);
    assert.equal(advisor.busy(), false, 'Answer now is usable again');
  });

  it('redraft() replaces a stuck draft with a fresh one that can complete', async () => {
    const store = createStore<AdviceState>(EMPTY_ADVICE);
    let n = 0;
    const f = ((_: unknown, init?: RequestInit) => {
      n++;
      if (n === 1) {
        return new Promise((_res, rej) => init?.signal?.addEventListener('abort', () => rej(new DOMException('a', 'AbortError'))));
      }
      return Promise.resolve(new Response(CARD));
    }) as unknown as typeof fetch;
    const advisor = createAdvisor({ store, getContext: ctx, fetch: f, stallMs: 5_000 });
    advisor.request({ reason: 'manual', at: Date.now() });
    assert.equal(advisor.busy(), true);
    advisor.redraft();
    await advisor.idle();
    assert.equal(store.get().cards.length, 1);
    assert.equal(store.get().error, null);
  });
});

describe('Today queue ordering', () => {
  const t = (h: number) => new Date(2026, 10, 19, h, 0).toISOString();
  const mk = (id: string, s: number, e?: number): MeetingBrief =>
    ({ id, dayKey: '2026-11-19', title: id, startTime: t(s), endTime: e ? t(e) : undefined, meetingFocus: 'x', source: 'manual', status: 'ready', updatedAt: t(s) }) as MeetingBrief;

  it('moves finished meetings below and highlights the next one', () => {
    const now = new Date(2026, 10, 19, 12, 15).getTime();
    const { remaining, past, nextId } = splitQueue([mk('am1', 9, 10), mk('pm2', 15, 16), mk('now', 12, 13), mk('am2', 10, 11)], now);
    assert.deepEqual(remaining.map((b) => b.id), ['now', 'pm2']);
    assert.deepEqual(past.map((b) => b.id), ['am2', 'am1']);
    assert.equal(nextId, 'now');
  });
});
