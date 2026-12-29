import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_KEYTERMS, mergeKeyterms, parseKeytermInput, suggestKeyterms } from '../lib/keyterms.ts';
import { EMPTY_LEDGER, LEDGER_CAPS, LEDGER_JSON_SCHEMA, applyRoomOverride, isLedgerEmpty, renderLedger, renderRoom, roomOverrideHint, suggestedNames, validateLedger } from '../lib/ledger.ts';

const MEMORY = `# Project Memory: Cloud Data Modernization
## Architecture & Stack
- Primary Cloud: Google Cloud Platform (GCP)
- Core Services: BigQuery, Dataflow, Cloud Storage, Dataplex, Pub/Sub, Cloud Composer
- Legacy Source: On-prem Teradata & Oracle Data Warehouse
- Security/Governance: VPC Service Controls, Cloud KMS, IAM least-privilege
- Phase 3: BI Dashboard migration from legacy Cognos to Looker Studio
- Hard deadline for Teradata contract renewal: Q4
- Strict PII masking required before data enters BigQuery analytics layer. I agree.`;

test('suggestKeyterms finds acronyms, CamelCase and mid-sentence names', () => {
  const terms = suggestKeyterms(MEMORY);
  for (const t of ['GCP', 'BigQuery', 'PII', 'VPC', 'KMS', 'IAM', 'Cognos', 'Looker']) {
    assert.ok(terms.includes(t), `missing ${t}: ${terms.join(', ')}`);
  }
  for (const t of ['I', 'Q4', 'Phase', 'Project']) assert.ok(!terms.includes(t), `unexpected ${t}`);
  assert.ok(terms.indexOf('BigQuery') < terms.indexOf('Cognos'), 'strong terms rank first');
});

test('mergeKeyterms dedupes case-insensitively, drops oversize, caps at 50', () => {
  assert.deepEqual(mergeKeyterms(['BigQuery', 'Priya'], ['bigquery', ' Dataplex  ', '']), ['BigQuery', 'Priya', 'Dataplex']);
  assert.deepEqual(mergeKeyterms(['x'.repeat(41), 'ok']), ['ok']);
  const many = Array.from({ length: 80 }, (_, i) => `term${i}`);
  assert.equal(mergeKeyterms(many).length, MAX_KEYTERMS);
  assert.deepEqual(mergeKeyterms(undefined, ['a']), ['a']);
});

test('parseKeytermInput splits on commas, semicolons and newlines', () => {
  assert.deepEqual(parseKeytermInput('BigQuery, Dataplex;Priya\n\n Jordan '), ['BigQuery', 'Dataplex', 'Priya', 'Jordan']);
});

test('validateLedger accepts well-formed output and normalizes optionals', () => {
  const l = validateLedger({
    currentTopic: '  PII masking ',
    closedTopics: ['Ingestion design'],
    decisions: [{ text: 'Use Dataflow for ingestion', by: '' }, 'Pilot with 3 tables'],
    actionItems: [{ owner: 'Priya', task: 'Send the SOW', due: 'Friday' }, { owner: '', task: 'Book workshop', due: '' }],
    openQuestions: [{ text: 'Who owns DLP?', askedBy: 'Sam' }],
  });
  assert.ok(l);
  assert.equal(l.currentTopic, 'PII masking');
  assert.deepEqual(l.decisions, [{ text: 'Use Dataflow for ingestion' }, { text: 'Pilot with 3 tables' }]);
  assert.deepEqual(l.actionItems[1], { owner: 'Unassigned', task: 'Book workshop' });
  assert.deepEqual(l.openQuestions, [{ text: 'Who owns DLP?', askedBy: 'Sam' }]);
});

test('validateLedger rejects garbage', () => {
  assert.equal(validateLedger(null), null);
  assert.equal(validateLedger('text'), null);
  assert.equal(validateLedger([]), null);
  assert.equal(validateLedger({ error: 'rate limited' }), null);
  assert.equal(validateLedger({ currentTopic: 3 }), null);
  assert.equal(validateLedger({ decisions: 'not an array' }), null);
});

