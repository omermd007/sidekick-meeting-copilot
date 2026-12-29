// UI logic that doesn't need a browser: status pill, hero navigation, shortcuts,
// markdown-lite, minutes file format, splitter clamp.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ConsultantCard, LiveStatus } from '../types.ts';
import { dismissSelection, FOLLOW_LIVE, holdForReading, readingTimeMs, resolveFlashCards, resolveHero, selectCard, stepSelection } from '../lib/cardSelection.ts';
import { allowedWhileTyping, isTypingTarget, matchHotkey } from '../lib/hotkeys.ts';
import { minutesDocument, minutesFilename, safeFilePart, transcriptFilename } from '../lib/minutes.ts';
import { clampSplit } from '../lib/profiles.ts';
import { parseInline, parseRich, toPlainText } from '../lib/richText.ts';
import { parsePillDraftKey, pillDraftKey, pillView } from '../lib/statusPill.ts';

const live: LiveStatus = { phase: 'live', source: 'live', reconnectAttempt: 0, meetingAudio: 'active', startedAt: 1, error: null };

function card(id: string): ConsultantCard {
  return { id, reason: 'question_detected', gist: `gist ${id}`, script: `script ${id}`, grounding: 'memory', createdAt: 0 };
}

describe('status pill', () => {
  it('shows Listening with elapsed time and meters', () => {
    const v = pillView(live, null);
    assert.deepEqual([v.tone, v.label, v.elapsed, v.meters, v.drafting], ['live', 'Listening', true, true, false]);
    assert.equal(pillView({ ...live, meetingAudio: 'none' }, null).label, 'Listening · mic only');
  });

  it('names the asker until the first token, then says Drafting…', () => {
    const q = { id: 'c1', reason: 'question_detected' as const, askedBy: 'Jayson' };
    const heard = pillView(live, q);
    assert.deepEqual([heard.label, heard.drafting, heard.flashKey, heard.tone], ['Question from Jayson', true, 'c1', 'accent']);
    assert.equal(pillView(live, { ...q, firstVisibleAt: 5 }).label, 'Drafting…');
    const manual = pillView(live, { id: 'c2', reason: 'manual' });
    assert.deepEqual([manual.label, manual.flashKey], ['Drafting…', null]);
  });

  it('puts degraded and error states ahead of drafting', () => {
    const d = { id: 'c1', reason: 'manual' as const };
    assert.equal(pillView({ ...live, meetingAudio: 'lost' }, d).label, 'Meeting audio lost');
    assert.equal(pillView({ ...live, phase: 'reconnecting', reconnectAttempt: 2 }, d).label, 'Reconnecting (2)');
    assert.equal(pillView({ ...live, phase: 'paused' }, d).label, 'Paused — ⌥P to resume');
    assert.equal(pillView({ ...live, phase: 'error', error: 'Could not connect.' }, d).label, 'Transcription offline');
    assert.equal(pillView({ ...live, phase: 'error', error: 'Microphone access is blocked.' }, null).label, 'Microphone unavailable');
    // Drafting beats the "wrong tab?" hint, which is only a hint.
    assert.equal(pillView({ ...live, meetingAudio: 'silent' }, d).label, 'Drafting…');
    assert.equal(pillView({ ...live, meetingAudio: 'silent' }, null).label, 'No meeting audio');
  });

  it('covers the lifecycle phases', () => {
    assert.equal(pillView({ ...live, phase: 'idle', startedAt: null }, null).label, 'Ready');
    assert.equal(pillView({ ...live, phase: 'idle' }, null).label, 'Not listening');
    assert.equal(pillView({ ...live, phase: 'starting' }, null).label, 'Connecting…');
    assert.equal(pillView({ ...live, phase: 'stopping' }, null).label, 'Finishing up…');
    assert.equal(pillView({ ...live, phase: 'stopped' }, null).label, 'Meeting ended');
  });

  it('round-trips the compact draft key', () => {
    assert.equal(pillDraftKey(null), '');
    assert.equal(parsePillDraftKey(''), null);
    const key = pillDraftKey({ id: 'c9', reason: 'question_detected', askedBy: 'Speaker 2', firstVisibleAt: 123 });
    assert.deepEqual(parsePillDraftKey(key), { id: 'c9', reason: 'question_detected', askedBy: 'Speaker 2', firstVisibleAt: 1 });
    assert.equal(key, pillDraftKey({ id: 'c9', reason: 'question_detected', askedBy: 'Speaker 2', firstVisibleAt: 456 }), 'stable while streaming');
    const roomKey = pillDraftKey({ id: 'c3', reason: 'room_signal', signalKind: 'lost', askedBy: 'Taylor' });
    assert.deepEqual(parsePillDraftKey(roomKey), { id: 'c3', reason: 'room_signal', signalKind: 'lost', askedBy: 'Taylor', firstVisibleAt: undefined });
  });

  it('a room cue flashes and names the person; your own brief says so', () => {
    const room = pillView(live, { id: 'c3', reason: 'room_signal', signalKind: 'newcomer', askedBy: 'Taylor' });
    assert.deepEqual([room.label, room.drafting, room.flashKey], ['Reading the room · Taylor', true, 'c3']);
    assert.equal(pillView(live, { id: 'c4', reason: 'room_signal', signalKind: 'self_framing', askedBy: 'You' }).label, 'Writing your brief…');
    assert.equal(pillView(live, { id: 'c3', reason: 'room_signal', signalKind: 'newcomer', askedBy: 'Taylor', firstVisibleAt: 5 }).label, 'Drafting…');
  });
});

