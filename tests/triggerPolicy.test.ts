import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_POLICY,
  PRIORITY,
  canTriggerQuestion,
  decideOnTrigger,
  extractQuestion,
  isDuplicateQuestion,
  isPendingFresh,
  isQuestion,
  shouldFireTimer,
} from '../lib/triggerPolicy.ts';
import { tokens } from '../lib/text.ts';

const QUESTIONS = [
  'How would you handle PII?',
  'Is there a way to cap slot spend',
  'Walk me through the cutover',
  "So, what's the plan for Q4",
  'How would you approach the vendor exit',
  'Does that make sense',
  "Isn't that risky for the cutover",
  'We migrated last year. How do we keep PII out of BigQuery?',
  "How do we mask PII? We're stuck on it.",
  'Okay so can you explain what Dataplex actually does',
  'Any thoughts on slot autoscaling',
  'I was wondering whether BigQuery editions would cap spend',
  'Is Gemini 2.5 cheaper than 3.6 Flash for this',
];

const NOT_QUESTIONS = [
  'Let me explain the plan',
  'That is it for today',
  'How we did it was with Dataflow',
  "Do that and we're done.",
  'We should move on to the next topic.',
  'What a great point.',
  'I think the answer is to tokenize at ingestion.',
  '',
];

test('isQuestion: true positives', () => {
  for (const q of QUESTIONS) assert.equal(isQuestion(q), true, q);
  assert.equal(isQuestion('Alex, how would you approach the vendor exit', 'Alex'), true);
});

test('isQuestion: no false positives', () => {
  for (const s of NOT_QUESTIONS) assert.equal(isQuestion(s), false, s);
});

test('extractQuestion returns the interrogative sentence', () => {
  assert.equal(
    extractQuestion('We migrated last year. How do we keep PII out of BigQuery? It is a big deal.'),
    'How do we keep PII out of BigQuery?',
  );
  assert.equal(extractQuestion('Walk me through the cutover'), 'Walk me through the cutover');
});

test('channel eligibility: Them only, unless mic-only', () => {
  assert.equal(canTriggerQuestion({ channel: 'them' }, false), true);
  assert.equal(canTriggerQuestion({ channel: 'you' }, false), false);
  assert.equal(canTriggerQuestion({ channel: 'you' }, true), true);
});

test('dedupe: same or rephrased question within 8 s fires once', () => {
  const now = 100_000;
  const recent = [{ tokens: tokens('How do we keep PII out of BigQuery?'), at: now - 5_000 }];
  assert.equal(isDuplicateQuestion('How do we keep PII out of BigQuery?', recent, now), true);
  assert.equal(isDuplicateQuestion('So how do we keep the PII out of BigQuery', recent, now), true);
  assert.equal(isDuplicateQuestion('Who owns the Looker migration?', recent, now), false);
  assert.equal(isDuplicateQuestion('How do we keep PII out of BigQuery?', recent, now + 4_000), false);
});

test('timer gating: cadence from last card AND conversation moved AND idle', () => {
  const base = { now: 200_000, lastCardAt: 200_000 - 120_000, wordsSinceLastCard: 40, busy: false };
  assert.equal(shouldFireTimer(base), true);
  assert.equal(shouldFireTimer({ ...base, lastCardAt: base.now - 119_000 }), false);
  assert.equal(shouldFireTimer({ ...base, wordsSinceLastCard: 39 }), false);
  assert.equal(shouldFireTimer({ ...base, busy: true }), false);
});

test('priority order: manual > question > timer', () => {
  assert.ok(PRIORITY.manual > PRIORITY.question_detected);
  assert.ok(PRIORITY.question_detected > PRIORITY.timer);
});

test('arbitration while a draft is in flight', () => {
  assert.equal(decideOnTrigger('timer', null), 'start');
  assert.equal(decideOnTrigger('question_detected', null), 'start');
  assert.equal(decideOnTrigger('question_detected', 'timer'), 'preempt');
  assert.equal(decideOnTrigger('manual', 'timer'), 'preempt');
  assert.equal(decideOnTrigger('question_detected', 'question_detected'), 'queue');
  assert.equal(decideOnTrigger('question_detected', 'manual'), 'queue');
  assert.equal(decideOnTrigger('timer', 'question_detected'), 'skip');
  assert.equal(decideOnTrigger('timer', 'timer'), 'skip');
  assert.equal(decideOnTrigger('manual', 'question_detected'), 'skip');
});

test('queued question expires after 15 s', () => {
  assert.equal(isPendingFresh(0, 15_000, DEFAULT_POLICY), true);
  assert.equal(isPendingFresh(0, 15_001, DEFAULT_POLICY), false);
});

// ─── Room signals (Phase 1 of Room Sense) ─────────────────────────────────────

test('isQuestion: a "?" followed by up to two short tags still counts (Oct 26, Jeff on the agenda)', () => {
  assert.equal(
    isQuestion("That agenda you just read off, is that from the meeting invite or just what you had on your notes? I was just curious. I'm sorry."),
    true,
  );
  assert.equal(isQuestion('Can we cap slot spend? I think so. Anyway, moving on to the next item which is the big migration plan for Q4.'), false, 'a long trailing sentence closes the window');
});

test('priority: room signal sits between timer and question', () => {
  assert.ok(PRIORITY.room_signal > PRIORITY.timer);
  assert.ok(PRIORITY.question_detected > PRIORITY.room_signal);
});

test('arbitration: a room cue preempts a timer draft, queues behind anything else, and a question never cuts a framing card off', () => {
  assert.equal(decideOnTrigger('room_signal', null), 'start');
  assert.equal(decideOnTrigger('room_signal', 'timer'), 'preempt');
  assert.equal(decideOnTrigger('room_signal', 'question_detected'), 'queue');
  assert.equal(decideOnTrigger('room_signal', 'manual'), 'queue');
  assert.equal(decideOnTrigger('room_signal', 'room_signal'), 'queue');
  assert.equal(decideOnTrigger('question_detected', 'room_signal'), 'queue');
  assert.equal(decideOnTrigger('timer', 'room_signal'), 'skip');
  assert.equal(decideOnTrigger('manual', 'room_signal'), 'skip');
});

test('a queued room cue stays fresh for 45 s (a level-set is still worth giving a little later)', () => {
  assert.equal(isPendingFresh(0, 45_000, DEFAULT_POLICY, 'room_signal'), true);
  assert.equal(isPendingFresh(0, 45_001, DEFAULT_POLICY, 'room_signal'), false);
  assert.equal(isPendingFresh(0, 15_001, DEFAULT_POLICY, 'question_detected'), false, 'questions keep the 15 s window');
});

test('isQuestion ignores trailing rhetorical confirmation tags ("Right?", "Yeah?", "Okay?") while keeping real questions', () => {
  assert.equal(isQuestion("So now we're unblocked on the nonprod. Right?"), false);
  assert.equal(isQuestion("Good amount of data, it's mostly tooling now, basically. Right?"), false);
  assert.equal(isQuestion('We will send the deck after the call. Okay?'), false);
  assert.equal(isQuestion('Yeah?'), false);
  assert.equal(isQuestion('How do we mask PII before BigQuery? Right?'), true);
  assert.equal(extractQuestion('How do we mask PII before BigQuery? Right?'), 'How do we mask PII before BigQuery?');
});
