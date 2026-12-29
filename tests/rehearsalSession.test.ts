// End-to-end: the scripted rehearsal meeting through the REAL session
// (rehearsal source → assembler → trigger engine → advisor → ledger engine), with a
// fake /api/advice + /api/ledger. node:test mock timers make the ~4-minute meeting
// run in well under a second, deterministically.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it, mock } from 'node:test';
import type { SessionConfig } from '../types.ts';
import type { RehearsalScript } from '../lib/live/rehearsal.ts';
import { scriptToMessages } from '../lib/live/rehearsal.ts';
import { createLiveSession } from '../lib/live/session.ts';

const script = JSON.parse(
  readFileSync(new URL('../fixtures/rehearsal-meeting.json', import.meta.url), 'utf8'),
) as RehearsalScript;

interface Call {
  url: string;
  body: Record<string, unknown>;
  at: number;
}

const QUESTION_LINE = /QUESTION JUST ASKED \(by ([^)]+)\): "([^"]*)"/;
const SMALL_TALK = /weekend|hear me/i;

/** Fake model: answers after `delayMs` (mocked clock); small talk → NO_ACTION_NEEDED. */
function fakeServer(delayMs: number) {
  const calls: Call[] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    calls.push({ url, body, at: Date.now() });
    if (url === '/api/ledger') {
      return Response.json({
        ledger: { currentTopic: 'Finance marts', closedTopics: [], decisions: [], actionItems: [], openQuestions: [] },
      });
    }
    const question = QUESTION_LINE.exec(String(body.transcript))?.[2] ?? '';
    const text = SMALL_TALK.test(question)
      ? 'NO_ACTION_NEEDED'
      : `GIST: Reply to ${String(body.trigger)}\nGROUNDING: general\n---\nA useful answer about ${question || 'the discussion so far'}.`;
    await new Promise((r) => setTimeout(r, delayMs));
    if (init?.signal?.aborted) throw new DOMException('aborted', 'AbortError');
    return new Response(text);
  }) as typeof fetch;
  return { calls, fetch: fetchFn };
}

describe('rehearsal → real live session', () => {
  it('plays the scripted meeting: right triggers, gist latency, silent small talk, ledger, clean stop', async () => {
    mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: 1_700_000_000_000 });
    try {
      const server = fakeServer(1_500);
      const config: SessionConfig = {
        sessionId: 'rehearsal-e2e',
        projectName: script.config.projectName,
        projectGoal: script.config.projectGoal,
        projectMemory: script.config.projectMemory,
        keyterms: script.config.keyterms ?? [],
        selectedModel: 'google/gemini-3.5-flash-lite',
      };
      const session = createLiveSession({
        config,
        source: 'rehearsal',
        rehearsal: { script, speed: 1 },
        fetch: server.fetch,
        log: null,
      });
      await session.start();
      assert.equal(session.stores.status.get().phase, 'live');

      const { durationMs } = scriptToMessages(script);
      const settle = async () => {
        for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
      };
      for (let t = 0; t <= durationMs + 5_000; t += 50) {
        mock.timers.tick(50);
        await settle();
      }
      await session.stop();

      const advice = server.calls.filter((c) => c.url === '/api/advice');
      const questions = advice
        .filter((c) => c.body.trigger === 'question_detected')
        .map((c) => {
          const m = QUESTION_LINE.exec(String(c.body.transcript));
          assert.ok(m, 'question requests carry the QUESTION JUST ASKED line');
          return { by: m[1], text: m[2], askedBy: c.body.askedBy };
        });

      // The scripted questions aimed at you/the room fire; peer-addressed ("Priya, ...") and your own lines do not.
      for (const needle of ['how would you handle customer data privacy', 'search by customer', 'cap the license spend', 'reporting dashboards']) {
        assert.ok(questions.some((q) => q.text.includes(needle)), `fired: ${needle}`);
      }
      assert.ok(!questions.some((q) => q.text.includes('list of sensitive fields')), 'peer-addressed question to Priya is suppressed');
      assert.ok(questions.every((q) => q.by !== 'You' && q.askedBy === q.by));
      assert.ok(!questions.some((q) => q.text.startsWith('Let me explain')), 'statement shaped like a question');

      // Small talk reached the model (the model decides) but produced no card.
      const { cards, draft } = session.stores.advice.get();
      assert.equal(draft, null);
      assert.ok(cards.length >= 4, `cards: ${cards.length}`);
      assert.ok(!cards.some((c) => SMALL_TALK.test(c.replyingTo?.quote ?? '')), 'no card for small talk');

      // Gist latency: the fake model takes 1.5 s; cards that didn't wait in the queue
      // show ~1.5 s from the end of the question.
      const direct = cards.filter((c) => c.reason === 'question_detected' && (c.latencyMs ?? 0) < 3_000);
      assert.ok(direct.length >= 4, `direct question cards: ${direct.length}`);
      for (const c of direct) assert.ok(c.latencyMs! >= 1_500 && c.latencyMs! <= 1_600, `latency ${c.latencyMs}`);

      // Timer cards only after ≥ 120 s since the previous request of any kind.
      advice.forEach((c, i) => {
        if (c.body.trigger === 'timer' && i > 0) assert.ok(c.at - advice[i - 1].at >= 120_000);
      });

      // Anti-repetition: later requests carry the earlier gists.
      const last = advice.at(-1)!;
      assert.ok((last.body.recentCards as unknown[]).length >= 3);

      // Ledger: at least one mid-meeting update plus the final pass on stop.
      const ledgerCalls = server.calls.filter((c) => c.url === '/api/ledger');
      assert.ok(ledgerCalls.length >= 2, `ledger calls: ${ledgerCalls.length}`);
      assert.equal(session.stores.ledger.get().ledger.currentTopic, 'Finance marts');
      assert.match(String(ledgerCalls.at(-1)!.body.transcriptDelta), /Thanks, bye\./, 'final pass covers the last line');

      // Transcript and status.
      const transcript = session.exportTranscript();
      assert.match(transcript, /can you hear me okay\?/);
      assert.match(transcript, /Thanks, bye\./);
      assert.equal(session.stores.status.get().phase, 'stopped');
    } finally {
      mock.timers.reset();
    }
  });
});