describe('hero slot', () => {
  const cards = [card('a'), card('b'), card('c')];

  it('follows live: the draft wins, else the newest card', () => {
    const idle = resolveHero(cards, false, FOLLOW_LIVE);
    assert.equal(idle.slot.kind === 'card' && idle.slot.card.id, 'c');
    assert.deepEqual(idle.earlier.map((c) => c.id), ['b', 'a']);
    const drafting = resolveHero(cards, true, FOLLOW_LIVE);
    assert.equal(drafting.slot.kind, 'draft');
    assert.deepEqual(drafting.earlier.map((c) => c.id), ['c', 'b', 'a']);
    assert.equal(resolveHero([], false, FOLLOW_LIVE).slot.kind, 'empty');
  });

  it('⌥← pins older cards; a new draft does not steal the slot', () => {
    let sel = stepSelection(cards, false, FOLLOW_LIVE, -1);
    assert.equal(sel.selectedId, 'b');
    sel = stepSelection(cards, false, sel, -1);
    assert.equal(sel.selectedId, 'a');
    assert.equal(stepSelection(cards, false, sel, -1), sel, 'stops at the oldest');
    const pinned = resolveHero(cards, true, sel);
    assert.equal(pinned.slot.kind === 'card' && pinned.slot.card.id, 'a');
    assert.equal(pinned.newer, true, '"New ▸" chip');
    // ⌥→ walks back to live
    sel = stepSelection(cards, false, sel, 1);
    assert.equal(sel.selectedId, 'b');
    assert.deepEqual(stepSelection(cards, false, sel, 1), FOLLOW_LIVE);
  });

  it('⌥← during a draft pins the newest finished card', () => {
    const sel = stepSelection(cards, true, FOLLOW_LIVE, -1);
    assert.equal(sel.selectedId, 'c');
    assert.deepEqual(stepSelection(cards, true, sel, 1), FOLLOW_LIVE);
  });

  it('Esc dismisses the live card; the next card replaces the empty slot', () => {
    const sel = dismissSelection(cards, false, FOLLOW_LIVE);
    assert.deepEqual(sel, { selectedId: null, dismissedId: 'c' });
    const empty = resolveHero(cards, false, sel);
    assert.deepEqual(empty.slot, { kind: 'empty', dismissed: true });
    const next = resolveHero([...cards, card('d')], false, sel);
    assert.equal(next.slot.kind === 'card' && next.slot.card.id, 'd');
    // ⌥← from the empty slot brings the dismissed card back as the live view
    assert.deepEqual(stepSelection(cards, false, sel, -1), FOLLOW_LIVE);
    // Esc on a pinned card goes back to live
    assert.deepEqual(dismissSelection(cards, false, { selectedId: 'a', dismissedId: null }), FOLLOW_LIVE);
  });

  it('clicking the newest card while idle is the live view', () => {
    assert.deepEqual(selectCard(cards, false, 'c'), FOLLOW_LIVE);
    assert.deepEqual(selectCard(cards, true, 'c'), { selectedId: 'c', dismissedId: null });
    assert.deepEqual(selectCard(cards, false, 'a'), { selectedId: 'a', dismissedId: null });
    assert.deepEqual(selectCard(cards, false, 'missing'), FOLLOW_LIVE);
  });

  it('opening an earlier card never reshuffles the Earlier list', () => {
    const before = resolveHero(cards, false, FOLLOW_LIVE).earlier.map((c) => c.id);
    const opened = resolveHero(cards, false, { selectedId: 'a', dismissedId: null });
    assert.deepEqual(opened.earlier.map((c) => c.id), before, 'same rows, same order; the latest card stays out');
    assert.equal(opened.slot.kind === 'card' && opened.slot.card.id, 'a');
    // A stale pin on the newest card (its draft came back empty) is just the live view.
    const stale = resolveHero(cards, false, { selectedId: 'c', dismissedId: null });
    assert.equal(stale.slot.kind === 'card' && stale.slot.pinned, false);
  });
});

