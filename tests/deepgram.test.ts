import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import type { TranscriptSegment, Utterance } from '../types.ts';
import type { ConnectionInfo, DgMessage, DgWord, InterimLine } from '../lib/deepgram/assembler.ts';
import { createAssembler, speakerKeyFor } from '../lib/deepgram/assembler.ts';
import { buildListenParams } from '../lib/deepgram/params.ts';
import { isQuestion } from '../lib/triggerPolicy.ts';

const EPOCH = 1_700_000_000_000;
const stereo: ConnectionInfo = { id: 1, channels: 2, toWall: (s) => EPOCH + s * 1000 };
const mono: ConnectionInfo = { id: 1, channels: 1, toWall: (s) => EPOCH + s * 1000 };

function collect() {
  const segments: TranscriptSegment[] = [];
  const utterances: Utterance[] = [];
  const interims: { channel: string; line: InterimLine | null }[] = [];
  const asm = createAssembler({
    onSegment: (s) => segments.push(s),
    onUtterance: (u) => utterances.push(u),
    onInterim: (channel, line) => interims.push({ channel, line }),
  });
  return { asm, segments, utterances, interims };
}

let clock = 0;
function w(text: string, speaker = 0, confidence = 0.95, dur = 0.3): DgWord {
  const start = clock;
  clock += dur + 0.05;
  return { word: text.toLowerCase().replace(/[^a-z0-9']/g, ''), punctuated_word: text, start, end: start + dur, confidence, speaker };
}
function results(ch: number, words: DgWord[], isFinal: boolean, speechFinal = false): DgMessage {
  return {
    type: 'Results',
    channel_index: [ch, 2],
    is_final: isFinal,
    speech_final: speechFinal,
    channel: { alternatives: [{ transcript: words.map((x) => x.punctuated_word).join(' '), words }] },
  } as DgMessage;
}

describe('buildListenParams', () => {
  it('stereo: multichannel + repeated keyterms, no mip_opt_out by default', () => {
    const p = buildListenParams({ channels: 2, keyterms: ['BigQuery', ' Priya Raman ', ''] });
    assert.equal(p.get('model'), 'nova-3');
    assert.equal(p.get('channels'), '2');
    assert.equal(p.get('multichannel'), 'true');
    assert.equal(p.get('diarize'), 'true');
    assert.equal(p.get('endpointing'), '300');
    assert.equal(p.get('utterance_end_ms'), '1000');
    assert.equal(p.get('interim_results'), 'true');
    assert.deepEqual(p.getAll('keyterm'), ['BigQuery', 'Priya Raman']);
    assert.equal(p.has('mip_opt_out'), false);
  });
  it('mono: no multichannel; mip_opt_out only when opted in', () => {
    const p = buildListenParams({ channels: 1, mipOptOut: true });
    assert.equal(p.get('channels'), '1');
    assert.equal(p.has('multichannel'), false);
    assert.equal(p.get('mip_opt_out'), 'true');
  });
});

describe('assembler', () => {
  it('routes channels: stereo ch0 → you, ch1 → them:N; mono → room:N', () => {
    assert.equal(speakerKeyFor(0, 2, 3), 'you');
    assert.equal(speakerKeyFor(1, 2, 2), 'them:2');
    assert.equal(speakerKeyFor(0, 1, 1), 'room:1');
    assert.equal(speakerKeyFor(1, 2, undefined), 'them:0');
  });

  it('splits a final chunk into speaker runs (not words[0].speaker)', () => {
    clock = 0;
    const { asm, segments } = collect();
    asm.handle(results(1, [w('Sounds'), w('good.'), w('But', 1), w('what', 1), w('about', 1), w('cost?', 1)], true), stereo);
    assert.deepEqual(
      segments.map((s) => [s.speakerKey, s.text]),
      [
        ['them:0', 'Sounds good.'],
        ['them:1', 'But what about cost?'],
      ],
    );
    assert.equal(segments[0].channel, 'them');
    assert.equal(segments[1].startMs, EPOCH + 700);
  });

  it('joins is_final chunks until speech_final and emits one utterance per run', () => {
    clock = 0;
    const { asm, utterances, segments } = collect();
    asm.handle(results(1, [w('How'), w('would'), w('you')], true), stereo);
    assert.equal(utterances.length, 0);
    asm.handle(results(1, [w('handle'), w('PII?')], true, true), stereo);
    assert.equal(segments.length, 2);
    assert.equal(utterances.length, 1);
    assert.equal(utterances[0].text, 'How would you handle PII?');
    assert.equal(utterances[0].speakerKey, 'them:0');
    assert.ok(isQuestion(utterances[0].text));
  });

  it('UtteranceEnd is the backstop when speech_final never arrives', () => {
    clock = 0;
    const { asm, utterances } = collect();
    asm.handle(results(0, [w('I'), w('can'), w('take'), w('that.')], true), stereo);
    assert.equal(utterances.length, 0);
    asm.handle({ type: 'UtteranceEnd', channel: [0, 2], last_word_end: 1.4 } as DgMessage, stereo);
    assert.equal(utterances.length, 1);
    assert.equal(utterances[0].channel, 'you');
    asm.handle({ type: 'UtteranceEnd', channel: [0, 2] } as DgMessage, stereo);
    assert.equal(utterances.length, 1, 'nothing pending → no duplicate');
  });

  it('keeps channels independent', () => {
    clock = 0;
    const { asm, utterances } = collect();
    asm.handle(results(1, [w('Is'), w('this')], true), stereo);
    asm.handle(results(0, [w('Yes.')], true, true), stereo);
    asm.handle(results(1, [w('ready?')], true, true), stereo);
    assert.deepEqual(
      utterances.map((u) => [u.channel, u.text]),
      [
        ['you', 'Yes.'],
        ['them', 'Is this ready?'],
      ],
    );
  });

  it('shows interim text per channel and clears it when the final lands', () => {
    clock = 0;
    const { asm, interims } = collect();
    const words = [w('We'), w('should'), w('probably')];
    asm.handle(results(1, words.slice(0, 2), false), stereo);
    asm.handle(results(1, words, false), stereo);
    asm.handle(results(1, words, true), stereo);
    assert.deepEqual(interims, [
      { channel: 'them', line: { speakerKey: 'them:0', text: 'We should' } },
      { channel: 'them', line: { speakerKey: 'them:0', text: 'We should probably' } },
      { channel: 'them', line: null },
    ]);
  });

  it('mean word confidence (for "heard unclearly")', () => {
    clock = 0;
    const { asm, utterances } = collect();
    asm.handle(results(1, [w('mask', 0, 0.5), w('the', 0, 0.7), w('keys?', 0, 0.9)], true, true), stereo);
    assert.ok(Math.abs(utterances[0].confidence - 0.7) < 1e-9);
  });

  it('mono (mic-only) segments are room speakers on the them channel', () => {
    clock = 0;
    const { asm, segments } = collect();
    asm.handle(results(0, [w('Hello', 0), w('there.', 0), w('Hi.', 1)], true, true), mono);
    assert.deepEqual(
      segments.map((s) => [s.channel, s.speakerKey]),
      [
        ['them', 'room:0'],
        ['them', 'room:1'],
      ],
    );
  });

  it('drops words re-transcribed from the replay buffer after a reconnect', () => {
    clock = 0;
    const { asm, segments } = collect();
    const first = [w('We'), w('agreed'), w('on'), w('Friday.')]; // "Friday." at 1.05–1.35 s
    asm.handle(results(1, first, true), stereo);
    // New connection: its audio starts 1.0 s into the old one (the replay ring);
    // Deepgram re-transcribes "Friday." with slightly shifted boundaries.
    const conn2: ConnectionInfo = { id: 2, channels: 2, toWall: (s) => EPOCH + 1000 + s * 1000 };
    const replay: DgWord[] = [
      { word: 'friday', punctuated_word: 'Friday.', start: 0.07, end: 0.37, confidence: 0.9, speaker: 0 },
      { word: 'next', punctuated_word: 'Next', start: 0.6, end: 0.8, confidence: 0.9, speaker: 0 },
      { word: 'topic', punctuated_word: 'topic.', start: 0.85, end: 1.1, confidence: 0.9, speaker: 0 },
    ];
    asm.handle(results(1, replay, true, true), conn2);
    assert.deepEqual(
      segments.map((s) => s.text),
      ['We agreed on Friday.', 'Next topic.'],
    );
  });

  it('flush() emits pending utterances and clears interim lines', () => {
    clock = 0;
    const { asm, utterances, interims } = collect();
    asm.handle(results(1, [w('Last'), w('point')], true), stereo);
    asm.handle(results(0, [w('Sure')], false), stereo);
    asm.flush();
    assert.equal(utterances.length, 1);
    assert.deepEqual(interims.at(-1), { channel: 'you', line: null });
  });

  it('replays a real recorded Deepgram session (scratch/dg-smoke.mjs)', () => {
    const fixture = JSON.parse(readFileSync(new URL('./fixtures/deepgram-question.json', import.meta.url), 'utf8')) as {
      messages: { atMs: number; msg: DgMessage }[];
    };
    const { asm, utterances, segments } = collect();
    for (const { msg } of fixture.messages) asm.handle(msg, stereo);
    asm.flush();
    const them = utterances.filter((u) => u.channel === 'them');
    const you = utterances.filter((u) => u.channel === 'you');
    assert.equal(them.length, 1);
    assert.ok(isQuestion(them[0].text), them[0].text);
    assert.match(them[0].text, /BigQuery\?$/);
    assert.equal(them[0].speakerKey, 'them:0');
    assert.ok(you.length >= 1);
    assert.ok(you.every((u) => !isQuestion(u.text)));
    assert.ok(segments.every((s) => s.endMs >= s.startMs && s.confidence > 0.5));
    // Silence-only Results (empty words) never produce segments or utterances.
    assert.equal(segments.filter((s) => !s.text).length, 0);
  });
});
