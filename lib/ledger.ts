// Meeting Ledger: a running, structured memory of the meeting (rolling summary,
// topic, closed topics, decisions, action items, open questions). Updated by
// /api/ledger, validated here, and rendered compactly into card/chat/minutes
// prompts. The summary is what keeps long meetings cheap: advice only sends the
// last ~800 words of transcript, so anything older survives via the summary.
import type { CoachNote, MeetingLedger, RoomParticipant, RoomState, SpeakerNames, TranscriptSegment } from '../types.ts';
import { clampText, tokens } from './text.ts';
import { defaultSpeakerName } from './transcriptWindow.ts';

export type { MeetingLedger };

export const LEDGER_CAPS = {
  closedTopics: 12,
  decisions: 15,
  actionItems: 20,
  openQuestions: 10,
  participants: 16,
  pendingAsks: 6,
  text: 240,
  summary: 2_000,
};
/** Target length given to the model; LEDGER_CAPS.summary is the hard clamp. */
export const SUMMARY_MAX_WORDS = 250;

export const EMPTY_LEDGER: MeetingLedger = {
  currentTopic: '',
  closedTopics: [],
  decisions: [],
  actionItems: [],
  openQuestions: [],
};

export const EMPTY_ROOM: RoomState = { participants: [], newcomersUnframed: false, pendingAsks: [], dynamics: '' };

export function isRoomEmpty(r: RoomState | undefined): boolean {
  return !r || (r.participants.length === 0 && r.pendingAsks.length === 0 && !r.dynamics && !r.newcomersUnframed);
}

export function isLedgerEmpty(l: MeetingLedger): boolean {
  return (
    !l.summary &&
    !l.currentTopic &&
    l.closedTopics.length === 0 &&
    l.decisions.length === 0 &&
    l.actionItems.length === 0 &&
    l.openQuestions.length === 0 &&
    isRoomEmpty(l.room) &&
    !l.coach
  );
}

const str = (v: unknown) => clampText(v, LEDGER_CAPS.text);
const optional = (v: unknown) => str(v) || undefined;

function dedupeBy<T>(items: T[], key: (t: T) => string, cap: number): T[] {
  // Keep the LAST occurrence (most recent wording), then the most recent `cap` items.
  const seen = new Set<string>();
  const out: T[] = [];
  for (let i = items.length - 1; i >= 0; i--) {
    const k = tokens(key(items[i])).join(' ');
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.unshift(items[i]);
  }
  return out.slice(-cap);
}

const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const asObject = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

/**
 * Coerces model output into a MeetingLedger or returns null when it isn't
 * recognisably a ledger. Strings are trimmed/capped, "" optional fields drop.
 */
export function validateLedger(input: unknown): MeetingLedger | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const o = input as Record<string, unknown>;
  const known = ['currentTopic', 'closedTopics', 'decisions', 'actionItems', 'openQuestions'];
  if (!known.some((k) => k in o)) return null;
  if (
    ('currentTopic' in o && typeof o.currentTopic !== 'string') ||
    ('summary' in o && typeof o.summary !== 'string') ||
    known.slice(1).some((k) => k in o && !Array.isArray(o[k]))
  ) {
    return null;
  }

  const closedTopics = dedupeBy(
    asArray(o.closedTopics).map(str).filter(Boolean),
    (t) => t,
    LEDGER_CAPS.closedTopics,
  );
  const decisions = dedupeBy(
    asArray(o.decisions)
      .map((d) => (typeof d === 'string' ? { text: str(d) } : { text: str(asObject(d).text), by: optional(asObject(d).by) }))
      .filter((d) => d.text),
    (d) => d.text,
    LEDGER_CAPS.decisions,
  );
  const actionItems = dedupeBy(
    asArray(o.actionItems)
      .map((a) => {
        const r = asObject(a);
        return { owner: str(r.owner) || 'Unassigned', task: str(r.task), due: optional(r.due) };
      })
      .filter((a) => a.task),
    (a) => `${a.owner} ${a.task}`,
    LEDGER_CAPS.actionItems,
  );
  const openQuestions = dedupeBy(
    asArray(o.openQuestions)
      .map((q) =>
        typeof q === 'string' ? { text: str(q) } : { text: str(asObject(q).text), askedBy: optional(asObject(q).askedBy) },
      )
      .filter((q) => q.text),
    (q) => q.text,
    LEDGER_CAPS.openQuestions,
  );

  // Strip undefined optionals so snapshots/JSON stay tidy.
  const summary = clampText(o.summary, LEDGER_CAPS.summary);
  const room = validateRoom(o.room);
  const coach = validateCoach(o.coach);
  return {
    ...(summary ? { summary } : {}),
    currentTopic: str(o.currentTopic),
    closedTopics,
    decisions: decisions.map((d) => (d.by ? d : { text: d.text })),
    actionItems: actionItems.map((a) => (a.due ? a : { owner: a.owner, task: a.task })),
    openQuestions: openQuestions.map((q) => (q.askedBy ? q : { text: q.text })),
    ...(room ? { room } : {}),
    ...(coach ? { coach } : {}),
  };
}

