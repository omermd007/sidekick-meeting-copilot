import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AVAILABLE_MODELS, resolveModel } from '../types.ts';
import { buildChatBody, openRouterTextStream, resolveServerModel, toGeminiOpenAiBody } from '../lib/openrouter.ts';
import {
  PROMPT_CAPS,
  SCRIPT_MAX_WORDS,
  adviceSystemPrompt,
  adviceUserPrompt,
  chatContextBlock,
  chatSystemPrompt,
  coachSystemPrompt,
  coachUserPrompt,
  ledgerSystemPrompt,
  ledgerUserPrompt,
} from '../lib/prompts.ts';
import { arr, oneOf, str, tail } from '../lib/validate.ts';
import { safeErrorSummary } from '../lib/safeError.ts';
import { COACH_PROMPT_CAPS, coachSystemPrompt as directCoachSystemPrompt, coachUserPrompt as directCoachUserPrompt } from '../lib/coachPrompt.ts';
import { diagramPrompt, LIVE_DIAGRAM_HEADING, mergeDiagramIntoBriefing } from '../lib/diagramPrompt.ts';

test('per-model params: Gemini 3 → low effort, no temperature; Claude/GPT → 0.4, no reasoning', () => {
  const gemini = buildChatBody({ model: resolveModel('google/gemini-3.5-flash-lite'), messages: [], maxTokens: 1200, stream: true });
  assert.deepEqual(gemini.reasoning, { effort: 'low', exclude: true });
  assert.equal('temperature' in gemini, false);
  assert.equal(gemini.max_tokens, 1200);

  for (const id of ['anthropic/claude-sonnet-5.5', 'anthropic/claude-haiku-5.5', 'openai/gpt-4.1-mini']) {
    const b = buildChatBody({ model: resolveModel(id), messages: [], maxTokens: 1500, stream: false });
    assert.equal(b.temperature, 0.4, id);
    assert.equal('reasoning' in b, false, id);
  }

  const directGemini = toGeminiOpenAiBody(gemini);
  assert.equal(directGemini.model, 'gemini-3.5-flash-lite');
  assert.equal(directGemini.reasoning_effort, 'low');
  assert.equal('reasoning' in directGemini, false);
});

test('model allowlist: unknown ids fall back to the default (or DEFAULT_LLM_MODEL)', () => {
  delete process.env.DEFAULT_LLM_MODEL;
  assert.equal(AVAILABLE_MODELS[0].id, 'google/gemini-4-helium');
  assert.equal(AVAILABLE_MODELS[1].id, 'google/gemini-3.5-flash-lite');
  assert.equal(AVAILABLE_MODELS[2].id, 'google/gemini-3.8-flash');
  assert.equal(resolveServerModel('evil/model').id, 'google/gemini-4-helium');
  assert.equal(resolveServerModel('evil/model').billing, 'gemini');
  assert.equal(resolveServerModel(42).id, 'google/gemini-4-helium');
  assert.equal(resolveServerModel('openai/gpt-4.1-mini').id, 'openai/gpt-4.1-mini');
  assert.equal(resolveServerModel('openai/gpt-4.1-mini').billing, 'openrouter');
  assert.equal(resolveModel('google/gemini-4-neon').billing, 'gemini');
  process.env.DEFAULT_LLM_MODEL = 'google/gemini-3.9-ultra';
  const inferred = resolveServerModel('nope');
  assert.equal(inferred.id, 'google/gemini-3.9-ultra');
  assert.equal(inferred.billing, 'gemini');
  assert.equal(inferred.omitTemperature, true);
  delete process.env.DEFAULT_LLM_MODEL;
});

function sseStream(frames: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(c) {
      for (const f of frames) c.enqueue(enc.encode(f));
      c.close();
    },
  });
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const dec = new TextDecoder();
  let out = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return out;
    out += dec.decode(value, { stream: true });
  }
}

const delta = (content: string) => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;

