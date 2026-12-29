// Disk-backed "today only" local meeting store.
//
// Directory layout (default ~/.sidekick, override via SIDEKICK_DATA_DIR):
//   bridge/inbox/YYYY-MM-DD/<meetingId>.json          today's queued meeting briefs (added in the Meetings Hub
//                                                     via POST /api/meetings, or dropped in manually as .json/.md)
//   bridge/completed/YYYY-MM-DD_<meetingId>/          completed meeting archive bundles
//     ├── notes.md                                    YAML frontmatter + Markdown minutes (+ scratchpad)
//     ├── ledger.json                                 structured decisions, actionItems, openQuestions, room, myNotes
//     ├── transcript.txt                              [HH:MM:SS] Speaker: ... lines
//     └── transcript.json                             metadata + structured speaker-labeled segments
// (The `bridge/` folder name is kept for backward compatibility with existing data dirs.)
//
// Enforces the "new day, fresh tab" invariant in the local timezone (override via SIDEKICK_TZ):
// - UI lists ONLY today's meetings.
// - Prior-day inbox/YYYY-MM-DD folders and prior-day completed/ bundles auto-purge.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  CompletedMeeting,
  CompletedTranscriptSegment,
  MeetingAttendee,
  MeetingBrief,
  MeetingLedger,
  MeetingSource,
  MeetingStatus,
} from '../types.ts';
import { sanitizeHotContextFile } from './brain/paths.ts';
import { isValidDayKey, localDayKey } from './dayKey.ts';
import { mergeKeyterms } from './keyterms.ts';
import {
  sanitizeBrainTelemetry,
  sanitizeCallTelemetry,
  sanitizeCardTelemetry,
  sanitizeSuppressedTelemetry,
  summarizeCardTelemetry,
  TELEMETRY_SCHEMA_VERSION,
} from './telemetry.ts';
import { attendeeKeyterms } from './vocab.ts';

const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,200}$/;
const BUNDLE_DIR_RE = /^(\d{4}-\d{2}-\d{2})_([a-zA-Z0-9_-]{1,200})$/;
const MAX_FILE_BYTES = 4_000_000;

export function getDataDir(): string {
  const envDir = process.env.SIDEKICK_DATA_DIR?.trim();
  return envDir ? path.resolve(envDir) : path.resolve(os.homedir(), '.sidekick');
}

/** Root folder holding inbox/ and completed/ (legacy on-disk name `bridge/`). */
export function getMeetingsRootDir(baseDir = getDataDir()): string {
  return path.join(path.resolve(baseDir), 'bridge');
}

export function getInboxDir(baseDir = getDataDir()): string {
  return path.join(getMeetingsRootDir(baseDir), 'inbox');
}

export function getInboxDayDir(dayKey: string, baseDir = getDataDir()): string {
  if (!isValidDayKey(dayKey)) throw new Error('Invalid dayKey.');
  return safeChildPath(getInboxDir(baseDir), dayKey);
}

export function getCompletedDir(baseDir = getDataDir()): string {
  return path.join(getMeetingsRootDir(baseDir), 'completed');
}

export function ensureDataDirs(baseDir = getDataDir(), nowMs = Date.now()): {
  base: string;
  root: string;
  inbox: string;
  inboxToday: string;
  completed: string;
} {
  const base = path.resolve(baseDir);
  const root = getMeetingsRootDir(base);
  const inbox = getInboxDir(base);
  const inboxToday = getInboxDayDir(localDayKey(nowMs), base);
  const completed = getCompletedDir(base);
  fs.mkdirSync(inboxToday, { recursive: true, mode: 0o700 });
  fs.mkdirSync(completed, { recursive: true, mode: 0o700 });
  return { base, root, inbox, inboxToday, completed };
}

/** Sanitize an untrusted meeting id into a strict filesystem-safe slug. */
export function sanitizeMeetingId(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const slug = raw
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 200);
  return SAFE_ID_RE.test(slug) ? slug : '';
}

/** Resolve a single path segment strictly inside a sandbox directory (trailing path.sep guard). */
export function safeChildPath(parentDir: string, segment: string): string {
  const base = path.basename(segment);
  if (!base || base === '.' || base === '..' || base !== segment) {
    throw new Error('Invalid path segment.');
  }
  const resolvedParent = path.resolve(parentDir);
  const resolved = path.resolve(resolvedParent, base);
  if (!resolved.startsWith(resolvedParent + path.sep)) {
    throw new Error('Path escapes target directory.');
  }
  return resolved;
}

