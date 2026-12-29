import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { nameFor } from '../lib/callNames/attribute.ts';
import { readCall } from '../lib/callNames/parse.ts';
import { createLiveSession } from '../lib/live/session.ts';
import { matchProjectProfile } from '../lib/profileMatch.ts';
import { TextSmoother } from '../lib/smoothText.ts';
import { speakerColorFor, speakerOrder } from '../lib/speakerColors.ts';
import { keepMatchIndex, splitHighlightSegments, stepMatchIndex, transcriptMatches } from '../lib/transcriptFind.ts';
import { attendeeKeyterms, companyOfEmail, spellingHint } from '../lib/vocab.ts';

describe('Yogurt-inspired UX & callNames upgrades', () => {
  it('TextSmoother drains bursts smoothly without splitting emoji surrogate pairs', () => {
    const s = new TextSmoother('Hello 👋 world', true, 100);
    assert.equal(s.shown, '');
    s.update('Hello 👋 world', true, 100);
    s.tick(135);
    assert.ok(s.shown.length > 0 && s.shown.length < 'Hello 👋 world'.length);
    // Advance past 250 ms drain cap → fully settled
    s.tick(400);
    assert.equal(s.shown, 'Hello 👋 world');
    assert.equal(s.settled, true);
    // Non-live snaps immediately
    s.update('Final text', false, 500);
    assert.equal(s.shown, 'Final text');
  });

  it('transcriptFind matches case-insensitively, escapes regex chars, and reconstructs safely', () => {
    const blocks = [
      { id: 'b1', text: 'BigQuery (VPC-SC) cost cap is $500.' },
      { id: 'b2', text: 'Another vpc-sc check on bigquery.' },
    ];
    const hits = transcriptMatches(blocks, '(vpc-sc)');
    assert.equal(hits.length, 1);
    assert.equal(hits[0]!.blockId, 'b1');

    const bqHits = transcriptMatches(blocks, 'bigquery');
    assert.equal(bqHits.length, 2);
    assert.equal(stepMatchIndex(0, -1, 2), 1);
    assert.equal(keepMatchIndex(bqHits, bqHits[1]!), 1);

    const parts = splitHighlightSegments(blocks[0]!.text, [{ start: 0, end: 8, globalIndex: 0 }]);
    assert.equal(parts.map((p) => p.text).join(''), blocks[0]!.text);
    assert.equal(parts[0]!.matched, true);
  });

  it('speakerColors assigns deterministic distinct colors and leaves You uncolored', () => {
    const order = speakerOrder([], ['you', 'them:0', 'them:1', 'them:0']);
    assert.deepEqual(order, ['them:0', 'them:1']);
    assert.equal(speakerColorFor('you', order), null);
    assert.notEqual(speakerColorFor('them:0', order)?.name, speakerColorFor('them:1', order)?.name);
  });

  it('vocab extracts work company names and builds spelling hints', () => {
    assert.equal(companyOfEmail('priya@globex.com'), 'Globex');
    assert.equal(companyOfEmail('someone@gmail.com'), null);
    const terms = attendeeKeyterms([{ name: 'Priya Sharma', email: 'priya@globex.com' }]);
    assert.deepEqual(terms, ['Priya Sharma', 'Globex']);
    assert.ok(spellingHint([{ name: 'Priya Sharma', email: 'priya@globex.com' }], ['Dataplex']).includes('Dataplex'));
  });

  it('callNames parses Zoom tiles and attributes remote speakers conservatively', () => {
    const reading = readCall('zoom', [
      {
        title: 'Zoom Meeting',
        tree: {
          r: 'AXWindow',
          k: [
            { r: 'AXTabGroup', d: 'Omer Mohammed (me), Computer audio unmuted' },
            { r: 'AXTabGroup', d: 'Priya Sharma, Computer audio unmuted, Active speaker' },
            { r: 'AXTabGroup', d: 'Marcus Chen, Computer audio muted' },
          ],
        },
      },
    ]);
    assert.deepEqual(reading.speaking, ['Priya Sharma']);
    assert.equal(reading.participants.length, 3);

    const who = nameFor(
      { startMs: 1_000, endMs: 2_500 },
      [{ ms: 1_000, speaking: ['Priya Sharma'], participants: reading.participants, me: 'Omer Mohammed', ok: true }],
      { myNames: ['Omer Mohammed', 'Omer'] },
    );
    assert.equal(who, 'Priya Sharma');

    // 1-on-1 call names the only remote participant even without active-speaker marker
    const oneOnOne = nameFor(
      { startMs: 1_000, endMs: 2_000 },
      [{ ms: 1_000, speaking: [], participants: ['You', 'Priya Sharma'], me: 'You', ok: true }],
    );
    assert.equal(oneOnOne, 'Priya Sharma');
  });

  it('LiveSession persists scratchpad notes into notesPayload and auto-names speakers without overriding manual renames', () => {
    const session = createLiveSession({
      config: {
        sessionId: 'test-sess',
        projectName: 'Globex',
        projectGoal: 'Discuss BigQuery',
        projectMemory: '',
        keyterms: ['Dataplex'],
        attendees: [{ name: 'Priya Sharma', email: 'priya@contoso.example.com' }],
        selectedModel: 'google/gemini-3.5-flash-lite',
      },
      source: 'live',
      heartbeatMs: 0,
    });
    session.setScratchpad('- Confirm Q4 cutover');
    const payload = session.notesPayload();
    assert.equal(payload.scratchpadNotes, '- Confirm Q4 cutover');
    assert.ok(payload.spelling.includes('Priya Sharma'));

    session.autoNameSpeaker('them:0', 'Priya Sharma');
    assert.equal(session.stores.names.get()['them:0'], 'Priya Sharma');

    session.renameSpeaker('them:0', 'Priya S.');
    session.autoNameSpeaker('them:0', 'Someone Else');
    assert.equal(session.stores.names.get()['them:0'], 'Priya S.');
    session.dispose();
  });

  it('matchProjectProfile pairs meeting brief project slugs with saved Custom Profiles by token', () => {
    const profiles = [
      { id: 'p1', name: 'Globex Cloud & AI Resident Architect', projectGoal: '', projectMemory: 'Globex mem', updatedAt: '' },
      { id: 'p2', name: 'Acme Agentic AI', projectGoal: '', projectMemory: 'Acme mem', updatedAt: '' },
    ];
    assert.equal(matchProjectProfile({ projectName: 'globex-data', title: 'Weekly Sync' }, profiles)?.id, 'p1');
    assert.equal(matchProjectProfile({ projectName: 'acme-ai', title: 'Dev Huddle' }, profiles)?.id, 'p2');
    assert.equal(matchProjectProfile({ projectName: 'pso-internal', title: 'Monthly' }, profiles), null);
  });
});