test('validateLedger dedupes (keeps latest wording) and caps lists', () => {
  const l = validateLedger({
    currentTopic: '',
    closedTopics: Array.from({ length: 30 }, (_, i) => `topic ${i}`),
    decisions: [{ text: 'Use BigQuery editions', by: 'A' }, { text: 'use bigquery editions!', by: 'B' }],
    actionItems: [],
    openQuestions: [],
  });
  assert.ok(l);
  assert.equal(l.closedTopics.length, LEDGER_CAPS.closedTopics);
  assert.equal(l.closedTopics.at(-1), 'topic 29');
  assert.deepEqual(l.decisions, [{ text: 'use bigquery editions!', by: 'B' }]);
});

test('renderLedger is compact and empty for an empty ledger', () => {
  assert.equal(renderLedger(EMPTY_LEDGER), '');
  assert.equal(isLedgerEmpty(EMPTY_LEDGER), true);
  const text = renderLedger({
    currentTopic: 'Cutover',
    closedTopics: ['Ingestion'],
    decisions: [{ text: 'Go with Dataflow', by: 'Priya' }],
    actionItems: [{ owner: 'Omer', task: 'Draft the plan', due: 'Mon' }],
    openQuestions: [{ text: 'DLP owner?' }],
  });
  assert.match(text, /Current topic: Cutover/);
  assert.match(text, /Closed topics \(settled, do not revisit\): Ingestion/);
  assert.match(text, /- Go with Dataflow \(Priya\)/);
  assert.match(text, /- Omer: Draft the plan \(due Mon\)/);
  assert.match(text, /- DLP owner\?/);
});

test('ledger summary: validated, clamped, rendered first, optional for old logs', () => {
  const l = validateLedger({
    summary: '  Client wants PII masked before BigQuery; Sam worried about Dataflow cost (~$4k/mo). ',
    currentTopic: 'Cutover',
    closedTopics: [],
    decisions: [],
    actionItems: [],
    openQuestions: [],
  });
  assert.ok(l);
  assert.equal(l.summary, 'Client wants PII masked before BigQuery; Sam worried about Dataflow cost (~$4k/mo).');
  const text = renderLedger(l);
  assert.ok(text.startsWith('Meeting so far: Client wants PII'), 'summary leads so prompt caps never cut it');

  // Pre-summary ledgers (restored sessions) still validate, with no summary key.
  const old = validateLedger({ currentTopic: 'x', closedTopics: [], decisions: [], actionItems: [], openQuestions: [] });
  assert.ok(old);
  assert.equal('summary' in old, false);
  assert.equal(validateLedger({ ...old, summary: '' })?.summary, undefined, 'blank summary dropped');

  assert.equal(validateLedger({ currentTopic: 'x', summary: 42 }), null);
  const long = validateLedger({ currentTopic: 'x', summary: 'word '.repeat(2_000) });
  assert.ok(long?.summary && long.summary.length <= LEDGER_CAPS.summary);

  // A summary alone makes the ledger non-empty.
  assert.equal(isLedgerEmpty({ ...EMPTY_LEDGER, summary: 'Intro call.' }), false);
  assert.equal(renderLedger({ ...EMPTY_LEDGER, summary: 'Intro call.' }), 'Meeting so far: Intro call.');
});

// ─── Room Sense: room + coach in the ledger ───────────────────────────────────

