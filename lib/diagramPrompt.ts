// Mid-call diagram / screenshot distillation prompt + live briefing merger.
// Kept in a standalone pure-TS module so both server routes and client helpers
// can import it without touching pre-cached server modules or session roots.
import { persona, type UserIdentity } from './identity.ts';

export const DIAGRAM_MAX_WORDS = 450;
export const LIVE_DIAGRAM_HEADING = '## Live Mid-Call Diagrams & Screenshots';
const MAX_TOTAL_BRIEFING_CHARS = 11_500;
const MAX_BASE_BRIEFING_CHARS = 5_800;
const MAX_LIVE_SECTION_CHARS = 5_500;

export interface DiagramPromptInput {
  projectGoal?: string;
  transcriptTail?: string;
  note?: string;
  /** Who the copilot works for (name + role); both optional. */
  identity?: UserIdentity;
}

export function diagramPrompt({ projectGoal, transcriptTail, note, identity }: DiagramPromptInput): string {
  const p = persona(identity);
  const goalLine = projectGoal?.trim() ? `\nMEETING FOCUS:\n${projectGoal.trim().slice(0, 4_000)}\n` : '';
  const transcriptBlock = transcriptTail?.trim()
    ? `\nRECENT LIVE TRANSCRIPT (for context on what is being discussed right now):\n---\n${transcriptTail.trim().slice(-4_000)}\n---\n`
    : '';
  const noteBlock = note?.trim() ? `\n${p.Possessive.toUpperCase()} NOTE / QUESTION ON THIS SCREENSHOT:\n${note.trim().slice(0, 1_000)}\n` : '';

  return `You are extracting real-time visual context for ${p.label} from screenshot(s), slides, documents, or diagram(s) uploaded mid-call.
${goalLine}${transcriptBlock}${noteBlock}
Return JSON with:
- "analysis": at most ${DIAGRAM_MAX_WORDS} words of dense, factual Markdown (zero em dashes anywhere) structured as:
  - **What is shown:** 1 sentence naming the diagram, slide, screen, chart, or document type.
  - **Components, boundaries & exact flow:** Explicitly map out every visible box, party, system, group or boundary, table value, number, date, error text, and step-by-step arrow direction (A -> B -> C) so ${p.first} can reference any connection accurately out loud. State facts visible in the image only; never guess unreadable labels.
  - **Key callouts for the call:** 2 to 3 tight observations, answers to ${p.possessive} note, or potential risks/gaps worth watching (e.g., missing owners or approvals, unclear dependencies, inconsistent numbers, single points of failure, or limits).
- "keyterms": up to 25 proper nouns, component labels, product names, or acronyms visible in the image for speech-to-text boosting.`;
}

export interface LiveDiagramEntry {
  sources: string[];
  timeLabel: string;
  note?: string;
  analysis: string;
}

/**
 * Appends a newly distilled mid-call screenshot/diagram into the session's
 * `briefing` while guaranteeing total length stays under 11,500 chars (so
 * `/api/advice`, `/api/coach`, and `/api/chat`'s 12,000-char cap never drops
 * the newest mid-call screenshot).
 */
export function mergeDiagramIntoBriefing(existingBriefing: string | undefined, entry: LiveDiagramEntry): string {
  const current = (existingBriefing ?? '').trim();
  const markerIdx = current.indexOf(LIVE_DIAGRAM_HEADING);
  const basePart = (markerIdx >= 0 ? current.slice(0, markerIdx) : current).trim().slice(0, MAX_BASE_BRIEFING_CHARS);
  const existingLiveBody =
    markerIdx >= 0 ? current.slice(markerIdx + LIVE_DIAGRAM_HEADING.length).trim() : '';

  const label = entry.sources.join(', ') || 'Screenshot';
  const noteSuffix = entry.note?.trim() ? ` (${entry.note.trim().slice(0, 120)})` : '';
  const newBlock = `### [${entry.timeLabel}] ${label}${noteSuffix}\n${entry.analysis.trim()}`;

  const blocks = existingLiveBody
    ? [...existingLiveBody.split(/\n(?=### \[)/g).map((b) => b.trim()).filter(Boolean), newBlock]
    : [newBlock];

  // Keep the newest blocks that fit inside MAX_LIVE_SECTION_CHARS.
  const kept: string[] = [];
  let used = 0;
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i].slice(0, MAX_LIVE_SECTION_CHARS);
    const sep = kept.length > 0 ? 2 : 0;
    if (used + b.length + sep > MAX_LIVE_SECTION_CHARS && kept.length > 0) break;
    kept.unshift(b);
    used += b.length + sep;
  }

  const liveSection = `${LIVE_DIAGRAM_HEADING}\n\n${kept.join('\n\n')}`;
  const combined = basePart ? `${basePart}\n\n${liveSection}` : liveSection;
  return combined.length <= MAX_TOTAL_BRIEFING_CHARS ? combined : combined.slice(combined.length - MAX_TOTAL_BRIEFING_CHARS);
}
