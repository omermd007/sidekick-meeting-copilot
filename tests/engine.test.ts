import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ConsultantCard, MeetingLedger, SessionConfig, TranscriptSegment, Utterance } from '../types.ts';
import type { SessionLogWriter } from '../lib/sessionLog.ts';
import type { LiveSession, LiveSessionOptions } from '../lib/live/session.ts';
import { createLiveSession } from '../lib/live/session.ts';
import type { TranscriptionEvents, TranscriptionSource } from '../lib/live/transcription.ts';

// ─── Fakes ────────────────────────────────────────────────────────────────────

interface Call {
  url: string;
  body: Record<string, unknown>;
  aborted: boolean;
  ctrl: ReadableStreamDefaultController<Uint8Array> | null;
}

/** Fake server: /api/advice + /api/chat stream under test control; /api/ledger answers JSON. */
class FakeServer {
  calls: Call[] = [];
  ledgerReply: (body: Record<string, unknown>) => { status: number; json: unknown } = () => ({
    status: 200,
    json: { ledger: { currentTopic: 'PII', closedTopics: [], decisions: [], actionItems: [], openQuestions: [] } },
  });
  scoreReply: (body: Record<string, unknown>) => { status: number; json: unknown } = () => ({
    status: 200,
    json: { score: 1, card_type: 'none', topic_key: '', angle: '', latency_ms: 120 },
  });
  errorReply: { status: number; json: unknown } | null = null;
  private enc = new TextEncoder();

  fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    const call: Call = { url, body, aborted: false, ctrl: null };
    this.calls.push(call);
    if (init?.signal?.aborted) {
      call.aborted = true;
      throw new DOMException('aborted', 'AbortError');
    }
    if (url === '/api/ledger') {
      const r = this.ledgerReply(body);
      return new Response(JSON.stringify(r.json), { status: r.status, headers: { 'content-type': 'application/json' } });
    }
    if (url === '/api/advice/score') {
      const r = this.scoreReply(body);
      return new Response(JSON.stringify(r.json), { status: r.status, headers: { 'content-type': 'application/json' } });
    }
    if (this.errorReply) {
      const r = this.errorReply;
      this.errorReply = null;
      return new Response(JSON.stringify(r.json), { status: r.status, headers: { 'content-type': 'application/json' } });
    }
    const stream = new ReadableStream<Uint8Array>({
      start: (c) => {
        call.ctrl = c;
      },
    });
    init?.signal?.addEventListener('abort', () => {
      call.aborted = true;
      try {
        call.ctrl?.error(new DOMException('aborted', 'AbortError'));
      } catch {
        /* closed */
      }
    });
    return new Response(stream, { status: 200, headers: { 'X-Sidekick-Model': String(body.model ?? '') } });
  }) as typeof fetch;

  advice() {
    return this.calls.filter((c) => c.url === '/api/advice');
  }
  scores() {
    return this.calls.filter((c) => c.url === '/api/advice/score');
  }
  push(call: Call, text: string) {
    call.ctrl?.enqueue(this.enc.encode(text));
  }
  end(call: Call) {
    call.ctrl?.close();
  }
}

const flush = async (n = 6) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
};

const CARD = 'GIST: Tokenize PII at ingestion\nREPLYING_TO: Speaker 3 | "how would you handle PII?"\nGROUNDING: memory\n---\nThat is the right line to draw. Tokenize with **Sensitive Data Protection** inside Dataflow.';

const config: SessionConfig = {
  sessionId: 'sess-1',
  projectName: 'Contoso',
  projectGoal: 'Migrate finance marts',
  projectMemory: 'Client: Contoso',
  keyterms: [],
  selectedModel: 'google/gemini-3.5-flash-lite',
};

function setup(extra: Partial<LiveSessionOptions> = {}) {
  let t = 1_000_000;
  const server = new FakeServer();
  const logged: { op: string; arg: unknown }[] = [];
  const log: SessionLogWriter = {
    begin: (r) => logged.push({ op: 'begin', arg: r }),
    update: (p) => logged.push({ op: 'update', arg: p }),
    putSegment: (s) => logged.push({ op: 'segment', arg: s }),
    putCard: (c) => logged.push({ op: 'card', arg: c }),
    putLedger: (l) => logged.push({ op: 'ledger', arg: l }),
  };
  let events!: TranscriptionEvents;
  const source = { paused: false, stopped: false, micOnly: false, retries: 0, onStop: null as null | (() => void) };
  const session: LiveSession = createLiveSession({
    config,
    source: 'live',
    fetch: server.fetch,
    now: () => t,
    heartbeatMs: 0,
    log,
    createSource: (ev, _meeting, levels): TranscriptionSource => {
      events = ev;
      return {
        kind: 'live',
        levels,
        get micOnly() {
          return source.micOnly;
        },
        async start() {
          ev.onStatus({ phase: 'live', meetingAudio: 'active' });
        },
        attachMeeting() {},
        setPaused(p) {
          source.paused = p;
          ev.onStatus({ phase: p ? 'paused' : 'live' });
        },
        retry() {
          source.retries++;
          ev.onStatus({ phase: 'starting', reconnectAttempt: 0 });
        },
        async stop() {
          source.onStop?.(); // e.g. Deepgram's drain delivering the last sentence
          source.stopped = true;
        },
      };
    },
    ...extra,
  });

  let segN = 0;
  const say = (speakerKey: string, text: string, opts: { question?: boolean; confidence?: number } = {}) => {
    const channel = speakerKey === 'you' ? 'you' : 'them';
    const seg: TranscriptSegment = {
      id: `s${++segN}`,
      channel,
      speakerKey,
      text,
      startMs: t,
      endMs: t + 1000,
      confidence: opts.confidence ?? 0.95,
    };
    events.onSegment(seg);
    const u: Utterance = { channel, speakerKey, text, startMs: seg.startMs, endMs: seg.endMs, confidence: seg.confidence };
    events.onUtterance(u);
    return seg;
  };
  const advance = (ms: number) => {
    t += ms;
  };
  const beat = () => events.onHeartbeat?.();
  const words = (n: number) => Array.from({ length: n }, (_, i) => `word${i}`).join(' ');
  return { session, server, logged, say, advance, beat, words, source, get events() { return events; }, get now() { return t; } };
}

// ─── Advisor arbitration ──────────────────────────────────────────────────────