test('SSE → text: content deltas only; comments, reasoning and [DONE] handled', async () => {
  const text = await readAll(
    openRouterTextStream(
      sseStream([
        ': OPENROUTER PROCESSING\n\n',
        `data: ${JSON.stringify({ choices: [{ delta: { reasoning: 'thinking…' } }] })}\n\n`,
        delta('GIST: Hi'),
        delta(' there'),
        'data: [DONE]\n\n',
        delta('IGNORED AFTER DONE'),
      ]),
    ),
  );
  assert.equal(text, 'GIST: Hi there');
});

test('SSE → text: frames split mid-JSON still decode', async () => {
  const frame = delta('split frame');
  const text = await readAll(openRouterTextStream(sseStream([frame.slice(0, 17), frame.slice(17), 'data: [DONE]\n\n'])));
  assert.equal(text, 'split frame');
});

test('SSE → text: an error frame errors the stream', async () => {
  const stream = openRouterTextStream(sseStream([delta('partial'), `data: ${JSON.stringify({ error: { message: 'boom' } })}\n\n`]));
  await assert.rejects(readAll(stream), /model stream failed/);
});

test('prompts: static system prompt, dynamic user prompt, new length cap, no client names', () => {
  const system = adviceSystemPrompt({ projectGoal: 'Goal X', projectMemory: 'Memory Y', briefing: 'Briefing Z' });
  assert.match(system, /Goal X/);
  assert.match(system, /Memory Y/);
  assert.match(system, /DOCUMENT BRIEFING[\s\S]*Briefing Z/);
  assert.match(system, new RegExp(`at most ${SCRIPT_MAX_WORDS} words`));
  assert.match(system, /GIST:[\s\S]*REPLYING_TO:[\s\S]*GROUNDING:[\s\S]*---/);
  assert.ok(!/ANTI-REPETITION/.test(system), 'anti-repetition lives in the user message');
  for (const name of ['Plane A', 'AWS scraper', 'Directory Customer ID']) {
    assert.ok(!system.includes(name), `client-specific text leaked: ${name}`);
  }

  const user = adviceUserPrompt({
    transcript: '[10:00:00] Speaker 1: How do we mask PII?',
    trigger: 'question_detected',
    askedBy: 'Speaker 1',
    recentCards: [{ gist: 'Use DLP' }, { gist: 'Tokenize', script: 'I would tokenize…' }],
    ledger: 'Current topic: PII',
  });
  assert.match(user, /MEETING LEDGER[\s\S]*Current topic: PII/);
  assert.match(user, /Card \[1\]: Use DLP/);
  assert.match(user, /Card \[2\]: Tokenize\nI would tokenize…/);
  assert.match(user, /Trigger Reason: Direct question detected in speech \(asked by Speaker 1\)/);

  const manual = adviceUserPrompt({ transcript: '', trigger: 'manual', recentCards: [] });
  assert.match(manual, /\[Meeting Session Started\]/);
  assert.match(manual, /Do NOT reply NO_ACTION_NEEDED/);

  // Room Sense: the system prompt carries the audience-calibration rule; a room
  // cue gets a per-kind brief that names the person and forbids silence.
  assert.match(system, /7\. AUDIENCE CALIBRATION \(outranks BLUF/);
  assert.match(system, /Never answer "give me some context" with this week's status/);
  const room = adviceUserPrompt({ transcript: 'T', trigger: 'room_signal', signalKind: 'newcomer', askedBy: 'Taylor', recentCards: [] });
  assert.match(room, /Trigger Reason: ROOM SIGNAL: Taylor just introduced themselves as new/);
  assert.match(room, /30-second level-set/);
  assert.match(room, /Do NOT reply NO_ACTION_NEEDED/);
  const roster = adviceUserPrompt({ transcript: 'T', trigger: 'room_signal', signalKind: 'roster_request', askedBy: 'Taylor', recentCards: [] });
  assert.match(roster, /each person \(or team\) → role → what they own/);
  const brief = adviceUserPrompt({ transcript: 'T', trigger: 'room_signal', signalKind: 'self_framing', askedBy: 'You', recentCards: [] });
  assert.match(brief, /The user just promised the room a quick brief/);
  const unknownKind = adviceUserPrompt({ transcript: 'T', trigger: 'room_signal', recentCards: [] });
  assert.match(unknownKind, /asked for context \/ background/, 'missing kind falls back to a context brief');

  // Room block: present in cards and chat when known, absent otherwise; ledger prompt teaches room + coach.
  const withRoom = adviceUserPrompt({ transcript: 'T', trigger: 'timer', recentCards: [], room: 'In the room:\n- Speaker 1 = Taylor [NEW TODAY]' });
  assert.match(withRoom, /WHO IS IN THE ROOM[\s\S]*Speaker 1 = Taylor \[NEW TODAY\][\s\S]*LIVE MEETING TRANSCRIPT BUFFER/);
  assert.ok(!adviceUserPrompt({ transcript: 'T', trigger: 'timer', recentCards: [], room: '' }).includes('WHO IS IN THE ROOM'));
  const coachCard = adviceUserPrompt({ transcript: 'T', trigger: 'room_signal', signalKind: 'coach_nudge', askedBy: 'You', recentCards: [] });
  assert.match(coachCard, /wants to act on the coach note quoted in the ROOM SIGNAL line/);
  assert.match(chatSystemPrompt({ projectGoal: 'G', projectMemory: '', transcript: 'T', room: 'In the room:\n- X' }), /WHO IS IN THE ROOM[\s\S]*- X[\s\S]*LIVE MEETING TRANSCRIPT CONTEXT/);
  const ledgerSys = ledgerSystemPrompt('Goal', '- Jordan Lee: Platform admin');
  assert.match(ledgerSys, /room\.participants/);
  assert.match(ledgerSys, /room\.newcomersUnframed/);
  assert.ok(!ledgerSys.includes('COACH ('), 'ledger pass no longer generates unsolicited coach notes');
  assert.match(ledgerSys, /KNOWN STAKEHOLDERS[\s\S]*Jordan Lee: Platform admin/);
  assert.ok(!ledgerSystemPrompt('Goal').includes('KNOWN STAKEHOLDERS'));

  // Deliberate Coach prompt (Gemini 4 Carbon + claim/quota verification).
  const coachSys = coachSystemPrompt({ projectGoal: 'Goal C', projectMemory: 'Mem C', briefing: 'Brief C', ledger: 'Led C', room: 'Room C' });
  assert.match(coachSys, /### Claim & Quota Check/);
  assert.match(coachSys, /### Read of the Room/);
  assert.match(coachSys, /### Say or Ask Next/);
  assert.match(coachSys, /INTERNAL STAYS INTERNAL/);
  assert.match(coachUserPrompt('[10:00] You: 50 data stores per GE app', 'Verify my 50 data store claim'), /SPECIFIC COACH REQUEST[\s\S]*Verify my 50 data store claim/);
  assert.equal(resolveModel('google/gemini-4-carbon').billing, 'gemini');
  assert.equal(resolveModel('google/gemini-4-carbon').omitTemperature, true);
  // "new" is narrow: a team new to a technology, or someone missing one item, is not a newcomer; recurring syncs default to core.
  assert.match(ledgerSys, /status "new" has a narrow meaning: THIS PERSON is attending THIS effort/);
  assert.match(ledgerSys, /It is NOT "new" when: a team or company is new to a tool or topic/);
  assert.match(ledgerSys, /Recurring meetings:[\s\S]*default everyone to "core"/);
  assert.match(ledgerSys, /Never true when no participant is "new"/);
  assert.match(ledgerUserPrompt('{}', 'T', "USER OVERRIDE: everyone has context."), /---\n\nUSER OVERRIDE: everyone has context\.\n\nReturn the updated ledger JSON only\./);
  assert.ok(!ledgerUserPrompt('{}', 'T').includes('OVERRIDE'));

  // Layer contract: precedence stated once; focus is a labelled block, not "reference only".
  assert.match(system, /HOW THESE INSTRUCTIONS FIT TOGETHER:[\s\S]*rules in this system prompt govern HOW you write/);
  assert.match(system, /MEETING FOCUS \(today's agenda, who is in the room, topic pool, locked topics\):\n---\nGoal X\n---/);
  assert.ok(!system.includes('Reference only'));
  assert.match(system, /8\. SPOKEN-TEXT HYGIENE[\s\S]*No em dashes anywhere in the script/);
  assert.match(system, /9\. INTERNAL NOTES NEVER LEAVE THE ROOM[\s\S]*\[INTERNAL\]/);
  assert.ok(!system.includes('Gemini 3.6 Flash (High-throughput'), 'no hard-coded model tier');
  assert.match(chatSystemPrompt({ projectGoal: 'G', projectMemory: '', transcript: 'T' }), /7\. \*\*INTERNAL STAYS INTERNAL/);

  // Scaffolding never shows the model an em dash (your rule: none in spoken text; models mirror punctuation).
  for (const [name, text] of [
    ['system', adviceSystemPrompt({ projectGoal: '', projectMemory: '', briefing: '' })],
    ['user', adviceUserPrompt({ transcript: 'T', trigger: 'room_signal', signalKind: 'newcomer', askedBy: 'X', recentCards: [{ gist: 'g', script: 's' }], ledger: 'L', room: 'R', elapsedMin: 3 })],
    ['chat', chatSystemPrompt({ projectGoal: 'G', projectMemory: '', transcript: 'T', ledger: 'L', room: 'R' })],
    ['coachSystem', coachSystemPrompt({ projectGoal: 'G', projectMemory: 'M', briefing: 'B', ledger: 'L', room: 'R' })],
    ['coachUser', coachUserPrompt('T', 'F')],
    ['ledger', ledgerSystemPrompt('G', 'M')],
  ] as const) {
    assert.ok(!text.includes('—'), `em dash in ${name} prompt scaffolding`);
  }

  // Elapsed time: present, phase-tagged early, absent when unknown; the per-request block is a short reminder now.
  assert.match(adviceUserPrompt({ transcript: 'T', trigger: 'timer', recentCards: [], elapsedMin: 3.4 }), /^Meeting elapsed: 3 min \(opening: stay light unless asked\)\n/);
  assert.match(adviceUserPrompt({ transcript: 'T', trigger: 'timer', recentCards: [], elapsedMin: 7 }), /^Meeting elapsed: 7 min \(early\)\n/);
  assert.match(adviceUserPrompt({ transcript: 'T', trigger: 'timer', recentCards: [], elapsedMin: 22 }), /^Meeting elapsed: 22 min\n/);
  assert.ok(!adviceUserPrompt({ transcript: 'T', trigger: 'timer', recentCards: [] }).includes('Meeting elapsed'));
  assert.ok(!adviceUserPrompt({ transcript: 'T', trigger: 'timer', recentCards: [] }).includes('ZERO PREAMBLE'), 'rules live in the system prompt, not per request');

  // Caps: a 6k meeting focus survives whole.
  assert.ok(PROMPT_CAPS.goal >= 8_000);
  assert.ok(PROMPT_CAPS.ledgerMemory >= 12_000);

  const chat = chatSystemPrompt({ projectGoal: 'G', projectMemory: '', transcript: 'T', ledger: 'L' });
  assert.match(chat, /MEETING LEDGER[\s\S]*L/);
  assert.match(chat, /LIVE MEETING TRANSCRIPT CONTEXT[\s\S]*T/);

  // Static cacheable chatSystemPrompt omits dynamic transcript/ledger/room when caller splits them via chatContextBlock.
  const staticChat = chatSystemPrompt({ projectGoal: 'G', projectMemory: 'Mem', hotContext: 'Hot pack text' });
  assert.ok(!staticChat.includes('LIVE MEETING TRANSCRIPT CONTEXT'));
  assert.match(staticChat, /ACCOUNT HOT PACK[\s\S]*Hot pack text/);
  assert.match(staticChat, /\*\*Context:\*\*/);
  assert.match(staticChat, /\*\*Watch:\*\*/);
  assert.ok(!staticChat.includes('—'), 'no em dash in static chat prompt');

  const dynChat = chatContextBlock({ transcript: 'Live line', ledger: 'Led 1', room: 'In the room: A', coldContext: 'Snippet 1' });
  assert.match(dynChat, /MEETING LEDGER[\s\S]*Led 1/);
  assert.match(dynChat, /RETRIEVED ACCOUNT ARCHIVE SNIPPETS[\s\S]*Snippet 1/);
  assert.match(dynChat, /LIVE MEETING TRANSCRIPT CONTEXT[\s\S]*Live line/);
  assert.ok(!dynChat.includes('—'), 'no em dash in dynamic chat block');
});

test('validators coerce and cap untrusted input', () => {
  assert.equal(str(5, 10), '');
  assert.equal(str('abcdef', 3), 'abc');
  assert.equal(tail('abcdef', 4), '…def');
  assert.equal(oneOf('manual', ['timer', 'manual'] as const, 'timer'), 'manual');
  assert.equal(oneOf('drop table', ['timer', 'manual'] as const, 'timer'), 'timer');
  assert.deepEqual(arr([1, 2, 3], 2), [2, 3]);
  assert.deepEqual(arr('x', 2), []);
});

test('coachPrompt module is self-contained and safeErrorSummary redacts secrets', () => {
  assert.equal(directCoachSystemPrompt({ projectGoal: 'G', projectMemory: 'M' }), coachSystemPrompt({ projectGoal: 'G', projectMemory: 'M' }));
  assert.equal(directCoachUserPrompt('T', 'F'), coachUserPrompt('T', 'F'));
  assert.deepEqual(COACH_PROMPT_CAPS, {
    goal: PROMPT_CAPS.goal,
    memory: PROMPT_CAPS.memory,
    hotContext: PROMPT_CAPS.hotContext,
    coldContext: PROMPT_CAPS.coldContext,
    briefing: PROMPT_CAPS.briefing,
    ledger: PROMPT_CAPS.ledger,
    room: PROMPT_CAPS.room,
  });

  const leaked = new TypeError('Failed with Bearer secret-token-123 and key=AIzaSyAbCdEfGhIjKlMnOp123456 and sk-proj1234567890abcdef');
  const summary = safeErrorSummary(leaked);
  assert.match(summary, /^TypeError:/);
  assert.ok(!summary.includes('secret-token-123'));
  assert.ok(!summary.includes('AIzaSy'));
  assert.ok(!summary.includes('sk-proj'));
  assert.match(summary, /\[REDACTED\]/);
});

test('diagramPrompt has zero em dashes and mergeDiagramIntoBriefing preserves head + newest screenshots', () => {
  const dp = diagramPrompt({ projectGoal: 'VPC review', transcriptTail: '[10:00] Speaker 1: See slide 4', note: 'Check PSC path' });
  assert.ok(!dp.includes('—'), 'no em dashes in diagramPrompt');
  assert.match(dp, /VPC review/);
  assert.match(dp, /Check PSC path/);

  const base = `Initial SOW briefing.\n${'A'.repeat(5_500)}`;
  const first = mergeDiagramIntoBriefing(base, {
    sources: ['arch-v1.png'],
    timeLabel: '10:50 AM',
    note: 'v1 topology',
    analysis: '**What is shown:** Shared VPC v1.\n' + 'B'.repeat(3_500),
  });
  assert.ok(first.includes('Initial SOW briefing.'));
  assert.ok(first.includes(LIVE_DIAGRAM_HEADING));
  assert.ok(first.includes('arch-v1.png (v1 topology)'));

  const second = mergeDiagramIntoBriefing(first, {
    sources: ['arch-v2.png'],
    timeLabel: '10:55 AM',
    analysis: '**What is shown:** Updated PSC attachment.\n' + 'C'.repeat(3_500),
  });
  assert.ok(second.length <= 11_500, 'merged briefing stays inside the 12k route cap');
  assert.ok(second.includes('Initial SOW briefing.'), 'initial briefing head preserved');
  assert.ok(second.includes('arch-v2.png'), 'newest mid-call screenshot always retained');
});