describe('flash cards layout', () => {
  const cards = [card('a'), card('b'), card('c')];

  it('shows at least two flash cards when ≥ 2 cards exist', () => {
    // 3 cards, live idle: Hero is 'c', second card is 'b', older list has 'a'
    const layout = resolveFlashCards(cards, false, FOLLOW_LIVE);
    assert.equal(layout.hero.kind === 'card' && layout.hero.card.id, 'c');
    assert.equal(layout.secondCard?.id, 'b');
    assert.deepEqual(layout.older.map((c) => c.id), ['a']);
  });

  it('shows two flash cards when 1 finished card + 1 drafting card', () => {
    // 1 card, drafting: Hero is draft, second card is 'a', older list is empty
    const layout = resolveFlashCards([card('a')], true, FOLLOW_LIVE);
    assert.equal(layout.hero.kind, 'draft');
    assert.equal(layout.secondCard?.id, 'a');
    assert.deepEqual(layout.older, []);
  });

  it('shows only one flash card when only 1 card exists and no draft', () => {
    const layout = resolveFlashCards([card('a')], false, FOLLOW_LIVE);
    assert.equal(layout.hero.kind === 'card' && layout.hero.card.id, 'a');
    assert.equal(layout.secondCard, null);
    assert.deepEqual(layout.older, []);
  });

  it('shows no cards when meeting has 0 cards and no draft', () => {
    const layout = resolveFlashCards([], false, FOLLOW_LIVE);
    assert.equal(layout.hero.kind, 'empty');
    assert.equal(layout.secondCard, null);
    assert.deepEqual(layout.older, []);
  });

  it('shows draft as hero and latest card as second card during new draft', () => {
    // 3 cards, drafting 4th: Hero is draft, second card is 'c', older list has ['b', 'a']
    const layout = resolveFlashCards(cards, true, FOLLOW_LIVE);
    assert.equal(layout.hero.kind, 'draft');
    assert.equal(layout.secondCard?.id, 'c');
    assert.deepEqual(layout.older.map((c) => c.id), ['b', 'a']);
  });

  it('handles pinned earlier card properly without duplication', () => {
    const sel = { selectedId: 'b', dismissedId: null };
    const layout = resolveFlashCards(cards, false, sel);
    assert.equal(layout.hero.kind === 'card' && layout.hero.card.id, 'b');
    assert.equal(layout.secondCard?.id, 'a');
    assert.deepEqual(layout.older, []);
  });

  it('dismissing the hero card puts cards into earlier list without second card', () => {
    const sel = { selectedId: null, dismissedId: 'c' };
    const layout = resolveFlashCards(cards, false, sel);
    assert.equal(layout.hero.kind, 'empty');
    assert.equal(layout.secondCard, null);
    assert.deepEqual(layout.older.map((c) => c.id), ['c', 'b', 'a']);
  });
});