/** Allow only https:// URLs for meeting links (prevents javascript:/data:/file: XSS). */
export function sanitizeMeetingUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== 'https:') return undefined;
    return u.toString();
  } catch {
    return undefined;
  }
}

function cleanStr(v: unknown, max: number): string {
  if (typeof v !== 'string') return '';
  const trimmed = v.trim();
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed;
}

function cleanIso(v: unknown): string | undefined {
  if (typeof v !== 'string' || !v.trim()) return undefined;
  const d = new Date(v.trim());
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

function cleanAttendees(raw: unknown): MeetingAttendee[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: MeetingAttendee[] = [];
  for (const item of raw.slice(0, 50)) {
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (trimmed) out.push({ name: trimmed.slice(0, 80) });
      continue;
    }
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const name = cleanStr(r.name, 80);
    const email = cleanStr(r.email, 120) || undefined;
    const role = cleanStr(r.role, 80) || undefined;
    const org = cleanStr(r.org, 80) || undefined;
    const responseStatus = cleanStr(r.responseStatus, 40) || undefined;
    const organizer = typeof r.organizer === 'boolean' ? r.organizer : undefined;
    const isGoogle = typeof r.isGoogle === 'boolean' ? r.isGoogle : undefined;
    if (!name && !email) continue;
    out.push({
      name: name || email!,
      ...(email ? { email } : {}),
      ...(role ? { role } : {}),
      ...(org ? { org } : {}),
      ...(responseStatus ? { responseStatus } : {}),
      ...(organizer !== undefined ? { organizer } : {}),
      ...(isGoogle !== undefined ? { isGoogle } : {}),
    });
  }
  return out.length ? out : undefined;
}

function cleanSegments(raw: unknown): CompletedTranscriptSegment[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: CompletedTranscriptSegment[] = [];
  for (const item of raw.slice(0, 10_000)) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const text = cleanStr(r.text, 4_000);
    if (!text) continue;
    out.push({
      id: cleanStr(r.id, 80) || `seg-${out.length}`,
      speaker: cleanStr(r.speaker, 80) || 'Speaker',
      channel: r.channel === 'you' ? 'you' : 'them',
      text,
      startMs: typeof r.startMs === 'number' && Number.isFinite(r.startMs) ? r.startMs : 0,
      endMs: typeof r.endMs === 'number' && Number.isFinite(r.endMs) ? r.endMs : 0,
    });
  }
  return out.length ? out : undefined;
}

function deriveDayKey(rawDayKey: unknown, startTime?: string, fallbackNow: number = Date.now()): string {
  if (isValidDayKey(rawDayKey)) return rawDayKey;
  if (startTime) {
    const d = new Date(startTime);
    if (!Number.isNaN(d.getTime())) return localDayKey(d);
  }
  return localDayKey(fallbackNow);
}

