// Audience signals: the "read the room" cues that are not questions, so the
// question detector never sees them — yet each one is a moment where the user should
// shift register. Pure functions; wired in lib/live/triggerEngine.ts.
//
//   newcomer         "this is my first call", "just got brought in", "playing catch up"
//   context_request  "give us some context", "any documentation?", "what's expected on our side"
//   lost             "pardon my ignorance", "I'm not following", "they're like, what?"
//   roster_request   "overview of everybody on the call", "who do we go to for…"
//   self_framing     (You) "let me give you a thirty-second brief", "for those who are new…"
//
// Mined from real customer working sessions, where 8 of 9 such moments
// passed in silence. Kept deliberately narrow: a false positive costs a card
// nobody needed; a miss costs ten minutes of a lost audience.
import type { Channel, RoomSignalKind } from '../types.ts';
import { splitSentences } from './text.ts';

export interface AudienceSignal {
  kind: RoomSignalKind;
  /** The sentence that matched (quoted back in the prompt and the card). */
  quote: string;
}

// Sentence-level patterns. `F` = up to ~24 chars of filler ("like,", "you know,", "kinda").
const F = String.raw`[^.?!]{0,24}?`;

const NEWCOMER: RegExp[] = [
  /\b(?:this is|it's|it is|that's) (?:my|our) first (?:call|meeting|session|sync|time)\b/i,
  /\bfirst (?:call|meeting|session|sync) (?:that )?(?:i|we)(?:'ve| have)? (?:joined|been on|attended|sat in)\b/i,
  /\b(?:was|got|been|being|just) brought in\b/i,
  /\bjust (?:joined|got added|been added|got pulled in|been pulled in|got looped in|been looped in)\b/i,
  /\bnew to (?:this|all (?:of )?this|the (?:project|team|initiative|program|engagement|effort|account|workstream|work stream))\b/i,
  /\b(?:i'm|i am|we're|we are) (?:kinda |kind of |pretty |fairly |relatively |still |coming in )?(?:new|brand new) (?:here|to|on)\b/i,
  /\bcoming in (?:kinda |kind of |a little |a bit |this )?(?:new|cold|fresh|late|blind)\b/i,
  /\b(?:getting|get|playing|trying to) (?:caught up|catch up|up to speed)\b/i,
  /\bjust (?:getting|trying to get) (?:some )?(?:exposure|oriented|my bearings|our bearings)\b/i,
  /\bhaven't been (?:part of|on|in|following) (?:this|these|the)\b/i,
];

const CONTEXT_REQUEST: RegExp[] = [
  new RegExp(String.raw`\bgive (?:me |us |everyone |folks )?${F}\b(?:some |a (?:little|bit of) |more |the )?(?:context|background)\b`, 'i'),
  new RegExp(String.raw`\b(?:any|some|is there any|do you have any|got any)${F}\b(?:documentation|docs|agenda|background|overview|deck|readout|write-?up|project plan|summary)\b`, 'i'),
  /\b(?:anything|something) (?:you )?(?:could|can|might) (?:send|share|forward)\b/i,
  /\b(?:fill (?:me|us) in|bring (?:me|us) up to speed|catch (?:me|us) up|get (?:me|us) up to speed|level[- ]set(?:ting)?)\b/i,
  /\bwalk (?:me|us) through (?:where|what|how) (?:we|this|things)\b/i,
  new RegExp(String.raw`\bexpected${F}\b(?:on|from|of) (?:our|my) (?:side|end|team)\b`, 'i'),
  /\bwhat (?:are|is) (?:we|this|the (?:ask|expectation)) (?:actually |really )?(?:doing|about|for) here\b/i,
  new RegExp(String.raw`\b(?:give|share|send|provide|do) (?:us |me |everyone |folks )?${F}\b(?:a |an |some |the )?(?:quick |brief |short |high[- ]level |good |general |rough |broad )*(?:overview|recap|rundown|run-down|background|primer|intro|introduction)\b`, 'i'),
];

const LOST: RegExp[] = [
  /\b(?:pardon|excuse|forgive) (?:my|the|our) ignorance\b/i,
  /\b(?:dumb|stupid|silly|basic|naive) question\b/i,
  /\b(?:i'm|i am|we're|we are) (?:a (?:little|bit) |kinda |kind of |totally |completely |still )?(?:lost|confused|not following)\b/i,
  /\byou(?:'ve)? lost me\b/i,
  /\b(?:over|above) my head\b/i,
  /\b(?:not|don't|didn't|did not) (?:quite |really |fully )?(?:follow|following|catch|get|understand) (?:that|what|the|this|where)\b/i,
  /\bwhat (?:does|do|did) (?:that|those|these|this|it) (?:mean|stand for)\b/i,
  /\b(?:they're|we're|people are|everyone's|everybody's|folks are) (?:all )?like,? what\b/i,
  /\bin (?:plain|simple|layman'?s) (?:english|terms|words)\b/i,
  /\bdumb it down\b/i,
  /\bcan you (?:back up|slow down|rewind|take a step back)\b/i,
];

const ROSTER_REQUEST: RegExp[] = [
  new RegExp(String.raw`\b(?:overview|rundown|run-down|summary|intro|introduction|breakdown|picture) of ${F}\b(?:everybody|everyone|who's who|the (?:people|team|folks|players|group))\b`, 'i'),
  /\bwho(?:'s| is) who\b/i,
  /\bwho(?:'s| is)? (?:doing|owning|responsible for|on the hook for|covering) what\b/i,
  /\bwho does what\b/i,
  /\brole(?:s)? (?:and|&|or) responsibilit(?:y|ies)\b/i,
  /\bpoint(?:s)? of contact\b/i,
  /\bwho (?:do|should|would|can|could) (?:i|we) (?:go to|reach out to|talk to|contact|ask|ping|loop in)\b/i,
  /\bknow who to (?:go to|ask|contact|ping|reach out to)\b/i,
  /\b(?:round of |quick )?(?:intros|introductions)\b/i,
];

const SELF_FRAMING: RegExp[] = [
  new RegExp(String.raw`\blet me (?:give|share|do|offer) (?:you |everyone |everybody |folks |the team )?${F}\b(?:a |the )?(?:quick |thirty[- ]second |30[- ]second |brief |short |high[- ]level |two[- ]minute |one[- ]minute |little )*(?:brief|briefing|overview|recap|summary|rundown|background|context|intro|introduction|primer|level[- ]set)\b`, 'i'),
  /\bfor (?:those|anyone|folks|people|everyone) (?:who (?:are|is|'s) |that (?:are|is) |who've |who have )?(?:new|just joining|joining late|just joined|not been on)\b/i,
  /\bto (?:get|bring) (?:you|everyone|everybody|folks|the team) (?:grounded|up to speed|on the same page|oriented)\b/i,
  /\b(?:quick|brief|short|high[- ]level) (?:recap|overview|intro|introduction|level[- ]set|primer)\b/i,
  /\blet(?:'s| us) (?:do|start with|go around (?:for|with)) (?:a )?(?:quick |round of )?(?:intros|introductions)\b/i,
];

/** Kinds that come from the room (Them channel); self_framing is the user's own line. */
const THEM_ORDER: { kind: RoomSignalKind; patterns: RegExp[] }[] = [
  { kind: 'roster_request', patterns: ROSTER_REQUEST },
  { kind: 'lost', patterns: LOST },
  { kind: 'newcomer', patterns: NEWCOMER },
  { kind: 'context_request', patterns: CONTEXT_REQUEST },
];

function normalize(s: string): string {
  return s.replace(/[’‘]/g, "'").replace(/\s+/g, ' ').trim();
}

/**
 * Detects an audience signal in one finished utterance. Them-channel cues are
 * checked in priority order (roster > lost > newcomer > context); the You channel
 * only yields self_framing. Mic-only mode (`micOnly`) hears everyone on one
 * channel, so room cues are allowed from any speaker there.
 */
export function detectAudienceSignal(text: string, channel: Channel, micOnly = false): AudienceSignal | null {
  const sentences = splitSentences(normalize(text));
  if (!sentences.length) return null;
  const groups =
    channel === 'you' && !micOnly ? [{ kind: 'self_framing' as const, patterns: SELF_FRAMING }] : THEM_ORDER;
  for (const { kind, patterns } of groups) {
    // Newest sentence first: the crisp cue ("Give some context.") tends to come last.
    for (let i = sentences.length - 1; i >= 0; i--) {
      if (patterns.some((re) => re.test(sentences[i]))) return { kind, quote: sentences[i] };
    }
    // Phrases split by an STT sentence break ("Bring me. Up to speed on this one.")
    const joined = sentences.map((s) => s.replace(/[.?!…]+$/, '')).join(' ');
    if (patterns.some((re) => re.test(joined))) return { kind, quote: joined.length <= 200 ? joined : sentences[sentences.length - 1] };
  }
  return null;
}

/** Human labels for the card chip, status pill and HUD. */
export const SIGNAL_LABEL: Record<RoomSignalKind, string> = {
  newcomer: 'New in the room',
  context_request: 'Context asked',
  lost: 'Room lost',
  roster_request: "Who's who",
  self_framing: 'Your brief',
  coach_nudge: 'Coach',
};

/**
 * De-duplication: the same cue from the same person (newcomer) or anyone (the
 * rest) fires once per window, so three "I'm new" phrasings become one card.
 */
export const SIGNAL_DEDUPE_SEC: Record<RoomSignalKind, number> = {
  newcomer: 300,
  context_request: 90,
  lost: 90,
  roster_request: 120,
  self_framing: 60,
  coach_nudge: 240,
};

export function signalDedupeKey(kind: RoomSignalKind, speakerKey: string): string {
  return kind === 'newcomer' ? `${kind}:${speakerKey}` : kind;
}