describe('reading hold', () => {
  const at = (id: string, createdAt: number, words = 60): ConsultantCard => ({
    ...card(id),
    script: Array.from({ length: words }, () => 'word').join(' '),
    createdAt,
  });

  it('reading time scales with length, within bounds', () => {
    assert.equal(readingTimeMs({ gist: 'hi', script: '' }), 8_000);
    assert.equal(readingTimeMs({ gist: '', script: 'w '.repeat(90) }), 30_000);
    assert.equal(readingTimeMs({ gist: '', script: 'w '.repeat(1_000) }), 45_000);
  });

  it('a new question keeps a fresh card on screen; the draft waits behind "New answer"', () => {
    const cards = [at('a', 0), at('b', 100_000)];
    const sel = holdForReading(cards, FOLLOW_LIVE, 'question_detected', 105_000, false);
    assert.deepEqual(sel, { selectedId: 'b', dismissedId: null, held: true });
    const view = resolveHero(cards, true, sel!);
    assert.equal(view.slot.kind === 'card' && view.slot.card.id, 'b');
    assert.equal(view.newer, true);
    // One ⌥→ reaches the new answer.
    assert.deepEqual(stepSelection(cards, true, sel!, 1), FOLLOW_LIVE);
  });

  it('lets the draft through when the card is old, dismissed, browsing, or Answer now', () => {
    const cards = [at('a', 0), at('b', 100_000)];
    assert.equal(holdForReading(cards, FOLLOW_LIVE, 'question_detected', 200_000, false), null, 'already read');
    assert.deepEqual(holdForReading(cards, FOLLOW_LIVE, 'timer', 200_000, true), { selectedId: 'b', dismissedId: null, held: true }, 'hover holds');
    assert.equal(holdForReading(cards, FOLLOW_LIVE, 'manual', 101_000, true), null, 'you asked');
    assert.equal(holdForReading(cards, { selectedId: null, dismissedId: 'b' }, 'question_detected', 101_000, false), null);
    const browsing = { selectedId: 'a', dismissedId: null };
    assert.equal(holdForReading(cards, browsing, 'question_detected', 101_000, false), null);
    assert.equal(holdForReading([], FOLLOW_LIVE, 'question_detected', 0, false), null);
  });
});

describe('shortcuts', () => {
  const key = (code: string, mods: Partial<{ meta: boolean; ctrl: boolean; alt: boolean; shift: boolean }> = {}) => ({
    code,
    metaKey: Boolean(mods.meta),
    ctrlKey: Boolean(mods.ctrl),
    altKey: Boolean(mods.alt),
    shiftKey: Boolean(mods.shift),
  });

  it('matches on e.code, so ⌥C works although macOS types "ç"', () => {
    assert.equal(matchHotkey(key('Enter', { meta: true })), 'answerNow');
    assert.equal(matchHotkey(key('Enter', { ctrl: true })), 'answerNow');
    assert.equal(matchHotkey(key('KeyK', { meta: true })), 'focusWhisper');
    assert.equal(matchHotkey(key('KeyK', { alt: true })), 'runCoach');
    assert.equal(matchHotkey(key('KeyC', { alt: true })), 'copyCard');
    assert.equal(matchHotkey(key('KeyP', { alt: true })), 'togglePause');
    assert.equal(matchHotkey(key('KeyH', { alt: true })), 'toggleHud');
    assert.equal(matchHotkey(key('ArrowLeft', { alt: true })), 'prevCard');
    assert.equal(matchHotkey(key('ArrowUp', { alt: true })), 'scriptBigger');
    assert.equal(matchHotkey(key('Escape')), 'dismiss');
  });

  it('leaves Chrome and system combos alone', () => {
    assert.equal(matchHotkey(key('KeyH', { meta: true, shift: true })), null);
    assert.equal(matchHotkey(key('KeyC', { meta: true })), null);
    assert.equal(matchHotkey(key('KeyC')), null);
    assert.equal(matchHotkey(key('Enter')), null);
    assert.equal(matchHotkey(key('KeyC', { meta: true, alt: true })), null);
  });

  it('only ⌘ shortcuts fire while typing', () => {
    assert.equal(allowedWhileTyping('answerNow'), true);
    assert.equal(allowedWhileTyping('copyCard'), false);
    assert.equal(allowedWhileTyping('dismiss'), false);
    assert.equal(isTypingTarget({ tagName: 'TEXTAREA' }), true);
    assert.equal(isTypingTarget({ tagName: 'INPUT', type: 'text' }), true);
    assert.equal(isTypingTarget({ tagName: 'INPUT', type: 'checkbox' }), false);
    assert.equal(isTypingTarget({ tagName: 'DIV', isContentEditable: true }), true);
    assert.equal(isTypingTarget({ tagName: 'BUTTON' }), false);
    assert.equal(isTypingTarget(null), false);
  });
});