test('validateLedger: room and coach are validated, capped and dropped when empty', () => {
  const l = validateLedger({
    currentTopic: 'x',
    room: {
      participants: [
        { label: 'Speaker 1', name: 'Taylor', role: 'DevOps manager', org: 'Globex', status: 'new', needs: 'docs' },
        { label: 'Speaker 1', name: 'Taylor B.', status: 'new' }, // dupe label → latest wording wins
        { label: 'Speaker 2', status: 'weird' }, // unknown status → core
        { label: '', name: 'ghost' }, // no label → dropped
        { label: 'You', name: 'Omer', status: 'core', needs: '' },
      ],
      newcomersUnframed: true,
      pendingAsks: [{ text: 'Give some context', by: 'Speaker 1' }, 'send the agenda', { text: '', by: 'x' }],
      dynamics: 'mostly new audience',
    },
    coach: { note: 'Land the point.', severity: 'nudge' },
  });
  assert.ok(l?.room);
  assert.deepEqual(
    l!.room!.participants.map((p) => [p.label, p.name, p.status]),
    [
      ['Speaker 1', 'Taylor B.', 'new'],
      ['Speaker 2', undefined, 'core'],
      ['You', 'Omer', 'core'],
    ],
  );
  assert.equal('needs' in l!.room!.participants[2], false, 'blank optionals dropped');
  assert.equal(l!.room!.newcomersUnframed, true);
  assert.deepEqual(l!.room!.pendingAsks, [
    { text: 'Give some context', by: 'Speaker 1' },
    { text: 'send the agenda', by: '' },
  ]);
  assert.deepEqual(l!.coach, { note: 'Land the point.', severity: 'nudge' });

  // newcomersUnframed cannot be true without a "new" participant.
  const framed = validateLedger({ currentTopic: 'x', room: { participants: [{ label: 'Speaker 1', status: 'core' }], newcomersUnframed: true, pendingAsks: [], dynamics: '' } });
  assert.equal(framed?.room?.newcomersUnframed, false);

  // Empty room / blank coach → keys absent (old-log shape preserved).
  const empty = validateLedger({ currentTopic: 'x', room: { participants: [], newcomersUnframed: false, pendingAsks: [], dynamics: '' }, coach: { note: '', severity: '' } });
  assert.equal('room' in empty!, false);
  assert.equal('coach' in empty!, false);
  assert.equal(validateLedger({ currentTopic: 'x', coach: { note: 'hi', severity: 'bogus' } })?.coach?.severity, 'info');

  // Caps.
  const many = validateLedger({
    currentTopic: 'x',
    room: { participants: Array.from({ length: 30 }, (_, i) => ({ label: `Speaker ${i}`, status: 'core' })), newcomersUnframed: false, pendingAsks: Array.from({ length: 10 }, (_, i) => ({ text: `ask ${i}`, by: '' })), dynamics: '' },
  });
  assert.equal(many!.room!.participants.length, LEDGER_CAPS.participants);
  assert.equal(many!.room!.pendingAsks.length, LEDGER_CAPS.pendingAsks);
});

test('renderRoom is the audience block; renderLedger stays content-only; a room alone makes the ledger non-empty', () => {
  const l = validateLedger({
    currentTopic: '',
    room: {
      participants: [
        { label: 'You', name: 'Omer', status: 'core' },
        { label: 'Speaker 1', name: 'Taylor', role: 'DevOps manager', org: 'Globex', status: 'new', needs: 'context' },
        { label: 'Speaker 3', status: 'returning' },
      ],
      newcomersUnframed: true,
      pendingAsks: [{ text: 'Give some context', by: 'Speaker 1' }],
      dynamics: 'mostly new audience',
    },
    coach: { note: 'Land the point.', severity: 'info' },
  })!;
  assert.equal(isLedgerEmpty(l), false);
  assert.equal(renderLedger(l), '', 'no content fields → content render is empty');
  assert.equal(
    renderRoom(l),
    [
      'In the room:',
      '- You = Omer',
      '- Speaker 1 = Taylor (DevOps manager, Globex) [NEW TODAY]; needs: context',
      '- Speaker 3 [returning]',
      'NEWCOMERS PRESENT AND NOT YET FRAMED: the project has not been explained to them in plain terms.',
      'Unanswered asks to You:',
      '- "Give some context" (Speaker 1)',
      'Dynamics: mostly new audience',
      'Coach note to You: Land the point.',
    ].join('\n'),
  );
  assert.equal(renderRoom(EMPTY_LEDGER), '');
  assert.equal(isLedgerEmpty({ ...EMPTY_LEDGER, coach: { note: 'x', severity: 'info' } }), false);
});

