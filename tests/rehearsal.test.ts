import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import type { TranscriptSegment, Utterance } from '../types.ts';
import { createAssembler } from '../lib/deepgram/assembler.ts';
import type { RehearsalScript } from '../lib/live/rehearsal.ts';
import { scriptToMessages } from '../lib/live/rehearsal.ts';
import { canTriggerQuestion, isQuestion } from '../lib/triggerPolicy.ts';

const script = JSON.parse(
  readFileSync(new URL('../fixtures/rehearsal-meeting.json', import.meta.url), 'utf8'),
) as RehearsalScript;

function play() {
  const { messages, durationMs, speaking } = scriptToMessages(script);
  const segments: TranscriptSegment[] = [];
  const utterances: Utterance[] = [];
  let interims = 0;
  const asm = createAssembler({
    onSegment: (s) => segments.push(s),
    onUtterance: (u) => utterances.push(u),
    onInterim: (_ch, line) => {
      if (line) interims++;
    },
  });
  const conn = { id: 1, channels: 2 as const, toWall: (s: number) => s * 1000 };
  for (const m of messages) asm.handle(m.msg, conn);
  asm.flush();
  return { messages, durationMs, speaking, segments, utterances, interims };
}

describe('rehearsal script → Deepgram messages → real assembler', () => {
  it('is a ~4 minute synthetic meeting with three remote speakers and you', () => {
    const { durationMs } = play();
    assert.ok(durationMs > 150_000 && durationMs < 300_000, `duration ${durationMs}`);
    const speakers = new Set(script.turns.map((t) => t.speaker));
    assert.deepEqual([...speakers].sort(), ['them:0', 'them:1', 'them:2', 'you']);
  });

  it('messages are time-ordered and include interim results', () => {
    const { messages, interims } = play();
    for (let i = 1; i < messages.length; i++) assert.ok(messages[i].atMs >= messages[i - 1].atMs);
    assert.ok(interims > 40);
  });

  it('reproduces every turn exactly as one utterance on the right channel', () => {
    const { utterances } = play();
    assert.equal(utterances.length, script.turns.length);
    script.turns.forEach((turn, i) => {
      assert.equal(utterances[i].text, turn.text);
      assert.equal(utterances[i].speakerKey, turn.speaker);
      assert.equal(utterances[i].channel, turn.speaker === 'you' ? 'you' : 'them');
    });
  });

  it('segments never overlap within a channel and carry wall-clock timing', () => {
    const { segments } = play();
    const lastEnd: Record<string, number> = {};
    for (const s of segments) {
      assert.ok(s.endMs > s.startMs);
      assert.ok(s.startMs >= (lastEnd[s.channel] ?? 0));
      lastEnd[s.channel] = s.endMs;
    }
  });

  it('question triggers come only from remote speakers, at the scripted questions', () => {
    const { utterances } = play();
    const fired = utterances.filter((u) => canTriggerQuestion(u, false) && isQuestion(u.text)).map((u) => u.text);
    assert.ok(fired.some((t) => t.includes('how would you handle customer data privacy')));
    assert.ok(fired.some((t) => t.includes('cap the license spend')));
    assert.ok(fired.some((t) => t.includes('reporting dashboards')));
    // Statements that look like questions don't fire.
    assert.ok(!fired.some((t) => t.startsWith('Let me explain')));
    // Your own lines never fire, even the ones that start like a question.
    assert.ok(utterances.filter((u) => u.channel === 'you').every((u) => !canTriggerQuestion(u, false)));
  });
});