describe('markdown-lite', () => {
  it('parses bold anchors, italics and code', () => {
    assert.deepEqual(parseInline('Use **Sensitive Data Protection** at *ingestion* via `DLP`.'), [
      { t: 'text', v: 'Use ' },
      { t: 'strong', v: 'Sensitive Data Protection' },
      { t: 'text', v: ' at ' },
      { t: 'em', v: 'ingestion' },
      { t: 'text', v: ' via ' },
      { t: 'code', v: 'DLP' },
      { t: 'text', v: '.' },
    ]);
  });

  it('closes an unterminated ** while streaming instead of flashing markers', () => {
    assert.deepEqual(parseInline('We tokenize with **Sensitive Da'), [
      { t: 'text', v: 'We tokenize with ' },
      { t: 'strong', v: 'Sensitive Da' },
    ]);
    assert.deepEqual(parseInline('We tokenize with **'), [{ t: 'text', v: 'We tokenize with ' }]);
    assert.deepEqual(parseInline('2 * 3 * 4'), [{ t: 'text', v: '2 * 3 * 4' }], 'arithmetic is not italic');
  });

  it('groups paragraphs, lists and headings', () => {
    const blocks = parseRich('## Plan\nFirst line\nsecond line\n\n- one\n- **two**\n1. a\n2. b\n\nEnd.');
    assert.deepEqual(
      blocks.map((b) => b.t),
      ['h', 'p', 'ul', 'ol', 'p'],
    );
    const p = blocks[1];
    assert.equal(p.t === 'p' && p.lines.length, 2);
    const ul = blocks[2];
    assert.deepEqual(ul.t === 'ul' && ul.items[1], [{ t: 'strong', v: 'two' }]);
  });

  it('copies as plain text', () => {
    assert.equal(toPlainText('Say **this** and `that`.\n\n\n\nThen stop.'), 'Say this and that.\n\nThen stop.');
  });
});

describe('minutes download', () => {
  it('keeps the v3 document layout', () => {
    assert.equal(minutesDocument('# Minutes', '[10:00:00] You: hi'), '# Minutes\n\n---\n\n# Raw Meeting Transcript\n\n[10:00:00] You: hi\n');
  });

  it('keeps the v3 filename rule, with the local date', () => {
    const noon = new Date(2026, 8, 26, 12, 0, 0).getTime();
    assert.equal(minutesFilename('Q3 Data Platform: Review!', noon), 'Q3_Data_Platform__Review__2026-09-26.md');
    assert.equal(minutesFilename('', noon), 'Meeting_Minutes_2026-09-26.md');
    const lateEvening = new Date(2026, 8, 26, 23, 30, 0).getTime();
    assert.equal(minutesFilename('x', lateEvening), 'x_2026-09-26.md', 'not tomorrow (UTC)');
    assert.equal(transcriptFilename('PII / BigQuery', noon), 'PII___BigQuery_transcript_2026-09-26.md');
    assert.equal(safeFilePart('   ', 'fallback'), 'fallback');
  });
});

describe('splitter', () => {
  it('clamps like v3 (15–85)', () => {
    assert.equal(clampSplit(5), 15);
    assert.equal(clampSplit(95), 85);
    assert.equal(clampSplit(42.5), 42.5);
    assert.equal(clampSplit(Number.NaN), 50);
  });
});
