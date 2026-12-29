import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TranscriptSegment } from '../types.ts';
import {
  FOCUS_MARKER,
  buildTranscriptWindow,
  displayName,
  formatTranscript,
  groupBlocks,
} from '../lib/transcriptWindow.ts';
import { echoChanges, isEcho } from '../lib/echoDedupe.ts';
import { createStore } from '../lib/store.ts';
import { formatAgo, formatElapsed } from '../lib/time.ts';

const T0 = Date.UTC(2026, 8, 25, 14, 0, 0);
let n = 0;
function seg(speakerKey: string, text: string, startS: number, durS = 2, extra: Partial<TranscriptSegment> = {}): TranscriptSegment {
  return {
    id: `s${n++}`,
    channel: speakerKey === 'you' ? 'you' : 'them',
    speakerKey,
    text,
    startMs: T0 + startS * 1000,
    endMs: T0 + (startS + durS) * 1000,
    confidence: 0.95,
    ...extra,
  };
}

test('display names: defaults are 1-based, renames win', () => {
  assert.equal(displayName('you', {}), 'You');
  assert.equal(displayName('them:0', {}), 'Speaker 1');
  assert.equal(displayName('room:2', {}), 'Speaker 3');
  assert.equal(displayName('them:0', { 'them:0': 'Priya' }), 'Priya');
  assert.equal(displayName('them:0', { 'them:0': '  ' }), 'Speaker 1');
});

test('groupBlocks merges consecutive same-speaker segments and skips echoes', () => {
  const segs = [
    seg('them:0', 'We run Teradata today.', 0),
    seg('them:0', 'Contract ends in Q4.', 3),
    seg('you', 'We run Teradata today', 0.5, 2, { echo: true }),
    seg('you', 'Got it.', 6),
    seg('them:1', 'And Cognos for BI.', 8),
  ];
  const blocks = groupBlocks(segs);
  assert.equal(blocks.length, 3);
  assert.equal(blocks[0].text, 'We run Teradata today. Contract ends in Q4.');
  assert.deepEqual(blocks[0].segmentIds.length, 2);
  assert.equal(blocks[1].speakerKey, 'you');
});

test('formatTranscript uses clock + display name per block', () => {
  const out = formatTranscript([seg('them:0', 'Hello there.', 0), seg('you', 'Hi!', 3)], { 'them:0': 'Jordan' });
  const lines = out.split('\n\n');
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^\[\d{2}:\d{2}:\d{2}\] Jordan: Hello there\.$/);
  assert.match(lines[1], /^\[\d{2}:\d{2}:\d{2}\] You: Hi!$/);
});

test('window: short transcript has no focus marker', () => {
  const w = buildTranscriptWindow({ segments: [seg('them:0', 'Short meeting so far.', 0)], names: {} });
  assert.ok(!w.text.includes(FOCUS_MARKER));
  assert.equal(w.wordCount, 4);
});

test('window: long transcript is capped, keeps block structure and the focus split', () => {
  const segs: TranscriptSegment[] = [];
  for (let i = 0; i < 60; i++) {
    const who = i % 2 === 0 ? 'them:0' : 'you';
    segs.push(seg(who, Array.from({ length: 20 }, (_, k) => `w${i}_${k}`).join(' '), i * 10));
  }
  const w = buildTranscriptWindow({ segments: segs, names: { 'them:0': 'Priya' }, maxWords: 800, focusWords: 250 });
  assert.equal(w.wordCount, 800);
  assert.ok(w.text.includes(FOCUS_MARKER));
  assert.ok(w.text.includes('\n\n'), 'blocks stay on separate lines');
  assert.ok(w.text.includes('w59_19'), 'latest words kept');
  assert.ok(!w.text.includes('w0_0 '), 'oldest words dropped');
  const focus = w.text.split(FOCUS_MARKER)[1];
  const focusWords = focus.replace(/\[[^\]]+\] (Priya|You): /g, '').replace(/…/g, '').trim().split(/\s+/);
  assert.equal(focusWords.length, 250);
});

test('window: question line and tail snapshot come from the end', () => {
  const segs = [seg('them:0', 'Intro stuff.', 0), seg('you', 'Sure.', 3), seg('them:1', 'How do we mask PII?', 6)];
  const w = buildTranscriptWindow({
    segments: segs,
    names: { 'them:1': 'Sam' },
    question: { speakerKey: 'them:1', text: 'How do we mask PII?' },
  });
  assert.ok(w.text.endsWith('QUESTION JUST ASKED (by Sam): "How do we mask PII?"'));
  assert.ok(w.tail.includes('Sam: How do we mask PII?'));
  assert.ok(!w.tail.includes('Intro stuff'));
});

test('window: interim lines are appended', () => {
  const w = buildTranscriptWindow({
    segments: [seg('them:0', 'Final words.', 0)],
    names: {},
    interim: [{ speakerKey: 'them:0', text: 'and then we' }],
  });
  assert.ok(w.text.endsWith('[Interim] Speaker 1: and then we'));
});

test('echo: You line matching Them speech within ±3 s is an echo', () => {
  const them = seg('them:0', 'We should tokenize PII before it lands in BigQuery', 10, 3);
  const echo = seg('you', 'tokenize PII before it lands in big query', 10.4, 3);
  const mine = seg('you', 'Agreed, and Dataplex can tag it too', 20, 3);
  const late = seg('you', 'tokenize PII before it lands in BigQuery', 30, 2);
  assert.equal(isEcho(echo, [them]), true);
  assert.equal(isEcho(mine, [them]), false);
  assert.equal(isEcho(late, [them]), false);
  assert.equal(isEcho(seg('you', 'yeah', 10), [seg('them:0', 'yeah', 10)]), false, 'short lines never echo');
  const changes = echoChanges([them, echo, mine]);
  assert.deepEqual(changes, [{ id: echo.id, echo: true }]);
  assert.deepEqual(echoChanges([them, { ...echo, echo: true }, mine]), []);
});

test('store: set/subscribe/unsubscribe, no notify on identical value', () => {
  const s = createStore({ a: 1 });
  let calls = 0;
  const unsub = s.subscribe(() => calls++);
  const same = s.get();
  s.set(same);
  assert.equal(calls, 0);
  s.set((p) => ({ a: p.a + 1 }));
  assert.equal(s.get().a, 2);
  assert.equal(calls, 1);
  unsub();
  s.set({ a: 3 });
  assert.equal(calls, 1);
  // unsubscribing during notification is safe
  const s2 = createStore(0);
  let hits = 0;
  const u1 = s2.subscribe(() => {
    hits++;
    u1();
  });
  s2.subscribe(() => hits++);
  s2.set(1);
  assert.equal(hits, 2);
});

test('time formatting helpers', () => {
  assert.equal(formatElapsed(7_000), '0:07');
  assert.equal(formatElapsed(23 * 60_000 + 14_000), '23:14');
  assert.equal(formatElapsed(3_723_000), '1:02:03');
  assert.equal(formatAgo(0, 2_000), 'just now');
  assert.equal(formatAgo(0, 12_000), '12s ago');
  assert.equal(formatAgo(0, 180_000), '3m ago');
});