describe('live engine: advisor', () => {
  it('a question fires immediately and streams a gist-first card with latency', async () => {
    const h = setup();
    await h.session.start();
    h.advance(30_000);
    h.say('them:2', 'How would you handle PII before it lands in the analytics layer?');
    await flush();
    const [call] = h.server.advice();
    assert.equal(call.body.trigger, 'question_detected');
    assert.equal(call.body.askedBy, 'Speaker 3');
    assert.equal(call.body.elapsedMin, 0.5, 'elapsed minutes since Start ride along for phase awareness');
    assert.match(String(call.body.transcript), /QUESTION JUST ASKED \(by Speaker 3\)/);

    h.advance(900);
    h.server.push(call, 'GIST: Tokenize PII at ingestion\nREPLY');
    await flush();
    const draft = h.session.stores.advice.get().draft;
    assert.equal(draft?.parsed?.gist, 'Tokenize PII at ingestion', 'gist renders before the stream ends');
    assert.equal(draft?.firstVisibleAt, h.now);

    h.server.push(call, CARD.slice('GIST: Tokenize PII at ingestion\nREPLY'.length));
    h.server.end(call);
    await flush();
    const { cards, draft: after } = h.session.stores.advice.get();
    assert.equal(after, null);
    assert.equal(cards.length, 1);
    assert.equal(cards[0].reason, 'question_detected');
    assert.equal(cards[0].grounding, 'memory');
    assert.equal(cards[0].latencyMs, 900);
    assert.match(cards[0].script, /Sensitive Data Protection/);
    assert.ok(h.logged.some((l) => l.op === 'card'));
  });

  it('a question aborts an in-flight timer draft', async () => {
    const h = setup();
    await h.session.start();
    h.say('them:0', h.words(45));
    h.advance(121_000);
    h.beat();
    await flush();
    const [timer] = h.server.advice();
    assert.equal(timer.body.trigger, 'timer');
    h.server.push(timer, 'GIST: Something about costs\n');
    await flush();
    h.say('them:1', 'Is there a way to cap slot spend?');
    await flush();
    assert.equal(timer.aborted, true, 'timer request aborted upstream');
    const q = h.server.advice()[1];
    assert.equal(q.body.trigger, 'question_detected');
    h.server.push(q, CARD);
    h.server.end(q);
    await flush();
    const { cards } = h.session.stores.advice.get();
    assert.equal(cards.length, 1);
    assert.equal(cards[0].reason, 'question_detected');
  });

  it('a question during a manual draft is queued and runs next (if fresh)', async () => {
    const h = setup();
    await h.session.start();
    h.session.answerNow();
    await flush();
    h.say('them:0', 'What about the Tableau dashboards?');
    await flush();
    assert.equal(h.server.advice().length, 1);
    assert.equal(h.session.stores.advice.get().queued?.question, 'What about the Tableau dashboards?');
    h.advance(3_000);
    const [manual] = h.server.advice();
    h.server.push(manual, CARD);
    h.server.end(manual);
    await flush();
    assert.equal(h.server.advice().length, 2);
    assert.equal(h.server.advice()[1].body.trigger, 'question_detected');
    assert.equal(h.session.stores.advice.get().queued, null);
  });

  it('drops a queued question older than 15 s', async () => {
    const h = setup();
    await h.session.start();
    h.session.answerNow();
    await flush();
    h.say('them:0', 'What about the Tableau dashboards?');
    h.advance(16_000);
    const [manual] = h.server.advice();
    h.server.push(manual, CARD);
    h.server.end(manual);
    await flush();
    assert.equal(h.server.advice().length, 1);
  });

  it('"Answer now" while a question drafts is skipped (UI shows Drafting…)', async () => {
    const h = setup();
    await h.session.start();
    h.say('them:0', 'How do we handle PII?');
    await flush();
    h.session.answerNow();
    await flush();
    assert.equal(h.server.advice().length, 1);
  });

  it('NO_ACTION_NEEDED never renders and aborts the request', async () => {
    const h = setup();
    await h.session.start();
    h.say('them:0', 'How was your weekend, did you do anything fun?');
    await flush();
    const [call] = h.server.advice();
    h.server.push(call, 'NO_ACT');
    await flush();
    assert.equal(h.session.stores.advice.get().draft?.text, '', 'held back while it could still be the sentinel');
    h.server.push(call, 'ION_NEEDED');
    await flush();
    assert.equal(call.aborted, true);
    const s = h.session.stores.advice.get();
    assert.equal(s.cards.length, 0);
    assert.equal(s.draft, null);
    assert.equal(s.lastOutcome, 'silent');
  });

  it('upstream errors surface in the UI state; Retry re-runs as manual', async () => {
    const h = setup();
    await h.session.start();
    h.server.errorReply = { status: 502, json: { error: 'The model provider is unavailable right now.' } };
    h.session.answerNow();
    await flush();
    const s = h.session.stores.advice.get();
    assert.equal(s.error, 'The model provider is unavailable right now.');
    assert.equal(s.draft, null);
    h.session.retryAdvice();
    await flush();
    assert.equal(h.server.advice().length, 2);
    assert.equal(h.server.advice()[1].body.trigger, 'manual');
    assert.equal(h.session.stores.advice.get().error, null);
  });

  it('anti-repetition sends live state: last 6 gists, scripts for the last 2', async () => {
    const h = setup();
    await h.session.start();
    for (let i = 0; i < 3; i++) {
      h.session.answerNow();
      await flush();
      const call = h.server.advice()[i];
      h.server.push(call, `GIST: Point number ${i}\n---\nScript ${i} body text.`);
      h.server.end(call);
      await flush();
    }
    h.session.answerNow();
    await flush();
    const recent = h.server.advice()[3].body.recentCards as { gist: string; script?: string }[];
    assert.deepEqual(
      recent.map((c) => c.gist),
      ['Point number 0', 'Point number 1', 'Point number 2'],
    );
    assert.equal(recent[0].script, undefined);
    assert.equal(recent[1].script, 'Script 1 body text.');
    assert.equal(recent[2].script, 'Script 2 body text.');
  });

  it('keeps a useful partial card when the stream drops mid-way', async () => {
    const h = setup();
    await h.session.start();
    h.session.answerNow();
    await flush();
    const [call] = h.server.advice();
    h.server.push(call, 'GIST: Use a dedicated reservation\n---\nGive finance its own reservation with a baseline and an autoscaling max so');
    await flush();
    call.ctrl?.error(new TypeError('network error'));
    await flush();
    const { cards, error } = h.session.stores.advice.get();
    assert.equal(error, null);
    assert.equal(cards.length, 1);
    assert.match(cards[0].script, /…$/);
  });
});

// ─── Triggers ─────────────────────────────────────────────────────────────────

