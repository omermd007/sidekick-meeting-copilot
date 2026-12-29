// Saved project profiles + selected model (browser localStorage). The keys are
// unchanged from v3, so existing saved profiles carry over.
import type { ProjectProfile } from '../types.ts';
import { AVAILABLE_MODELS, DEFAULT_MODEL_ID } from '../types.ts';

export const PROFILES_KEY = 'sidekick_project_profiles';
export const MODEL_KEY = 'sidekick_selected_model';
export const SCRIPT_SIZE_KEY = 'sidekick_script_size';
export const VERIFIED_MODE_KEY = 'sidekick_verified_mode';
export const SAFETY_NET_KEY = 'sidekick_safety_net';
export const NEW_PROFILE_ID = 'custom_new';

export const DEFAULT_PROJECT_PROFILES: ProjectProfile[] = [
  {
    id: 'general-meeting',
    name: 'General Meeting',
    projectGoal:
      'Help me contribute confidently in this meeting: answer questions directly, keep us on the agenda, flag risks or gaps nobody is mentioning, and suggest good follow-up questions.',
    projectMemory: `# Project Memory: General Meeting
## About this meeting
- Purpose: <what this meeting is for>
- Who usually attends: <names, roles, organizations>

## Background
- <key context, history, and decisions made so far>

## What I bring
- <your expertise, offerings, or the outcomes you can help with>

## Constraints & sensitivities
- <budget, timelines, policies, or topics to avoid>`,
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'client-call',
    name: 'Client / Sales Call',
    projectGoal:
      'Help me run a strong client call: uncover their real needs and decision process, connect their pain points to what we offer, handle objections honestly, and leave with clear next steps.',
    projectMemory: `# Project Memory: Client / Sales Call
## Client
- Company: <client name, industry, size>
- Stakeholders: <name, role, what they care about>

## What we offer
- <product / service / capability 1 and the outcome it delivers>
- <product / service / capability 2 and the outcome it delivers>
- Proof points: <customer results, numbers, references>

## Where things stand
- Stage: <discovery / proposal / negotiation / renewal>
- Open questions: <budget, timeline, decision maker, competitors>

## Guardrails
- Pricing and discounts I can commit to: <limits>
- Things not to promise: <out-of-scope items>`,
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
];

function isProfile(p: unknown): p is ProjectProfile {
  if (!p || typeof p !== 'object') return false;
  const r = p as Record<string, unknown>;
  return typeof r.id === 'string' && typeof r.name === 'string' && typeof r.projectGoal === 'string' && typeof r.projectMemory === 'string';
}

export function loadProfiles(): ProjectProfile[] {
  try {
    const raw = localStorage.getItem(PROFILES_KEY);
    if (!raw) return DEFAULT_PROJECT_PROFILES;
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      const valid = parsed.filter(isProfile).map((p) => ({
        ...p,
        keyterms: Array.isArray(p.keyterms) ? p.keyterms.filter((t): t is string => typeof t === 'string') : undefined,
      }));
      if (valid.length) return valid;
    }
  } catch {
    /* corrupted or blocked storage → defaults */
  }
  return DEFAULT_PROJECT_PROFILES;
}

export function saveProfiles(profiles: ProjectProfile[]): boolean {
  try {
    localStorage.setItem(PROFILES_KEY, JSON.stringify(profiles));
    return true;
  } catch {
    return false;
  }
}

export function loadModel(): string {
  try {
    const saved = localStorage.getItem(MODEL_KEY);
    if (saved && AVAILABLE_MODELS.some((m) => m.id === saved)) return saved;
  } catch {
    /* ignore */
  }
  return DEFAULT_MODEL_ID;
}

export function saveModel(id: string) {
  try {
    localStorage.setItem(MODEL_KEY, id);
  } catch {
    /* ignore */
  }
}

export function loadScriptSize(): number {
  try {
    const v = Number(localStorage.getItem(SCRIPT_SIZE_KEY));
    if (v >= 14 && v <= 30) return v;
  } catch {
    /* ignore */
  }
  return 18;
}

export function saveScriptSize(px: number) {
  try {
    localStorage.setItem(SCRIPT_SIZE_KEY, String(px));
  } catch {
    /* ignore */
  }
}

export function loadVerifiedMode(): boolean {
  try {
    const raw = localStorage.getItem(VERIFIED_MODE_KEY);
    if (raw === '0' || raw === 'false') return false;
    if (raw === '1' || raw === 'true') return true;
  } catch {
    /* ignore */
  }
  return true;
}

export function saveVerifiedMode(enabled: boolean) {
  try {
    localStorage.setItem(VERIFIED_MODE_KEY, enabled ? '1' : '0');
  } catch {
    /* ignore */
  }
}

export function loadSafetyNet(): boolean {
  try {
    const raw = localStorage.getItem(SAFETY_NET_KEY);
    if (raw === '0' || raw === 'false') return false;
    if (raw === '1' || raw === 'true') return true;
  } catch {
    /* ignore */
  }
  return true;
}

export function saveSafetyNet(enabled: boolean) {
  try {
    localStorage.setItem(SAFETY_NET_KEY, enabled ? '1' : '0');
  } catch {
    /* ignore */
  }
}

// ─── Transcript / center splitter (v3 behavior: percent, 15–85, double-click → 50) ───

export const SPLIT_KEY = 'sidekick_split_percent';
export const SPLIT_DEFAULT = 50;

export function clampSplit(percent: number): number {
  if (!Number.isFinite(percent)) return SPLIT_DEFAULT;
  return Math.min(85, Math.max(15, percent));
}

export function loadSplit(): number {
  try {
    const raw = localStorage.getItem(SPLIT_KEY);
    if (raw !== null) return clampSplit(Number(raw));
  } catch {
    /* ignore */
  }
  return SPLIT_DEFAULT;
}

export function saveSplit(percent: number) {
  try {
    localStorage.setItem(SPLIT_KEY, String(Math.round(clampSplit(percent) * 10) / 10));
  } catch {
    /* ignore */
  }
}
