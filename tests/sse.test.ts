import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSseParser, type SseEvent } from '../lib/sse.ts';
import { createSentinelGate, isSentinel } from '../lib/streamGate.ts';

function collect(chunks: string[], flush = false): SseEvent[] {
  const events: SseEvent[] = [];
  const p = createSseParser((e) => events.push(e));
  for (const c of chunks) p.push(c);
  if (flush) p.flush();
  return events;
}

test('sse: basic frames, comments ignored, [DONE] passes through', () => {
  const events = collect([': OPENROUTER PROCESSING\n\n', 'data: {"a":1}\n\n', 'data: [DONE]\n\n']);
  assert.deepEqual(
    events.map((e) => e.data),
    ['{"a":1}', '[DONE]'],
  );
});

test('sse: frames split across chunks', () => {
  const events = collect(['da', 'ta: hel', 'lo\n', '\n', 'data: wor', 'ld\n\n']);
  assert.deepEqual(
    events.map((e) => e.data),
    ['hello', 'world'],
  );
});

test('sse: CRLF, including \\r\\n split across chunks', () => {
  const events = collect(['data: x\r', '\n\r\n', 'data: y\r\n\r\n']);
  assert.deepEqual(
    events.map((e) => e.data),
    ['x', 'y'],
  );
});

test('sse: multi-line data, event field, flush of unterminated frame', () => {
  const events = collect(['event: msg\ndata: a\ndata: b\n\n', 'data: tail'], true);
  assert.equal(events[0].event, 'msg');
  assert.equal(events[0].data, 'a\nb');
  assert.equal(events[1].data, 'tail');
});

test('gate: protocol output renders immediately', () => {
  const gate = createSentinelGate();
  assert.equal(gate('GI'), 'content');
});

test('gate: sentinel prefix is held, then silent (sticky)', () => {
  const gate = createSentinelGate();
  assert.equal(gate('  \n'), 'pending');
  assert.equal(gate('NO'), 'pending');
  assert.equal(gate('NO_ACT'), 'pending');
  assert.equal(gate('NO_ACTION_NEEDED'), 'silent');
  assert.equal(gate('NO_ACTION_NEEDED but more'), 'silent');
});

test('gate: decorated and spaced variants are silent; lookalikes are content', () => {
  assert.equal(createSentinelGate()('**NO_ACTION_NEEDED**'), 'silent');
  assert.equal(createSentinelGate()('NO ACTION NEEDED.'), 'silent');
  assert.equal(createSentinelGate()('"NO_ACTION_NEEDED"'), 'silent');
  assert.equal(createSentinelGate()('No, I think we should'), 'content');
  const g = createSentinelGate();
  assert.equal(g('No action'), 'pending');
  assert.equal(g('No action is needed here but'), 'content');
});

test('isSentinel on complete text', () => {
  assert.equal(isSentinel('NO_ACTION_NEEDED.'), true);
  assert.equal(isSentinel('  **No action needed**'), true);
  assert.equal(isSentinel('GIST: something'), false);
});