describe('live engine: triggers', () => {
  it('your own questions never fire; the room mic does in mic-only mode', async () => {
    const h = setup();
    await h.session.start();
    h.say('you', 'How would you like to proceed?');
    await flush();
    assert.equal(h.server.advice().length, 0);
    h.source.micOnly = true;
    h.say('room:1', 'How would you handle PII masking?');
    await flush();
    assert.equal(h.server.advice().length, 1);
  });

  it('the same question heard twice within 8 s fires once', async () => {
    const h = setup();
    await h.session.start();
    h.say('them:0', 'How do we keep PII out of BigQuery?');
    await flush();
    const [call] = h.server.advice();
    h.server.push(call, CARD);
    h.server.end(call);
    await flush();
    h.advance(3_000);
    h.say('them:1', 'How do we keep the PII out of BigQuery?');
    await flush();
    assert.equal(h.server.advice().length, 1);
    h.advance(9_000);
    h.say('them:1', 'How do we keep the PII out of BigQuery?');
    await flush();
    assert.equal(h.server.advice().length, 2);
  });

  it('timer: every 120 s from the last request, only with ≥ 40 new words, never while busy', async () => {
    const h = setup();
    await h.session.start();
    h.say('them:0', h.words(20));
    h.advance(125_000);
    h.beat();
    await flush();
    assert.equal(h.server.advice().length, 0, 'not enough new words');
    h.say('them:0', h.words(25));
    h.advance(1_000); // the session evaluates at most once per second (frames arrive at 20 Hz)
    h.beat();
    await flush();
    assert.equal(h.server.advice().length, 1);
    h.advance(121_000);
    h.say('them:0', h.words(50));
    h.beat();
    await flush();
    assert.equal(h.server.advice().length, 1, 'skipped while the first timer card is drafting');
  });

  it('pause: no triggers, no timer; the source is paused', async () => {
    const h = setup();
    await h.session.start();
    h.session.pause();
    assert.equal(h.source.paused, true);
    assert.equal(h.session.stores.status.get().phase, 'paused');
    h.say('them:0', 'How do we handle PII?');
    h.say('them:0', h.words(60));
    h.advance(200_000);
    h.beat();
    await flush();
    assert.equal(h.server.advice().length, 0);
    h.session.resume();
    assert.equal(h.session.stores.status.get().phase, 'live');
  });
});

// ─── Transcript, names, ledger, persistence ───────────────────────────────────

describe('live engine: transcript, ledger, persistence', () => {
  it('flags echo (your mic re-hearing the meeting) and keeps it out of prompts', async () => {
    const h = setup();
    await h.session.start();
    h.say('you', 'we should tokenize at ingestion with sensitive data protection');
    h.say('them:0', 'we should tokenize at ingestion with sensitive data protection');
    const segs = h.session.stores.transcript.get().segments;
    assert.equal(segs.find((s) => s.channel === 'you')?.echo, true);
    h.session.answerNow();
    await flush();
    const transcript = String(h.server.advice()[0].body.transcript);
    assert.equal(transcript.match(/tokenize at ingestion/g)?.length, 1);
    assert.ok(h.logged.filter((l) => l.op === 'segment').length >= 2);
  });

  it('renames flow into prompts retroactively', async () => {
    const h = setup();
    await h.session.start();
    h.say('them:1', 'We land files in a staging bucket.');
    h.session.renameSpeaker('them:1', 'Priya');
    h.session.answerNow();
    await flush();
    assert.match(String(h.server.advice()[0].body.transcript), /Priya: We land files/);
    assert.deepEqual(h.logged.at(-1), { op: 'update', arg: { names: { 'them:1': 'Priya' } } });
  });

  it('ledger: first pass early (≥ 60 words, ≥ 30 s) so intros land; then ≥ 150 words and ≥ 90 s; previous ledger kept on failure', async () => {
    const h = setup();
    await h.session.start();
    h.say('them:0', h.words(50));
    h.advance(31_000);
    h.beat();
    await flush();
    assert.equal(h.server.calls.filter((c) => c.url === '/api/ledger').length, 0, 'first pass still needs 60 words');
    h.say('them:0', h.words(12));
    h.advance(1_000);
    h.beat();
    await flush();
    const ledgerCalls = h.server.calls.filter((c) => c.url === '/api/ledger');
    assert.equal(ledgerCalls.length, 1, 'first pass at 62 words / 32 s');
    assert.match(String(ledgerCalls[0].body.transcriptDelta), /Speaker 1: word0/);
    assert.equal(ledgerCalls[0].body.projectMemory, 'Client: Contoso', 'stakeholder roster goes along for name matching');
    assert.equal(h.session.stores.ledger.get().ledger.currentTopic, 'PII');

    // Back to the normal cadence afterwards.
    h.say('them:0', h.words(100));
    h.advance(60_000);
    h.beat();
    await flush();
    assert.equal(h.server.calls.filter((c) => c.url === '/api/ledger').length, 1, '100 words / 60 s is too soon for a later pass');

    h.server.ledgerReply = () => ({ status: 502, json: { error: 'bad' } });
    h.say('them:0', h.words(60));
    h.advance(31_000);
    h.beat();
    await flush();
    assert.equal(h.server.calls.filter((c) => c.url === '/api/ledger').length, 2);
    const st = h.session.stores.ledger.get();
    assert.equal(st.ledger.currentTopic, 'PII', 'previous ledger kept');
    assert.ok(st.error);
  });

  it('stop: capture off, final ledger pass over the unsent tail, session marked ended', async () => {
    const h = setup();
    await h.session.start();
    h.say('them:0', 'Priya will send the PII column list by Friday.');
    await h.session.stop();
    assert.equal(h.source.stopped, true);
    assert.equal(h.session.stores.status.get().phase, 'stopped');
    const ledgerCalls = h.server.calls.filter((c) => c.url === '/api/ledger');
    assert.equal(ledgerCalls.length, 1);
    assert.match(String(ledgerCalls[0].body.transcriptDelta), /PII column list/);
    assert.equal(h.logged.at(-1)?.op, 'update');
    assert.equal((h.logged.at(-1)?.arg as { status: string }).status, 'ended');
    assert.equal(h.logged[0].op, 'begin');
    h.events.onStatus({ phase: 'live' });
    assert.equal(h.session.stores.status.get().phase, 'stopped', 'late source events cannot resurrect it');
  });

  it('restores a session without re-summarizing restored lines', async () => {
    const restoredSegs: TranscriptSegment[] = [
      { id: 'r1', channel: 'them', speakerKey: 'them:0', text: 'Earlier discussion. '.repeat(80), startMs: 1, endMs: 2, confidence: 0.9 },
    ];
    const cards: ConsultantCard[] = [
      { id: 'c1', reason: 'manual', gist: 'Earlier card', script: 'x', grounding: 'general', createdAt: 5 },
    ];
    const ledger: MeetingLedger = { currentTopic: 'Restored', closedTopics: [], decisions: [], actionItems: [], openQuestions: [] };
    const h = setup({ restored: { startedAt: 1, segments: restoredSegs, cards, ledger, names: { 'them:0': 'Dana' } } });
    assert.equal(h.session.stores.transcript.get().segments.length, 1);
    assert.equal(h.session.stores.advice.get().cards[0].gist, 'Earlier card');
    assert.equal(h.session.stores.names.get()['them:0'], 'Dana');
    await h.session.start();
    h.advance(100_000);
    h.beat();
    await flush();
    assert.equal(h.server.calls.filter((c) => c.url === '/api/ledger').length, 0);
    assert.equal(h.logged[0].op, 'update', 'restored sessions are updated, not re-created');
  });

  it('chat streams into the assistant bubble with live context', async () => {
    const h = setup();
    await h.session.start();
    h.say('them:0', 'We refresh nightly.');
    const p = h.session.sendChat('What did they say about refresh?');
    await flush();
    const call = h.server.calls.find((c) => c.url === '/api/chat') as Call;
    assert.match(String(call.body.transcript), /We refresh nightly/);
    assert.deepEqual(call.body.messages, [{ role: 'user', content: 'What did they say about refresh?' }]);
    h.server.push(call, 'They refresh ');
    await flush();
    assert.equal(h.session.stores.chat.get().messages[1].content, 'They refresh ');
    assert.equal(h.session.stores.chat.get().streaming, true);
    h.server.push(call, 'nightly.');
    h.server.end(call);
    await p;
    const msgs = h.session.stores.chat.get().messages;
    assert.equal(msgs[1].content, 'They refresh nightly.');
    assert.equal(msgs[1].pending, false);
    assert.equal(h.session.stores.chat.get().streaming, false);
  });

  it('start failure (e.g. mic blocked) shows an error and allows retrying', async () => {
    let fail = true;
    const h = setup({
      createSource: (ev, _m, levels) => ({
        kind: 'live',
        levels,
        micOnly: false,
        async start() {
          if (fail) throw new Error('Microphone access is blocked.');
          ev.onStatus({ phase: 'live' });
        },
        attachMeeting() {},
        setPaused() {},
        retry() {},
        async stop() {},
      }),
    });
    await h.session.start();
    assert.deepEqual(
      { phase: h.session.stores.status.get().phase, error: h.session.stores.status.get().error },
      { phase: 'error', error: 'Microphone access is blocked.' },
    );
    assert.equal(h.session.canRetryConnection(), false, 'Start failed: the UI must call start() again');
    fail = false;
    await h.session.start();
    assert.equal(h.session.stores.status.get().phase, 'live');
  });

  it('End: a question delivered by the drain is kept, but no card starts', async () => {
    const h = setup();
    await h.session.start();
    h.source.onStop = () => h.say('them:0', 'One last thing, how do we handle PII?');
    await h.session.stop();
    assert.equal(h.server.advice().length, 0);
    assert.match(h.session.exportTranscript(), /how do we handle PII\?/);
    const ledgerCalls = h.server.calls.filter((c) => c.url === '/api/ledger');
    assert.match(String(ledgerCalls[0]?.body.transcriptDelta), /how do we handle PII/, 'final ledger pass includes it');
  });

  it('Retry after a connection failure reconnects without restarting capture', async () => {
    const h = setup();
    await h.session.start();
    h.session.retryConnection();
    assert.equal(h.source.retries, 0, 'no-op while live');
    assert.equal(h.session.canRetryConnection(), false);
    h.events.onStatus({ phase: 'error', error: 'Could not connect to Deepgram.' });
    assert.equal(h.session.isRunning(), false);
    assert.equal(h.session.canRetryConnection(), true);
    h.say('them:0', 'How do we handle PII?');
    await flush();
    assert.equal(h.server.advice().length, 0, 'no triggers while in error');
    h.session.retryConnection();
    assert.equal(h.source.retries, 1);
    assert.equal(h.session.canRetryConnection(), false, 'reconnecting');
    assert.deepEqual(
      { phase: h.session.stores.status.get().phase, error: h.session.stores.status.get().error },
      { phase: 'starting', error: null },
    );
    assert.equal(h.source.stopped, false, 'capture kept running');
  });
});