/** Validate and normalize an untrusted brief payload (JSON schema v1). */
export function normalizeMeetingBrief(raw: Record<string, unknown>, fallbackId?: string, nowMs = Date.now()): MeetingBrief | null {
  const id = sanitizeMeetingId(raw.id ?? fallbackId);
  if (!id) return null;
  const startTime = cleanIso(raw.startTime ?? raw.start);
  const endTime = cleanIso(raw.endTime ?? raw.end);
  const dayKey = deriveDayKey(raw.date ?? raw.dayKey, startTime, nowMs);
  const title = cleanStr(raw.title ?? raw.name, 160) || 'Untitled meeting';
  const meetingFocus = cleanStr(raw.meetingFocus ?? raw.focus ?? raw.projectGoal ?? raw.prompt, 12_000);
  const projectMemory = cleanStr(raw.projectMemory ?? raw.memory, 60_000) || undefined;
  const projectName = cleanStr(raw.projectName ?? raw.project, 120) || undefined;
  const hotContextFile = sanitizeHotContextFile(raw.hotContextFile);
  const iCalUID = cleanStr(raw.iCalUID, 200) || undefined;
  const recurringEventId = cleanStr(raw.recurringEventId, 120) || undefined;
  const meetingUrl = sanitizeMeetingUrl(raw.meetingUrl ?? raw.url ?? raw.meetUrl);
  const attendees = cleanAttendees(raw.attendees);
  const rawKeyterms = Array.isArray(raw.keyterms)
    ? raw.keyterms.filter((k): k is string => typeof k === 'string')
    : typeof raw.keyterms === 'string'
      ? raw.keyterms.split(/[,;\n]+/)
      : [];
  const keyterms = mergeKeyterms(rawKeyterms, attendeeKeyterms(attendees));
  const source: MeetingSource = 'manual';
  const rawStatus = raw.status;
  const inferredStatus: MeetingStatus = meetingFocus ? 'ready' : 'scheduled';
  const status: MeetingStatus =
    rawStatus === 'scheduled' || rawStatus === 'ready' || rawStatus === 'live' || rawStatus === 'completed'
      ? rawStatus === 'scheduled' && meetingFocus
        ? 'ready'
        : rawStatus
      : inferredStatus;
  const nowIso = new Date(nowMs).toISOString();
  const promptUpdatedAt = meetingFocus ? cleanIso(raw.promptUpdatedAt ?? raw.updatedAt) ?? nowIso : cleanIso(raw.promptUpdatedAt);
  const updatedAt = cleanIso(raw.updatedAt) ?? nowIso;

  return {
    schemaVersion: 1,
    id,
    ...(iCalUID ? { iCalUID } : {}),
    ...(recurringEventId ? { recurringEventId } : {}),
    dayKey,
    date: dayKey,
    title,
    ...(startTime ? { startTime } : {}),
    ...(endTime ? { endTime } : {}),
    ...(meetingUrl ? { meetingUrl } : {}),
    ...(projectName ? { projectName } : {}),
    ...(hotContextFile ? { hotContextFile } : {}),
    meetingFocus,
    ...(projectMemory ? { projectMemory } : {}),
    ...(keyterms.length ? { keyterms } : {}),
    ...(attendees ? { attendees } : {}),
    source,
    status,
    ...(promptUpdatedAt ? { promptUpdatedAt } : {}),
    updatedAt,
  };
}

