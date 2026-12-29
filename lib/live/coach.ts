// Deliberate Coach engine: streams /api/coach (Gemini 4 Neon + Google Search
// claim verification) only when the user clicks the Coach button (or presses ⌥K).
// Plain TS, no React closures, testable in Node with a fake fetch.
import type { CoachAnalysis } from '../../types.ts';
import type { IdentityFields } from '../identity.ts';
import { newId } from '../ids.ts';
import type { Store } from '../store.ts';

export interface CoachState {
  analyses: CoachAnalysis[];
  streaming: boolean;
}

export const EMPTY_COACH: CoachState = { analyses: [], streaming: false };

export interface CoachContext extends IdentityFields {
  projectName?: string;
  projectSlug?: string;
  hotContextFile?: string;
  hotContext?: string;
  projectGoal: string;
  projectMemory: string;
  briefing: string;
  ledger: string;
  room: string;
  transcript: string;
}

export interface CoachEngineDeps {
  store: Store<CoachState>;
  getContext: () => CoachContext;
  fetch?: typeof fetch;
  now?: () => number;
  scheduleRender?: (fn: () => void) => void;
  endpoint?: string;
}

export interface CoachEngine {
  analyze: (focus?: string) => Promise<void>;
  stop: () => void;
  clear: () => void;
}

const MAX_FOCUS_CHARS = 1_000;

function parseCoachBrainHeaders(headers: Headers): { retrievalMs?: number; retrievedChunks?: string[] } {
  const rawMs = headers.get('X-Sidekick-Brain-Ms');
  const parsedMs = rawMs !== null ? Number(rawMs) : Number.NaN;
  const retrievalMs = Number.isFinite(parsedMs) && parsedMs >= 0 ? Math.round(parsedMs * 100) / 100 : undefined;
  let retrievedChunks: string[] | undefined;
  const rawChunks = headers.get('X-Sidekick-Brain-Chunks');
  if (rawChunks) {
    try {
      const decoded = JSON.parse(decodeURIComponent(rawChunks)) as unknown;
      if (Array.isArray(decoded)) {
        const clean = decoded.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).slice(0, 8);
        if (clean.length > 0) retrievedChunks = clean;
      }
    } catch {
      /* ignore */
    }
  }
  return {
    ...(retrievalMs !== undefined ? { retrievalMs } : {}),
    ...(retrievedChunks ? { retrievedChunks } : {}),
  };
}

export function createCoachEngine(deps: CoachEngineDeps): CoachEngine {
  const store = deps.store;
  const doFetch = deps.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const now = deps.now ?? Date.now;
  const render = deps.scheduleRender ?? ((fn: () => void) => fn());
  const endpoint = deps.endpoint ?? '/api/coach';
  let controller: AbortController | null = null;

  function patchAnalysis(id: string, patch: Partial<CoachAnalysis>) {
    store.set((s) => ({
      ...s,
      analyses: s.analyses.map((a) => (a.id === id ? { ...a, ...patch } : a)),
    }));
  }

  return {
    async analyze(rawFocus) {
      if (store.get().streaming) return;
      const focus = rawFocus?.trim().slice(0, MAX_FOCUS_CHARS) || undefined;
      const entry: CoachAnalysis = {
        id: newId('coach'),
        content: '',
        createdAt: now(),
        ...(focus ? { focus } : {}),
        pending: true,
      };
      store.set((s) => ({ analyses: [entry, ...s.analyses], streaming: true }));

      const ctrl = new AbortController();
      controller = ctrl;
      let content = '';
      let model = 'google/gemini-4-neon';
      let renderQueued = false;
      const flush = () => {
        renderQueued = false;
        patchAnalysis(entry.id, { content, model });
      };

      try {
        const res = await doFetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...deps.getContext(), ...(focus ? { focus } : {}) }),
          signal: ctrl.signal,
        });
        if (!res.ok || !res.body) {
          const data = (await res.json().catch(() => ({}))) as { error?: unknown };
          throw new Error(typeof data.error === 'string' && data.error.trim() ? data.error : 'Coach could not analyze the transcript. Try again.');
        }
        model = res.headers.get('X-Sidekick-Model') ?? model;
        const brainMeta = parseCoachBrainHeaders(res.headers);
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          content += decoder.decode(value, { stream: true });
          if (!renderQueued) {
            renderQueued = true;
            render(flush);
          }
        }
        content += decoder.decode();
        patchAnalysis(entry.id, {
          content: content.trim() || 'No analysis was generated.',
          pending: false,
          model,
          ...brainMeta,
        });
      } catch (err) {
        const aborted =
          (err instanceof DOMException && err.name === 'AbortError') ||
          (err instanceof Error && (err.name === 'AbortError' || err.name === 'ResponseAborted'));
        if (aborted) {
          patchAnalysis(entry.id, {
            content: content.trim() ? `${content.trim()} …` : 'Stopped.',
            pending: false,
            model,
          });
        } else {
          const message = err instanceof Error && err.message ? err.message : 'Coach could not analyze the transcript. Try again.';
          patchAnalysis(entry.id, {
            content: content.trim() ? `${content.trim()}\n\n(Analysis interrupted: ${message})` : message,
            pending: false,
            error: !content.trim(),
            model,
          });
        }
      } finally {
        if (controller === ctrl) controller = null;
        store.set((s) => ({ ...s, streaming: false }));
      }
    },
    stop() {
      controller?.abort();
    },
    clear() {
      controller?.abort();
      store.set(EMPTY_COACH);
    },
  };
}