// ─── Room Sense: reading the room ─────────────────────────────────────────────
// Replays a real multi-speaker working session (realistic lines & clock gaps). Under
// the question-only policy, 8 of these 9 moments were silent. Now: a framing card
// within seconds of each cue, and rephrasings of the same cue collapse into one.

describe('live engine: room sense', () => {
  const ROOM_CARD = (gist: string) =>
    `GIST: ${gist}\nREPLYING_TO: Speaker 1 | "just getting caught up"\nGROUNDING: memory\n---\nTaylor, welcome. In one line: we are rebuilding **AI Agency** on a clean Google Cloud foundation.`;

  /** Finish whatever card is in flight so the next cue can start a fresh one. */
  async function settle(h: ReturnType<typeof setup>, gist = 'Level-set') {
    const call = h.server.advice().at(-1);
    if (!call || call.ctrl === null) return;
    h.server.push(call, ROOM_CARD(gist));
    h.server.end(call);
    await flush();
  }

  it('Oct 26 replay: every room cue gets a card within seconds; rephrasings dedupe; the question fix catches Jeff', async () => {
    const h = setup();
    await h.session.start();
    const fired: { reason: unknown; kind: unknown; askedBy: unknown }[] = [];
    const note = () => {
      const c = h.server.advice().at(-1);
      if (c) fired.push({ reason: c.body.trigger, kind: c.body.signalKind, askedBy: c.body.askedBy });
    };

    // 12:35:29 Taylor introduces himself as new.
    h.say('them:0', "Yeah. I... I'm Tiburon. I've been kind of I just kind of back... Was brought in. I'm just, like, DevOps manager here for the corp and just getting some exposure to you know, the AI initiative here. Just getting caught up So I'm kind of interested to learn and understand where we're at and what we're doing.");
    await flush();
    note();
    assert.equal(h.server.advice().length, 1, 'newcomer cue fires immediately');
    const first = h.server.advice()[0];
    assert.equal(first.body.trigger, 'room_signal');
    assert.equal(first.body.signalKind, 'newcomer');
    assert.equal(first.body.askedBy, 'Speaker 1');
    assert.match(String(first.body.transcript), /ROOM SIGNAL: someone new just introduced themselves \(Speaker 1\): "/);
    assert.equal(h.session.stores.advice.get().draft?.signalKind, 'newcomer');
    await settle(h, 'Welcome Taylor: 30-second level-set');

    // 12:36:30 Omer dives into jargon — no trigger from the You channel, and that is fine here.
    h.advance(61_000);
    h.say('you', "Sure. So main focus is on validating the new common shared VPC subnets today. So we're gonna confirm the keyless Workforce Identity Federation.");
    await flush();
    assert.equal(h.server.advice().length, 1);

    // 12:37:04 Jeff: question + two short tags → now a question.
    h.advance(34_000);
    h.say('them:2', "That agenda you just read off, is that from the meeting invite or just what you had on your notes? I was just curious. I'm sorry.");
    await flush();
    note();
    assert.equal(h.server.advice().length, 2);
    assert.equal(h.server.advice()[1].body.trigger, 'question_detected');
    await settle(h, 'From my tracker; sharing the plan now');

    // 12:37:32 Taylor: explicit context request.
    h.advance(28_000);
    h.say('them:0', "agenda or whatever, I don't think I got anything. From Jason. So just... If you have anything you could send or share, that'd be great. Give some context.");
    await flush();
    note();
    assert.equal(h.server.advice().length, 3);
    assert.equal(h.server.advice()[2].body.signalKind, 'context_request');
    await settle(h, 'Context: goal, approach, where we are');

    // 12:38:28 Taylor again ("what's expected on our side… Right?") — same cue 56 s later → deduped,
    // and the trailing "Right?" must not sneak through as a question either.
    h.advance(56_000);
    h.say('them:0', "So that's gonna be kind of my focus is to help my team understand what that looks like. And I and I think I'm learning more as I go. So just trying to understand. More and more about what's kind of expected here on our side too. Right?");
    await flush();
    assert.equal(h.server.advice().length, 3, 'rephrased context ask within 90 s does not fire again');

    // 12:45:12 Alex: first call → newcomer is per person, so a different speaker fires.
    h.advance(404_000);
    h.say('them:3', 'This is the first call that I have joined. Just trying to gather the more information as possible.');
    await flush();
    note();
    assert.equal(h.server.advice().length, 4);
    assert.deepEqual(
      { kind: h.server.advice()[3].body.signalKind, who: h.server.advice()[3].body.askedBy },
      { kind: 'newcomer', who: 'Speaker 4' },
    );
    await settle(h, 'Alex: Cloud SQL brief');

    // 12:45:36 Omer: "let me give you a thirty second brief" → Sidekick writes the brief.
    h.advance(24_000);
    h.say('you', 'Let me give you a thirty second brief. To get you grounded on our cloud SQL setup.');
    await flush();
    note();
    assert.equal(h.server.advice().length, 5);
    assert.equal(h.server.advice()[4].body.signalKind, 'self_framing');
    assert.equal(h.server.advice()[4].body.askedBy, 'You');
    await settle(h, 'Your brief: private-IP Cloud SQL, Secret Manager, pg_dump');

    // 12:55:05 Taylor "pardon my ignorance" + 12:55:11 Jayson "they're like, what?" → one 'lost' card, not two.
    h.advance(569_000);
    h.say('them:0', "Know, like I said, I'm coming in this kinda new, pardon my pardon my ignorance");
    await flush();
    note();
    assert.equal(h.server.advice().length, 6);
    assert.equal(h.server.advice()[5].body.signalKind, 'lost');
    await settle(h, 'Back up: what the 1AG dev project is');
    h.advance(6_000);
    h.say('them:4', 'Most of the people here are just, new to this. So they\'re like, what? Well... Yeah.');
    await flush();
    assert.equal(h.server.advice().length, 6, '"lost" is per kind: the second voice 6 s later is the same moment');

    // 12:59:13 Taylor: who's who.
    h.advance(242_000);
    h.say('them:0', "And, Omar, if you could, like, maybe just kinda give a good high level overview of everybody on this call, like, from your side. And kinda, like, like, what their you know, role or responsibility is. So that way, if you know, we have a particular question, you know, we know who to go to.");
    await flush();
    note();
    assert.equal(h.server.advice().length, 7);
    assert.equal(h.server.advice()[6].body.signalKind, 'roster_request');
    await settle(h, 'Roster: who owns what');

    // The finished cards carry the cue, the person and the quote.
    const cards = h.session.stores.advice.get().cards;
    assert.deepEqual(
      cards.map((c) => [c.reason, c.signalKind ?? '-']),
      [
        ['room_signal', 'newcomer'],
        ['question_detected', '-'],
        ['room_signal', 'context_request'],
        ['room_signal', 'newcomer'],
        ['room_signal', 'self_framing'],
        ['room_signal', 'lost'],
        ['room_signal', 'roster_request'],
      ],
    );
    assert.equal(cards[2].replyingTo?.speaker, 'Speaker 1');
    assert.ok(cards.every((c) => (c.latencyMs ?? 0) < 1_000), 'cues fire on the utterance, not on a timer');
    assert.deepEqual(
      fired.map((f) => f.kind ?? f.reason),
      ['newcomer', 'question_detected', 'context_request', 'newcomer', 'self_framing', 'lost', 'roster_request'],
    );
  });

  it('a room cue aborts a timer draft, but a question waits behind a framing card instead of cutting it off', async () => {
    const h = setup();
    await h.session.start();
    h.say('them:0', h.words(45));
    h.advance(121_000);
    h.beat();
    await flush();
    const [timer] = h.server.advice();
    assert.equal(timer.body.trigger, 'timer');
    h.say('them:1', 'This is my first call on this one, just getting up to speed.');
    await flush();
    assert.equal(timer.aborted, true, 'the check-in yields to the newcomer');
    const room = h.server.advice()[1];
    assert.equal(room.body.trigger, 'room_signal');

    h.server.push(room, 'GIST: Welcome\n');
    await flush();
    h.say('them:2', 'Is the dev project already created?');
    await flush();
    assert.equal(room.aborted, false, 'framing card keeps streaming');
    assert.equal(h.session.stores.advice.get().queued?.reason, 'question_detected');
    h.server.push(room, 'REPLYING_TO: none\nGROUNDING: general\n---\nWelcome aboard — here is the one-liner on what we are building.');
    h.server.end(room);
    await flush();
    assert.equal(h.server.advice().length, 3, 'the question runs next');
    assert.equal(h.server.advice()[2].body.trigger, 'question_detected');
  });

  it('the retry of a room card keeps its cue', async () => {
    const h = setup();
    await h.session.start();
    h.server.errorReply = { status: 502, json: { error: 'upstream down' } };
    h.say('them:0', 'Pardon my ignorance, what is the 1AG project again?');
    await flush();
    assert.ok(h.session.stores.advice.get().error);
    h.session.retryAdvice();
    await flush();
    const retry = h.server.advice()[1];
    assert.equal(retry.body.trigger, 'room_signal');
    assert.equal(retry.body.signalKind, 'lost');
  });
});

// ─── Room Sense: the audience model and the coach ────────────────────────────

describe('live engine: room state and deliberate coach', () => {
  const ROOM_LEDGER = {
    summary: 'Kickoff with new DevOps manager.',
    currentTopic: 'Shared VPC subnets',
    closedTopics: [],
    decisions: [],
    actionItems: [],
    openQuestions: [],
    room: {
      participants: [
        { label: 'You', name: 'Omer', role: 'Resident Architect', org: 'Google PSO', status: 'core', needs: '' },
        { label: 'Speaker 1', name: 'Taylor', role: 'DevOps manager', org: 'Globex', status: 'new', needs: 'documentation, context' },
        { label: 'Speaker 4', name: 'Alex', role: 'DBA', org: '', status: 'new', needs: '' },
      ],
      newcomersUnframed: true,
      pendingAsks: [{ text: 'Give some context', by: 'Speaker 1' }],
      dynamics: 'Mostly new audience; You in status-update mode.',
    },
  };

  async function firstLedgerPass(h: ReturnType<typeof setup>) {
    h.say('them:0', h.words(70));
    h.advance(31_000);
    h.beat();
    await flush();
  }

  it('the room block reaches cards and chat; ledger passes never fire unsolicited coach cards', async () => {
    const h = setup();
    h.server.ledgerReply = () => ({ status: 200, json: { ledger: ROOM_LEDGER } });
    await h.session.start();
    await firstLedgerPass(h);

    const ledger = h.session.stores.ledger.get().ledger;
    assert.equal(ledger.room?.participants.length, 3);
    assert.equal(ledger.room?.newcomersUnframed, true);
    assert.equal(h.server.advice().length, 0, 'coach never interrupts passively from a ledger pass');

    // Manual card carries the room block.
    h.session.answerNow();
    await flush();
    const cardCall = h.server.advice()[0];
    assert.match(String(cardCall.body.room), /Speaker 1 = Taylor \(DevOps manager, Globex\) \[NEW TODAY\]; needs: documentation, context/);
    assert.match(String(cardCall.body.room), /NEWCOMERS PRESENT AND NOT YET FRAMED/);
    assert.match(String(cardCall.body.room), /Unanswered asks to You:\n- "Give some context" \(Speaker 1\)/);
    assert.ok(!String(cardCall.body.ledger).includes('Taylor'), 'renderLedger stays content-only; the room has its own block');
    h.server.push(cardCall, 'GIST: Level-set for Taylor\nREPLYING_TO: none\nGROUNDING: memory\n---\nQuick reset for Taylor.');
    h.server.end(cardCall);
    await flush();

    // Chat carries it too.
    void h.session.sendChat('what should I say to Taylor?');
    await flush();
    const chatCall = h.server.calls.find((c) => c.url === '/api/chat');
    assert.match(String(chatCall?.body.room), /Speaker 1 = Taylor/);
  });

  it('deliberate runCoach() streams /api/coach with claim focus, and draftFromCoach turns it into a teleprompter card', async () => {
    const h = setup();
    h.server.ledgerReply = () => ({ status: 200, json: { ledger: ROOM_LEDGER } });
    await h.session.start();
    await firstLedgerPass(h);
    h.say('you', 'There is a 50 data stores limit per Gemini Enterprise app.');

    const runPromise = h.session.runCoach('Verify my 50 data stores claim');
    await flush();
    assert.equal(h.session.stores.coach.get().streaming, true);
    const coachCall = h.server.calls.find((c) => c.url === '/api/coach');
    assert.ok(coachCall, '/api/coach called on demand');
    assert.equal(coachCall.body.focus, 'Verify my 50 data stores claim');
    assert.match(String(coachCall.body.transcript), /50 data stores limit per Gemini Enterprise app/);
    assert.match(String(coachCall.body.room), /Speaker 1 = Taylor/);

    h.server.push(coachCall, '### Claim & Quota Check\n- **Clarify / Nuance:** 50 applies to custom Agent Search blended apps; Gemini Enterprise defaults to 100 (up to 500 via quota).');
    await flush();
    assert.match(h.session.stores.coach.get().analyses[0]?.content ?? '', /Clarify \/ Nuance/);
    assert.equal(h.session.stores.coach.get().analyses[0]?.pending, true);

    h.server.end(coachCall);
    await runPromise;
    await flush();
    const finished = h.session.stores.coach.get();
    assert.equal(finished.streaming, false);
    assert.equal(finished.analyses[0]?.pending, false);

    // Clicking "Draft card" turns the Coach readout into a live teleprompter Hero Card.
    h.session.draftFromCoach();
    await flush();
    const adviceCall = h.server.advice()[0];
    assert.ok(adviceCall);
    assert.equal(adviceCall.body.trigger, 'room_signal');
    assert.equal(adviceCall.body.signalKind, 'coach_nudge');
    assert.match(String(adviceCall.body.transcript), /ROOM SIGNAL: coach note the user wants to act on \(You\): "### Claim & Quota Check/);
    h.server.push(adviceCall, 'GIST: Clarify GE data store limit (100 default, 500 max)\nREPLYING_TO: none\nGROUNDING: general\n---\nQuick clarification on that cap: 50 is for custom Agent Search blended apps, while **Gemini Enterprise** defaults to 100 and scales to 500 via quota.');
    h.server.end(adviceCall);
    await flush();
    assert.equal(h.session.stores.advice.get().cards[0]?.signalKind, 'coach_nudge');

    h.session.clearCoach();
    assert.equal(h.session.stores.coach.get().analyses.length, 0);
  });

  it('runCoach() supports stopCoach() mid-stream and surfaces upstream errors cleanly', async () => {
    const h = setup();
    await h.session.start();
    const p1 = h.session.runCoach();
    await flush();
    const call1 = h.server.calls.find((c) => c.url === '/api/coach')!;
    h.server.push(call1, '### Claim & Quota Check\nPartial');
    await flush();
    h.session.stopCoach();
    await p1;
    await flush();
    assert.equal(h.session.stores.coach.get().streaming, false);
    assert.match(h.session.stores.coach.get().analyses[0]?.content ?? '', /Partial …/);

    h.server.errorReply = { status: 502, json: { error: 'Gemini Carbon rate limited.' } };
    await h.session.runCoach();
    await flush();
    const latest = h.session.stores.coach.get().analyses[0];
    assert.equal(latest?.error, true);
    assert.equal(latest?.content, 'Gemini Carbon rate limited.');
  });

  it('a restored session keeps its room; cards sent before any ledger pass carry an empty room block', async () => {
    const restoredLedger = ROOM_LEDGER as unknown as MeetingLedger;
    const h = setup({ restored: { startedAt: 1, segments: [], cards: [], ledger: restoredLedger, names: {} } });
    await h.session.start();
    h.say('them:1', 'Is the dev project created yet?');
    await flush();
    assert.match(String(h.server.advice()[0].body.room), /Speaker 4 = Alex \(DBA\) \[NEW TODAY\]/);

    const fresh = setup();
    await fresh.session.start();
    fresh.say('them:1', 'Is the dev project created yet?');
    await flush();
    assert.equal(fresh.server.advice()[0].body.room, '');
  });
});

// ─── Room Sense: Omer's controls over the room & coach ────────────────────────

describe('live engine: room override and draftFromCoach', () => {
  const NEWCOMER_LEDGER = {
    summary: '',
    currentTopic: 'Ingress options',
    closedTopics: [],
    decisions: [],
    actionItems: [],
    openQuestions: [],
    room: {
      participants: [
        { label: 'You', name: 'Omer', role: '', org: '', status: 'core', needs: '' },
        { label: 'Speaker 5', name: '', role: 'SRE', org: 'Globex', status: 'new', needs: '' }, // "tool is new for our team" misread as a newcomer
        { label: 'Speaker 1', name: 'Rajesh', role: '', org: 'Globex', status: 'core', needs: '' },
      ],
      newcomersUnframed: true,
      pendingAsks: [],
      dynamics: 'Recurring team sync.',
    },
  };

  async function firstLedgerPass(h: ReturnType<typeof setup>) {
    h.say('them:0', h.words(70));
    h.advance(31_000);
    h.beat();
    await flush();
  }
  async function laterLedgerPass(h: ReturnType<typeof setup>) {
    h.say('them:0', h.words(160));
    h.advance(91_000);
    h.beat();
    await flush();
  }

  it('"Everyone\'s up to speed" clamps the room now and tells every later ledger pass', async () => {
    const h = setup();
    h.server.ledgerReply = () => ({ status: 200, json: { ledger: NEWCOMER_LEDGER } });
    await h.session.start();
    await firstLedgerPass(h);
    assert.equal(h.server.advice().length, 0, 'no unsolicited coach card fired');

    h.session.confirmRoomFramed();
    const st = h.session.stores.ledger.get();
    assert.equal(st.ledger.room?.newcomersUnframed, false, 'clamped immediately');
    assert.equal(st.ledger.room?.participants.find((p) => p.label === 'Speaker 5')?.status, 'core', 'misread newcomer is core now');
    assert.deepEqual(st.roomOverride?.labels, ['You', 'Speaker 5', 'Speaker 1']);

    // The model insists again on the next pass: the override wins, both in the prompt and on the result.
    h.advance(250_000);
    await laterLedgerPass(h);
    const ledgerCalls = h.server.calls.filter((c) => c.url === '/api/ledger');
    assert.equal(ledgerCalls.length, 2);
    assert.match(String(ledgerCalls[1].body.roomOverride), /USER OVERRIDE: the user confirmed that You, Speaker 5, Speaker 1 all have full context/);
    const after = h.session.stores.ledger.get().ledger;
    assert.equal(after.room?.newcomersUnframed, false);
    assert.equal(after.room?.participants.find((p) => p.label === 'Speaker 5')?.status, 'core');

    // A genuinely new label after the override can still be new.
    h.server.ledgerReply = () => ({
      status: 200,
      json: { ledger: { ...NEWCOMER_LEDGER, room: { ...NEWCOMER_LEDGER.room, participants: [...NEWCOMER_LEDGER.room.participants, { label: 'Speaker 7', name: 'Dana', role: '', org: '', status: 'new', needs: '' }] } } },
    });
    h.advance(250_000);
    await laterLedgerPass(h);
    const withDana = h.session.stores.ledger.get().ledger.room;
    assert.equal(withDana?.participants.find((p) => p.label === 'Speaker 7')?.status, 'new');
    assert.equal(withDana?.newcomersUnframed, true, 'a real newcomer after the override still counts');
  });

  it('draftFromCoach(text) drafts immediately on explicit click; with nothing available it is a no-op', async () => {
    const h = setup();
    await h.session.start();
    h.session.draftFromCoach();
    await flush();
    assert.equal(h.server.advice().length, 0, 'empty coach store -> no-op');

    h.session.draftFromCoach('Clarify that Gemini Enterprise supports 100 data stores by default, up to 500 via quota.');
    await flush();
    const call = h.server.advice()[0];
    assert.ok(call);
    assert.equal(call.body.signalKind, 'coach_nudge');
    assert.match(String(call.body.transcript), /Clarify that Gemini Enterprise supports 100 data stores/);
  });
});

// ─── Two-stage proactive "shine" engine ──────────────────────────────────────

describe('live engine: two-stage proactive shine cards', () => {
  it('fires a value_pitch card on score >= 4, suppresses score < 4, respects cooldowns and Noise feedback', async () => {
    const h = setup();
    await h.session.start();

    // 1. Score 3 -> suppressed cleanly, zero Stage-2 call.
    h.server.scoreReply = () => ({
      status: 200,
      json: { score: 3, card_type: 'value_pitch', topic_key: 'minor-point', angle: 'Minor suggestion', latency_ms: 180 },
    });
    h.advance(15_000);
    h.say('them:0', 'We are still coordinating with the ops team on when the quarterly deployment window opens next month.');
    await flush();
    assert.equal(h.server.scores().length, 1);
    assert.equal(h.server.advice().length, 0);
    assert.equal(h.session.stores.advice.get().suppressed.length, 1);
    assert.equal(h.session.stores.advice.get().suppressed[0]!.reason, 'below_threshold');
    assert.equal(h.session.stores.advice.get().proactive.probedCount, 1);
    assert.equal(h.session.stores.advice.get().proactive.lastScore, 3);
    assert.equal(h.session.stores.advice.get().proactive.lastReason, 'below_threshold');
    assert.equal(h.session.stores.advice.get().proactive.scanning, false);

    // 2. Score 4 value_pitch -> fires Stage-2 proactive card (never verified/Google Search).
    h.server.scoreReply = () => ({
      status: 200,
      json: {
        score: 4,
        card_type: 'value_pitch',
        topic_key: 'adk-agent-tracing',
        angle: 'Recommend Google ADK on Agent Engine for built-in OpenTelemetry tool tracing',
        latency_ms: 220,
      },
    });
    h.advance(15_000);
    h.say('them:0', 'Right now every product team is wiring prompt orchestration from scratch and we have zero visibility into tool call failures.');
    await flush();
    assert.equal(h.server.advice().length, 1);
    const call = h.server.advice()[0]!;
    assert.equal(call.body.trigger, 'proactive');
    assert.equal(call.body.cardType, 'value_pitch');
    assert.equal(call.body.score, 4);
    assert.equal(call.body.verified, false, 'proactive cards skip live Google Search to keep TTFT < 1.5 s');

    h.advance(650);
    h.server.push(
      call,
      'TYPE: value_pitch\nGIST: Standardize agent tracing with Google ADK\nREPLYING_TO: Speaker 1 | "zero visibility into tool call failures"\nGROUNDING: memory\nMODE: verified_answer\n---\nThat is where **Google ADK** on **Vertex AI Agent Engine** saves months, giving every team built-in **OpenTelemetry** tracing and managed sessions out of the box.\n[[SIDEKICK_META: ttft=580 cached=5120]]',
    );
    h.server.end(call);
    await flush();

    const cards = h.session.stores.advice.get().cards;
    assert.equal(cards.length, 1);
    assert.equal(cards[0]!.cardType, 'value_pitch');
    assert.equal(cards[0]!.score, 4);
    assert.equal(cards[0]!.topicKey, 'adk-agent-tracing');
    assert.equal(cards[0]!.stage1LatencyMs, 220);
    assert.equal(cards[0]!.stage2TtftMs, 580);
    assert.equal(cards[0]!.cachedInputTokens, 5120);
    assert.equal(cards[0]!.latencyMs, 650);

    // 3. Same topic 30 s later -> suppressed by 90 s per-topic cooldown!
    h.advance(30_000);
    h.say('them:0', 'Again, having different teams build custom agent tracing pipelines is slowing down our engineering velocity across divisions.');
    await flush();
    assert.equal(h.server.advice().length, 1, 'per-topic cooldown blocked duplicate');
    assert.equal(h.session.stores.advice.get().suppressed.at(-1)?.reason, 'topic_cooldown');

    // 4. Mark card as Noise -> suppresses revisit even 120 s later (300 s Noise penalty)!
    h.session.setFeedback(cards[0]!.id, 'down');
    h.advance(120_000);
    h.say('them:0', 'Let us revisit the tracing visibility problem across all the custom agent orchestration layers we discussed.');
    await flush();
    assert.equal(h.server.advice().length, 1, 'Noise feedback extended cooldown to 300 s');
    assert.equal(h.session.stores.advice.get().suppressed.at(-1)?.reason, 'topic_cooldown');
  });

  it('Stage-2 NO_ACTION_NEEDED on a proactive hit aborts cleanly and logs stage2_no_action', async () => {
    const h = setup();
    await h.session.start();
    h.server.scoreReply = () => ({
      status: 200,
      json: { score: 4, card_type: 'architecture_risk', topic_key: 'egress-direction', angle: 'Check egress direction', latency_ms: 210 },
    });
    h.advance(15_000);
    h.say('them:0', 'We plan to route inbound traffic from the tenant service through Direct VPC Egress straight into Cloud Run.');
    await flush();
    const call = h.server.advice()[0]!;
    h.server.push(call, 'NO_ACTION_NEEDED');
    await flush();
    assert.equal(call.aborted, true);
    assert.equal(h.session.stores.advice.get().cards.length, 0);
    assert.equal(h.session.stores.advice.get().suppressed.at(-1)?.reason, 'stage2_no_action');
  });

  it('a direct question preempts an in-flight proactive card immediately', async () => {
    const h = setup();
    await h.session.start();
    h.server.scoreReply = () => ({
      status: 200,
      json: { score: 4, card_type: 'value_pitch', topic_key: 'gemini-enterprise', angle: 'Pitch Gemini Enterprise', latency_ms: 200 },
    });
    h.advance(15_000);
    h.say('them:0', 'Our workforce spends hours hunting across SharePoint and Salesforce just to prepare client account summaries every week.');
    await flush();
    const proactiveCall = h.server.advice()[0]!;
    assert.equal(proactiveCall.body.trigger, 'proactive');

    h.say('them:1', 'How does the agent service reach our internal API gateway?');
    await flush();
    assert.equal(proactiveCall.aborted, true, 'direct question preempted proactive draft');
    assert.equal(h.server.advice().length, 2);
    assert.equal(h.server.advice()[1]!.body.trigger, 'question_detected');
  });
});

describe('live engine: stale card drop when Omer already answered', () => {
  it('drops an automatic card that has not shown yet once Omer answers out loud', async () => {
    const h = setup();
    await h.session.start();
    h.advance(30_000);
    h.say('them:1', 'Where are you going to post the recap?');
    await flush();
    const [call] = h.server.advice();
    assert.equal(call.body.trigger, 'question_detected');

    h.advance(2_500); // still drafting, no words on screen yet
    h.say('you', 'On the team channel right after this call.');
    await flush();
    assert.equal(call.aborted, true, 'stale draft request aborted upstream');
    const state = h.session.stores.advice.get();
    assert.equal(state.draft, null);
    assert.equal(state.cards.length, 0);
    const last = state.suppressed.at(-1);
    assert.equal(last?.reason, 'answered_already');
    assert.equal(last?.candidateCardType, 'direct_question');
  });

  it('keeps the card when its words are already on screen, or Omer only says filler', async () => {
    const h = setup();
    await h.session.start();
    h.advance(30_000);
    h.say('them:1', 'How should we split the dev and test dates?');
    await flush();
    const [call] = h.server.advice();
    h.advance(2_000);
    h.say('you', 'Yeah, okay, sure.');
    await flush();
    assert.equal(call.aborted, false, 'filler is not an answer');

    h.server.push(call, 'GIST: Keep dev separate from test\n');
    await flush();
    h.advance(1_000);
    h.say('you', 'So dev keeps moving and the test pass gets its own slot.');
    await flush();
    assert.equal(call.aborted, false, 'visible card stays: Omer may be reading it');
    h.server.push(call, 'GROUNDING: memory\n---\nDev keeps moving on schedule.');
    h.server.end(call);
    await flush();
    assert.equal(h.session.stores.advice.get().cards.length, 1);
  });

  it('never drops "Answer now"', async () => {
    const h = setup();
    await h.session.start();
    h.advance(30_000);
    h.session.answerNow();
    await flush();
    const [call] = h.server.advice();
    assert.equal(call.body.trigger, 'manual');
    h.advance(2_500);
    h.say('you', 'Let me pull up the network diagram for everyone.');
    await flush();
    assert.equal(call.aborted, false);
  });
});