test('suggestedNames: only default labels without a rename, never You, keyed by speakerKey', () => {
  const room = validateLedger({
    currentTopic: 'x',
    room: {
      participants: [
        { label: 'You', name: 'Omer', status: 'core' },
        { label: 'Speaker 1', name: 'Taylor', status: 'new' },
        { label: 'Speaker 2', name: 'Jayson', status: 'core' },
        { label: 'Speaker 3', status: 'core' },
        { label: 'speaker 4', name: 'Alex', status: 'new' }, // case-insensitive label match
      ],
      newcomersUnframed: false,
      pendingAsks: [],
      dynamics: '',
    },
  })!.room;
  const seg = (speakerKey: string, id: string) => ({ id, channel: speakerKey === 'you' ? ('you' as const) : ('them' as const), speakerKey, text: 'hi', startMs: 0, endMs: 1, confidence: 1 });
  const segments = [seg('you', 'a'), seg('them:0', 'b'), seg('them:1', 'c'), seg('them:2', 'd'), seg('them:3', 'e'), seg('them:0', 'f')];
  assert.deepEqual(suggestedNames(room, {}, segments), { 'them:0': 'Taylor', 'them:1': 'Jayson', 'them:3': 'Alex' });
  assert.deepEqual(suggestedNames(room, { 'them:0': 'Taylor Brooks' }, segments), { 'them:1': 'Jayson', 'them:3': 'Alex' }, 'already renamed → no suggestion');
  assert.deepEqual(suggestedNames(undefined, {}, segments), {});
});

test('LEDGER_JSON_SCHEMA requires room with closed enums and omits unsolicited coach notes', () => {
  assert.ok(LEDGER_JSON_SCHEMA.required.includes('room'));
  assert.equal('coach' in LEDGER_JSON_SCHEMA.properties, false, 'coach is deliberate (/api/coach), never passive');
  const status = LEDGER_JSON_SCHEMA.properties.room.properties.participants.items.properties.status as { enum?: string[] };
  assert.deepEqual(status.enum, ['core', 'returning', 'new']);
});

test('applyRoomOverride: known labels become core; unframed survives only for a genuinely new label', () => {
  const base = validateLedger({
    currentTopic: 'x',
    room: {
      participants: [
        { label: 'You', status: 'core' },
        { label: 'Speaker 5', status: 'new' },
        { label: 'Speaker 1', status: 'core' },
      ],
      newcomersUnframed: true,
      pendingAsks: [],
      dynamics: '',
    },
  })!;
  const override = { at: 1, labels: ['You', 'speaker 5', 'Speaker 1'] };
  const clamped = applyRoomOverride(base, override);
  assert.equal(clamped.room?.participants[1].status, 'core', 'case-insensitive label match');
  assert.equal(clamped.room?.newcomersUnframed, false);
  assert.equal(applyRoomOverride(base, null), base, 'no override → untouched');
  assert.equal(applyRoomOverride({ ...base, room: undefined }, override).room, undefined);

  const later = validateLedger({
    currentTopic: 'x',
    room: { participants: [...base.room!.participants, { label: 'Speaker 7', status: 'new' }], newcomersUnframed: true, pendingAsks: [], dynamics: '' },
  })!;
  const stillNew = applyRoomOverride(later, override);
  assert.equal(stillNew.room?.participants.find((p) => p.label === 'Speaker 7')?.status, 'new');
  assert.equal(stillNew.room?.newcomersUnframed, true);

  assert.match(roomOverrideHint(override), /^USER OVERRIDE: the user confirmed that You, speaker 5, Speaker 1 all have full context/);
  assert.match(roomOverrideHint({ at: 1, labels: [] }), /everyone present all have full context/);
  assert.equal(roomOverrideHint(null), '');
  assert.ok(!roomOverrideHint(override).includes('—'));
});