/** Parse a Markdown brief dropped into inbox/ with optional YAML frontmatter. */
export function parseMarkdownBrief(text: string, fallbackId: string, mtimeMs = Date.now()): MeetingBrief | null {
  const meta: Record<string, unknown> = { id: fallbackId, source: 'manual' };
  let body = text.trim();
  const fm = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(body);
  if (fm) {
    const header = fm[1] ?? '';
    body = (fm[2] ?? '').trim();
    for (const line of header.split(/\r?\n/)) {
      const m = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.exec(line.trim());
      if (!m) continue;
      const key = m[1]!;
      const val = m[2]!.trim().replace(/^["']|["']$/g, '');
      if (key === 'attendees') {
        meta.attendees = val
          .split(/[,;]+/)
          .map((s) => s.trim())
          .filter(Boolean)
          .map((entry) => {
            const em = /^(.*?)<([^>]+)>$/.exec(entry);
            if (em) return { name: em[1]!.trim() || em[2]!.trim(), email: em[2]!.trim() };
            return { name: entry };
          });
      } else if (key === 'keyterms') {
        meta.keyterms = val.split(/[,;]+/).map((s) => s.trim()).filter(Boolean);
      } else {
        meta[key] = val;
      }
    }
  } else {
    const h1 = /^#\s+([^\r\n]+)/.exec(body);
    if (h1) meta.title = h1[1]!.trim();
  }
  const memSplit = /\r?\n##\s+Project Memory\s*\r?\n([\s\S]*)$/i.exec(body);
  if (memSplit) {
    meta.meetingFocus = body.slice(0, memSplit.index).trim();
    meta.projectMemory = memSplit[1]!.trim();
  } else {
    meta.meetingFocus = body;
  }
  meta.updatedAt = new Date(mtimeMs).toISOString();
  return normalizeMeetingBrief(meta, fallbackId, mtimeMs);
}

function readBundleFromDir(bundleDir: string, folderName: string): CompletedMeeting | null {
  const m = BUNDLE_DIR_RE.exec(folderName);
  if (!m) return null;
  const [, dayKey, id] = m;
  const txJsonPath = safeChildPath(bundleDir, 'transcript.json');
  const ledgerPath = safeChildPath(bundleDir, 'ledger.json');
  const notesPath = safeChildPath(bundleDir, 'notes.md');
  const txTxtPath = safeChildPath(bundleDir, 'transcript.txt');

  let meta: Record<string, unknown> = {};
  if (fs.existsSync(txJsonPath)) {
    const st = fs.statSync(txJsonPath);
    if (st.isFile() && st.size <= MAX_FILE_BYTES) {
      meta = JSON.parse(fs.readFileSync(txJsonPath, 'utf8')) as Record<string, unknown>;
    }
  }

  let ledger: MeetingLedger | null = null;
  let scratchpadNotes: string | undefined;
  let cardTelemetry: CompletedMeeting['cardTelemetry'];
  let suppressedTriggers: CompletedMeeting['suppressedTriggers'];
  let telemetrySummary: CompletedMeeting['telemetrySummary'];
  let brainTelemetry: CompletedMeeting['brainTelemetry'];
  let callTelemetry: CompletedMeeting['callTelemetry'];
  if (fs.existsSync(ledgerPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(ledgerPath, 'utf8')) as Record<string, unknown>;
      if (typeof parsed.myNotes === 'string' && parsed.myNotes.trim()) {
        scratchpadNotes = parsed.myNotes;
      }
      if (Array.isArray(parsed.cardTelemetry)) {
        cardTelemetry = sanitizeCardTelemetry(parsed.cardTelemetry);
      }
      if (Array.isArray(parsed.suppressedTriggers)) {
        suppressedTriggers = sanitizeSuppressedTelemetry(parsed.suppressedTriggers);
      }
      if (cardTelemetry || suppressedTriggers) {
        telemetrySummary = summarizeCardTelemetry(cardTelemetry ?? [], suppressedTriggers ?? []);
      }
      if (parsed.brainTelemetry) {
        brainTelemetry = sanitizeBrainTelemetry(parsed.brainTelemetry);
      }
      if (parsed.callTelemetry) {
        callTelemetry = sanitizeCallTelemetry(parsed.callTelemetry);
      }
      ledger = {
        summary: typeof parsed.summary === 'string' ? parsed.summary : undefined,
        currentTopic: typeof parsed.currentTopic === 'string' ? parsed.currentTopic : '',
        closedTopics: Array.isArray(parsed.closedTopics) ? (parsed.closedTopics as string[]) : [],
        decisions: Array.isArray(parsed.decisions) ? (parsed.decisions as MeetingLedger['decisions']) : [],
        actionItems: Array.isArray(parsed.actionItems) ? (parsed.actionItems as MeetingLedger['actionItems']) : [],
        openQuestions: Array.isArray(parsed.openQuestions) ? (parsed.openQuestions as MeetingLedger['openQuestions']) : [],
        room: parsed.room && typeof parsed.room === 'object' ? (parsed.room as MeetingLedger['room']) : undefined,
      };
    } catch {
      ledger = null;
    }
  }

  let minutes = '';
  if (fs.existsSync(notesPath)) {
    const rawMd = fs.readFileSync(notesPath, 'utf8');
    const stripped = /^---\r?\n[\s\S]*?\r?\n---\r?\n?([\s\S]*)$/.exec(rawMd);
    minutes = (stripped ? stripped[1]! : rawMd).trim();
  }

  let transcript = '';
  if (fs.existsSync(txTxtPath)) {
    transcript = fs.readFileSync(txTxtPath, 'utf8');
  }

  const startedAt = typeof meta.startedAt === 'number' ? meta.startedAt : Date.now();
  const endedAt = typeof meta.endedAt === 'number' ? meta.endedAt : startedAt;
  return {
    id: id!,
    dayKey: dayKey!,
    title: cleanStr(meta.title, 160) || id!,
    projectName: cleanStr(meta.projectName, 120) || cleanStr(meta.title, 120) || 'Meeting',
    startedAt,
    endedAt,
    durationMs: typeof meta.durationMs === 'number' ? meta.durationMs : Math.max(0, endedAt - startedAt),
    attendees: cleanAttendees(meta.attendees),
    minutes,
    transcript,
    segments: cleanSegments(meta.segments),
    ledger,
    scratchpadNotes: scratchpadNotes || (typeof meta.scratchpadNotes === 'string' ? meta.scratchpadNotes : undefined),
    meetingFocus: cleanStr(meta.meetingFocus, 12_000),
    segmentCount: typeof meta.segmentCount === 'number' ? meta.segmentCount : 0,
    cardCount: typeof meta.cardCount === 'number' ? meta.cardCount : 0,
    ...(cardTelemetry ? { cardTelemetry } : {}),
    ...(suppressedTriggers ? { suppressedTriggers } : {}),
    ...(telemetrySummary ? { telemetrySummary } : {}),
    ...(brainTelemetry ? { brainTelemetry } : {}),
    ...(callTelemetry ? { callTelemetry } : {}),
    updatedAt: cleanIso(meta.updatedAt) ?? new Date(endedAt).toISOString(),
  };
}

/**
 * Enforce "new day, fresh tab" on disk:
 * - Deletes any inbox/YYYY-MM-DD/ folders or flat inbox files from prior days.
 * - Deletes prior-day completed/YYYY-MM-DD_<id>/ bundles.
 */
export function purgeStaleMeetings(baseDir = getDataDir(), nowMs = Date.now()): number {
  const { inbox, completed } = ensureDataDirs(baseDir, nowMs);
  const today = localDayKey(nowMs);
  let purged = 0;

  // 1. Prune prior-day inbox directories and stale flat files.
  let inboxEntries: fs.Dirent[];
  try {
    inboxEntries = fs.readdirSync(/*turbopackIgnore: true*/ inbox, { withFileTypes: true });
  } catch {
    inboxEntries = [];
  }
  for (const ent of inboxEntries) {
    let full: string;
    try {
      full = safeChildPath(inbox, ent.name);
    } catch {
      continue;
    }
    if (ent.isDirectory()) {
      if (ent.name !== today) {
        try {
          fs.rmSync(full, { recursive: true, force: true });
          purged++;
        } catch {
          /* ignore */
        }
      }
      continue;
    }
    if (!ent.name.endsWith('.json') && !ent.name.endsWith('.md')) continue;
    try {
      const st = fs.statSync(full);
      const stem = ent.name.replace(/\.(json|md)$/i, '');
      const text = fs.readFileSync(full, 'utf8');
      const brief = ent.name.endsWith('.json')
        ? normalizeMeetingBrief(JSON.parse(text) as Record<string, unknown>, stem, nowMs)
        : parseMarkdownBrief(text, stem, st.mtimeMs);
      if (!brief || brief.dayKey !== today) {
        fs.unlinkSync(full);
        purged++;
      }
    } catch {
      try {
        fs.unlinkSync(full);
        purged++;
      } catch {
        /* ignore */
      }
    }
  }

  // 2. Prune prior-day completed bundles.
  let completedEntries: fs.Dirent[];
  try {
    completedEntries = fs.readdirSync(/*turbopackIgnore: true*/ completed, { withFileTypes: true });
  } catch {
    completedEntries = [];
  }
  for (const ent of completedEntries) {
    let full: string;
    try {
      full = safeChildPath(completed, ent.name);
    } catch {
      continue;
    }
    if (ent.isDirectory()) {
      const match = BUNDLE_DIR_RE.exec(ent.name);
      if (!match) continue;
      const bundleDay = match[1]!;
      if (bundleDay === today) continue;
      try {
        fs.rmSync(full, { recursive: true, force: true });
        purged++;
      } catch {
        /* ignore */
      }
    }
  }

  return purged;
}

function readInboxFile(filePath: string, entry: string, nowMs: number): MeetingBrief | null {
  const st = fs.statSync(filePath);
  if (!st.isFile() || st.size > MAX_FILE_BYTES) return null;
  const stem = entry.replace(/\.(json|md)$/i, '');
  const rawText = fs.readFileSync(filePath, 'utf8');
  if (entry.endsWith('.json')) {
    return normalizeMeetingBrief(JSON.parse(rawText) as Record<string, unknown>, stem, nowMs);
  }
  if (entry.endsWith('.md')) {
    return parseMarkdownBrief(rawText, stem, st.mtimeMs);
  }
  return null;
}

/** List today's upcoming/active meetings; marks any already-completed IDs dynamically. */
export function listUpcomingMeetings(baseDir = getDataDir(), nowMs = Date.now()): MeetingBrief[] {
  purgeStaleMeetings(baseDir, nowMs);
  const { inbox, inboxToday } = ensureDataDirs(baseDir, nowMs);
  const today = localDayKey(nowMs);
  const completedIds = new Set(listCompletedMeetings(baseDir, nowMs).map((m) => m.id));
  const byId = new Map<string, MeetingBrief>();

  // Scan both canonical inbox/YYYY-MM-DD/ and any manual flat files in inbox/.
  for (const dir of [inbox, inboxToday]) {
    let entries: string[];
    try {
      entries = fs.readdirSync(/*turbopackIgnore: true*/ dir);
    } catch {
      continue;
    }
    entries.sort((a, b) => (a.endsWith('.json') ? 1 : 0) - (b.endsWith('.json') ? 1 : 0));
    for (const entry of entries) {
      if (entry.endsWith('.tmp') || (!entry.endsWith('.json') && !entry.endsWith('.md'))) continue;
      try {
        const full = safeChildPath(dir, entry);
        const brief = readInboxFile(full, entry, nowMs);
        if (brief && brief.dayKey === today) {
          byId.set(brief.id, completedIds.has(brief.id) ? { ...brief, status: 'completed' } : brief);
        }
      } catch {
        /* skip malformed */
      }
    }
  }

  return [...byId.values()].sort((a, b) => {
    const ta = a.startTime ? Date.parse(a.startTime) : Number.MAX_SAFE_INTEGER;
    const tb = b.startTime ? Date.parse(b.startTime) : Number.MAX_SAFE_INTEGER;
    if (ta !== tb) return ta - tb;
    return b.updatedAt.localeCompare(a.updatedAt);
  });
}

/** Upsert a meeting brief atomically into inbox/YYYY-MM-DD/<eventId>.json. */
export function upsertMeetingBrief(input: Record<string, unknown>, baseDir = getDataDir(), nowMs = Date.now()): MeetingBrief {
  purgeStaleMeetings(baseDir, nowMs);
  const { inboxToday } = ensureDataDirs(baseDir, nowMs);
  const today = localDayKey(nowMs);
  const id = sanitizeMeetingId(input.id) || `mtg-${nowMs.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const target = safeChildPath(inboxToday, `${id}.json`);

  let existing: MeetingBrief | null = null;
  if (fs.existsSync(target)) {
    try {
      existing = readInboxFile(target, `${id}.json`, nowMs);
    } catch {
      existing = null;
    }
  }

  const merged: Record<string, unknown> = existing ? { ...existing, ...input, id } : { ...input, id };
  if (existing) {
    if (!input.title && existing.title) merged.title = existing.title;
    if (!input.startTime && !input.start && existing.startTime) merged.startTime = existing.startTime;
    if (!input.endTime && !input.end && existing.endTime) merged.endTime = existing.endTime;
    if (!input.meetingUrl && !input.url && existing.meetingUrl) merged.meetingUrl = existing.meetingUrl;
    if (!input.projectName && !input.project && existing.projectName) merged.projectName = existing.projectName;
    if (!input.hotContextFile && existing.hotContextFile) merged.hotContextFile = existing.hotContextFile;
    if (!input.projectMemory && !input.memory && existing.projectMemory) merged.projectMemory = existing.projectMemory;
    if (!input.attendees && existing.attendees) merged.attendees = existing.attendees;
    if (!input.iCalUID && existing.iCalUID) merged.iCalUID = existing.iCalUID;
    if (!input.recurringEventId && existing.recurringEventId) merged.recurringEventId = existing.recurringEventId;
  }

  const brief = normalizeMeetingBrief(merged, id, nowMs);
  if (!brief) throw new Error('Invalid meeting brief.');
  if (brief.dayKey !== today) {
    throw new Error(`Meeting belongs to ${brief.dayKey}, not today (${today}). Sidekick only queues today's meetings.`);
  }

  const tmp = safeChildPath(inboxToday, `${id}.json.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(brief, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, target);
  return brief;
}

export function deleteMeetingBrief(rawId: string, baseDir = getDataDir(), nowMs = Date.now()): boolean {
  const id = sanitizeMeetingId(rawId);
  if (!id) return false;
  const { inbox, inboxToday } = ensureDataDirs(baseDir, nowMs);
  let deleted = false;
  for (const dir of [inboxToday, inbox]) {
    for (const ext of ['.json', '.md']) {
      try {
        const p = safeChildPath(dir, `${id}${ext}`);
        if (fs.existsSync(p)) {
          fs.unlinkSync(p);
          deleted = true;
        }
      } catch {
        /* ignore */
      }
    }
  }
  return deleted;
}

export function getMeetingBrief(rawId: string, baseDir = getDataDir(), nowMs = Date.now()): MeetingBrief | null {
  const id = sanitizeMeetingId(rawId);
  if (!id) return null;
  return listUpcomingMeetings(baseDir, nowMs).find((m) => m.id === id) ?? null;
}

function yamlQuote(v: string): string {
  return JSON.stringify(v.replace(/[\r\n]+/g, ' ').trim());
}

/**
 * Save a completed meeting as the locked 4-file bundle:
 *   completed/YYYY-MM-DD_<eventId>/
 *     notes.md, ledger.json, transcript.txt, transcript.json
 * Never mutates inbox/ (the queued brief is left untouched; status is derived dynamically).
 */
export function saveCompletedMeeting(input: Record<string, unknown>, baseDir = getDataDir(), nowMs = Date.now()): CompletedMeeting {
  purgeStaleMeetings(baseDir, nowMs);
  const { completed } = ensureDataDirs(baseDir, nowMs);
  const id = sanitizeMeetingId(input.id) || `done-${nowMs.toString(36)}`;
  const today = localDayKey(nowMs);
  const startedAt = typeof input.startedAt === 'number' && Number.isFinite(input.startedAt) ? input.startedAt : nowMs;
  const endedAt = typeof input.endedAt === 'number' && Number.isFinite(input.endedAt) ? input.endedAt : nowMs;
  const title = cleanStr(input.title, 160) || cleanStr(input.projectName, 120) || 'Meeting';
  const projectName = cleanStr(input.projectName, 120) || title;
  const minutes = cleanStr(input.minutes, 400_000);
  const transcript = cleanStr(input.transcript, 1_500_000);
  const segments = cleanSegments(input.segments);
  const scratchpadNotes = cleanStr(input.scratchpadNotes, 40_000) || undefined;
  const meetingFocus = cleanStr(input.meetingFocus, 12_000);
  const attendees = cleanAttendees(input.attendees);
  const ledger = input.ledger && typeof input.ledger === 'object' ? (input.ledger as MeetingLedger) : null;
  const segmentCount = typeof input.segmentCount === 'number' && Number.isFinite(input.segmentCount)
    ? Math.max(0, Math.floor(input.segmentCount))
    : segments?.length ?? 0;
  const cardTelemetry = sanitizeCardTelemetry(input.cardTelemetry);
  const suppressedTriggers = sanitizeSuppressedTelemetry(input.suppressedTriggers);
  const brainTelemetry = sanitizeBrainTelemetry(input.brainTelemetry);
  const callTelemetry = sanitizeCallTelemetry(input.callTelemetry);
  const hasTelemetry = Array.isArray(input.cardTelemetry) || Array.isArray(input.suppressedTriggers);
  const telemetrySummary = hasTelemetry ? summarizeCardTelemetry(cardTelemetry, suppressedTriggers) : undefined;
  const cardCount =
    typeof input.cardCount === 'number' && Number.isFinite(input.cardCount)
      ? Math.max(0, Math.floor(input.cardCount))
      : cardTelemetry.length;
  const updatedAt = new Date(nowMs).toISOString();

  const record: CompletedMeeting = {
    id,
    dayKey: today,
    title,
    projectName,
    startedAt,
    endedAt,
    durationMs: Math.max(0, endedAt - startedAt),
    ...(attendees ? { attendees } : {}),
    minutes,
    transcript,
    ...(segments ? { segments } : {}),
    ledger,
    ...(scratchpadNotes ? { scratchpadNotes } : {}),
    meetingFocus,
    segmentCount,
    cardCount,
    ...(hasTelemetry ? { cardTelemetry, suppressedTriggers, telemetrySummary } : {}),
    ...(brainTelemetry ? { brainTelemetry } : {}),
    ...(callTelemetry ? { callTelemetry } : {}),
    updatedAt,
  };

  const bundleName = `${today}_${id}`;
  const bundleDir = safeChildPath(completed, bundleName);
  fs.mkdirSync(bundleDir, { recursive: true, mode: 0o700 });

  const writeAtomic = (filename: string, content: string) => {
    const dest = safeChildPath(bundleDir, filename);
    const tmp = safeChildPath(bundleDir, `${filename}.tmp`);
    fs.writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, dest);
  };

  // 1. notes.md with YAML frontmatter (easy to ingest into any notes tool)
  const attendeesYaml = attendees?.length
    ? `attendees:\n${attendees.map((a) => `  - ${yamlQuote(a.email ? `${a.name} <${a.email}>` : a.name)}`).join('\n')}`
    : 'attendees: []';
  const notesMd = [
    '---',
    `eventId: ${yamlQuote(record.id)}`,
    `title: ${yamlQuote(record.title)}`,
    `date: ${yamlQuote(record.dayKey)}`,
    `startTime: ${yamlQuote(new Date(record.startedAt).toISOString())}`,
    `endTime: ${yamlQuote(new Date(record.endedAt).toISOString())}`,
    `projectName: ${yamlQuote(record.projectName)}`,
    attendeesYaml,
    'status: "completed"',
    `generatedAt: ${yamlQuote(updatedAt)}`,
    '---',
    '',
    record.minutes || `# ${record.title}`,
    record.scratchpadNotes ? `\n---\n\n## My Live Notes\n\n${record.scratchpadNotes}` : '',
    '',
  ].join('\n');
  writeAtomic('notes.md', notesMd);

  // 2. ledger.json (preserves all 9 locked keys + strictly additive closed-loop telemetry)
  const ledgerPayload = {
    summary: record.ledger?.summary ?? '',
    currentTopic: record.ledger?.currentTopic ?? '',
    closedTopics: record.ledger?.closedTopics ?? [],
    decisions: record.ledger?.decisions ?? [],
    actionItems: record.ledger?.actionItems ?? [],
    openQuestions: record.ledger?.openQuestions ?? [],
    nextSteps: (record.ledger?.actionItems ?? []).map((a) => `${a.owner}: ${a.task}${a.due ? ` (due ${a.due})` : ''}`),
    room: record.ledger?.room ?? null,
    myNotes: record.scratchpadNotes ?? '',
    ...(hasTelemetry
      ? {
          telemetrySchemaVersion: TELEMETRY_SCHEMA_VERSION,
          telemetrySummary,
          cardTelemetry,
          suppressedTriggers,
        }
      : {}),
    ...(brainTelemetry ? { brainTelemetry } : {}),
    ...(callTelemetry ? { callTelemetry } : {}),
  };
  writeAtomic('ledger.json', JSON.stringify(ledgerPayload, null, 2));

  // 3. transcript.txt
  writeAtomic('transcript.txt', record.transcript);

  // 4. transcript.json
  const txPayload = {
    schemaVersion: 1,
    id: record.id,
    date: record.dayKey,
    title: record.title,
    projectName: record.projectName,
    startedAt: record.startedAt,
    endedAt: record.endedAt,
    durationMs: record.durationMs,
    attendees: record.attendees ?? [],
    meetingFocus: record.meetingFocus,
    segmentCount: record.segmentCount,
    cardCount: record.cardCount,
    updatedAt: record.updatedAt,
    segments: record.segments ?? [],
  };
  writeAtomic('transcript.json', JSON.stringify(txPayload, null, 2));

  return record;
}