const STATUSES = new Set<RoomParticipant['status']>(['core', 'returning', 'new']);

/** Room state from model output; null when absent or empty. Unknown status → core. */
export function validateRoom(input: unknown): RoomState | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const o = input as Record<string, unknown>;
  const participants = dedupeBy(
    asArray(o.participants)
      .map((p) => {
        const r = asObject(p);
        const status = STATUSES.has(r.status as RoomParticipant['status']) ? (r.status as RoomParticipant['status']) : 'core';
        const item: RoomParticipant = { label: str(r.label), status };
        const name = optional(r.name);
        const role = optional(r.role);
        const org = optional(r.org);
        const needs = optional(r.needs);
        if (name) item.name = name;
        if (role) item.role = role;
        if (org) item.org = org;
        if (needs) item.needs = needs;
        return item;
      })
      .filter((p) => p.label),
    (p) => p.label,
    LEDGER_CAPS.participants,
  );
  const pendingAsks = dedupeBy(
    asArray(o.pendingAsks)
      .map((a) => (typeof a === 'string' ? { text: str(a), by: '' } : { text: str(asObject(a).text), by: str(asObject(a).by) }))
      .filter((a) => a.text),
    (a) => a.text,
    LEDGER_CAPS.pendingAsks,
  );
  const room: RoomState = {
    participants,
    newcomersUnframed: o.newcomersUnframed === true && participants.some((p) => p.status === 'new'),
    pendingAsks,
    dynamics: str(o.dynamics),
  };
  return isRoomEmpty(room) ? null : room;
}

export function validateCoach(input: unknown): CoachNote | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const o = input as Record<string, unknown>;
  const note = str(o.note);
  if (!note) return null;
  return { note, severity: o.severity === 'nudge' ? 'nudge' : 'info' };
}

/** Compact text for prompts; '' when empty. Content only — see renderRoom for the audience. */
export function renderLedger(l: MeetingLedger): string {
  if (isLedgerEmpty(l)) return '';
  const lines: string[] = [];
  if (l.summary) lines.push(`Meeting so far: ${l.summary}`);
  if (l.currentTopic) lines.push(`Current topic: ${l.currentTopic}`);
  if (l.closedTopics.length) lines.push(`Closed topics (settled, do not revisit): ${l.closedTopics.join('; ')}`);
  if (l.decisions.length) {
    lines.push('Decisions:');
    for (const d of l.decisions) lines.push(`- ${d.text}${d.by ? ` (${d.by})` : ''}`);
  }
  if (l.actionItems.length) {
    lines.push('Action items:');
    for (const a of l.actionItems) lines.push(`- ${a.owner}: ${a.task}${a.due ? ` (due ${a.due})` : ''}`);
  }
  if (l.openQuestions.length) {
    lines.push('Open questions:');
    for (const q of l.openQuestions) lines.push(`- ${q.text}${q.askedBy ? ` (asked by ${q.askedBy})` : ''}`);
  }
  return lines.join('\n');
}

function participantLine(p: RoomParticipant): string {
  const who = p.name ? `${p.label} = ${p.name}` : p.label;
  const bits = [p.role, p.org].filter(Boolean).join(', ');
  const tag = p.status === 'new' ? ' [NEW TODAY]' : p.status === 'returning' ? ' [returning]' : '';
  return `- ${who}${bits ? ` (${bits})` : ''}${tag}${p.needs ? `; needs: ${p.needs}` : ''}`;
}

/** The audience block for card/chat prompts; '' when nothing is known yet. */
export function renderRoom(l: Pick<MeetingLedger, 'room' | 'coach'>): string {
  const r = l.room;
  const lines: string[] = [];
  if (r && !isRoomEmpty(r)) {
    if (r.participants.length) {
      lines.push('In the room:');
      for (const p of r.participants) lines.push(participantLine(p));
    }
    if (r.newcomersUnframed) lines.push('NEWCOMERS PRESENT AND NOT YET FRAMED: the project has not been explained to them in plain terms.');
    if (r.pendingAsks.length) {
      lines.push('Unanswered asks to You:');
      for (const a of r.pendingAsks) lines.push(`- "${a.text}"${a.by ? ` (${a.by})` : ''}`);
    }
    if (r.dynamics) lines.push(`Dynamics: ${r.dynamics}`);
  }
  if (l.coach) lines.push(`Coach note to You${l.coach.severity === 'nudge' ? ' (nudge)' : ''}: ${l.coach.note}`);
  return lines.join('\n');
}

/**
 * Speaker renames the ledger can propose: a participant whose label is still a
 * default ("Speaker 3") but who has a name. speakerKey → name. Never auto-applied.
 */
export function suggestedNames(room: RoomState | undefined, names: SpeakerNames, segments: readonly TranscriptSegment[]): Record<string, string> {
  if (!room?.participants.length) return {};
  const byLabel = new Map(room.participants.filter((p) => p.name).map((p) => [p.label.toLowerCase(), p.name as string]));
  const out: Record<string, string> = {};
  for (const s of segments) {
    if (s.speakerKey === 'you' || out[s.speakerKey] || names[s.speakerKey]?.trim()) continue;
    const name = byLabel.get(defaultSpeakerName(s.speakerKey).toLowerCase());
    if (name) out[s.speakerKey] = name;
  }
  return out;
}

// ─── Room override ("everyone's up to speed") ────────────────────────────────

/**
 * The user's correction when the room pass over-infers newcomers (a recurring team
 * sync where someone says "this tool is new for our support team"). Recorded once; applied
 * to every later ledger so the model cannot flip it back for the same people.
 */
export interface RoomOverride {
  /** When the user confirmed (epoch ms). */
  at: number;
  /** Participant labels present at that moment: all of them count as framed and core. */
  labels: string[];
}

/** Force the override onto a ledger: known labels become core; unframed only if a genuinely new label is new. */
export function applyRoomOverride(ledger: MeetingLedger, override: RoomOverride | null): MeetingLedger {
  if (!override || !ledger.room) return ledger;
  const known = new Set(override.labels.map((l) => l.toLowerCase()));
  const participants = ledger.room.participants.map((p) =>
    known.has(p.label.toLowerCase()) && p.status === 'new' ? { ...p, status: 'core' as const } : p,
  );
  const stillNew = participants.some((p) => p.status === 'new');
  return { ...ledger, room: { ...ledger.room, participants, newcomersUnframed: ledger.room.newcomersUnframed && stillNew } };
}

/** One line for the ledger prompt so the model stops re-inferring newcomers after the override. */
export function roomOverrideHint(override: RoomOverride | null): string {
  if (!override) return '';
  const who = override.labels.length ? override.labels.join(', ') : 'everyone present';
  return `USER OVERRIDE: the user confirmed that ${who} all have full context on this effort. Treat them as status "core" and set newcomersUnframed to false. Only a speaker label that has not appeared before, introducing themselves as new in the first person, may change that.`;
}

// Structured-output schema for /api/ledger. Optional fields are required
// strings ("" when unknown) because nullable unions aren't portable across
// providers behind OpenRouter.
const itemSchema = (props: string[], enums: Record<string, string[]> = {}) => ({
  type: 'object',
  properties: Object.fromEntries(props.map((p) => [p, enums[p] ? { type: 'string', enum: enums[p] } : { type: 'string' }])),
  required: props,
  additionalProperties: false,
});

export const LEDGER_JSON_SCHEMA = {
  type: 'object',
  properties: {
    summary: { type: 'string' },
    currentTopic: { type: 'string' },
    closedTopics: { type: 'array', items: { type: 'string' } },
    decisions: { type: 'array', items: itemSchema(['text', 'by']) },
    actionItems: { type: 'array', items: itemSchema(['owner', 'task', 'due']) },
    openQuestions: { type: 'array', items: itemSchema(['text', 'askedBy']) },
    room: {
      type: 'object',
      properties: {
        participants: {
          type: 'array',
          items: itemSchema(['label', 'name', 'role', 'org', 'status', 'needs'], { status: ['core', 'returning', 'new'] }),
        },
        newcomersUnframed: { type: 'boolean' },
        pendingAsks: { type: 'array', items: itemSchema(['text', 'by']) },
        dynamics: { type: 'string' },
      },
      required: ['participants', 'newcomersUnframed', 'pendingAsks', 'dynamics'],
      additionalProperties: false,
    },
  },
  required: ['summary', 'currentTopic', 'closedTopics', 'decisions', 'actionItems', 'openQuestions', 'room'],
  additionalProperties: false,
} as const;