/** List today's completed meetings, newest first. */
export function listCompletedMeetings(baseDir = getDataDir(), nowMs = Date.now()): CompletedMeeting[] {
  purgeStaleMeetings(baseDir, nowMs);
  const { completed } = ensureDataDirs(baseDir, nowMs);
  const today = localDayKey(nowMs);
  const out: CompletedMeeting[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(/*turbopackIgnore: true*/ completed, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const match = BUNDLE_DIR_RE.exec(ent.name);
    if (!match) continue;
    try {
      const full = safeChildPath(completed, ent.name);
      const rec = readBundleFromDir(full, ent.name);
      if (!rec) continue;
      if (rec.dayKey === today) {
        out.push(rec);
      }
    } catch {
      /* skip */
    }
  }
  return out.sort((a, b) => b.endedAt - a.endedAt);
}

export function getCompletedMeeting(rawId: string, baseDir = getDataDir(), nowMs = Date.now()): CompletedMeeting | null {
  const id = sanitizeMeetingId(rawId);
  if (!id) return null;
  return listCompletedMeetings(baseDir, nowMs).find((m) => m.id === id) ?? null;
}

export function deleteCompletedMeeting(rawId: string, baseDir = getDataDir(), nowMs = Date.now()): boolean {
  const id = sanitizeMeetingId(rawId);
  if (!id) return false;
  const { completed } = ensureDataDirs(baseDir, nowMs);
  const today = localDayKey(nowMs);
  const bundleDir = safeChildPath(completed, `${today}_${id}`);
  if (!fs.existsSync(bundleDir)) return false;
  fs.rmSync(bundleDir, { recursive: true, force: true });
  return true;
}
