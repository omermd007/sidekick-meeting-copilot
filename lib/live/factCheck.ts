// Cost-gated post-turn Safety Net engine: silently audits the user's own spoken turns
// ONLY when they contain concrete factual or technical claims AND do not simply echo a
// recently verified Sidekick card. Plain TS, testable in Node with a fake fetch.
import type { ConsultantCard, FactCheckAlert, Utterance } from '../../types.ts';
import { identityFields, type IdentityFields } from '../identity.ts';
import { newId } from '../ids.ts';
import type { Store } from '../store.ts';
import { containment, jaccard, tokens, wordCount } from '../text.ts';
import { isQuestion } from '../triggerPolicy.ts';

export interface FactCheckState {
  alerts: FactCheckAlert[];
  checking: boolean;
  lastCheckedAt: number;
}

export const EMPTY_FACTCHECK: FactCheckState = { alerts: [], checking: false, lastCheckedAt: 0 };

export const DEFAULT_FACTCHECK_COOLDOWN_MS = 30_000;
const VERIFIED_CARD_WINDOW_MS = 120_000;
const MAX_ALERTS = 5;

const TECHNICAL_SIGNAL =
  /\b(vpc|psc|psc-?i|alb|nlb|neg|cloud run|agent engine|agent builder|vertex|discovery engine|bigquery|bigtable|spanner|gke|dataflow|dataplex|pub\/?sub|cloud sql|cloud dns|private dns|interconnect|direct connect|cloud nat|cloud armor|vpc-?sc|vpc service controls|service perimeter|direct vpc egress|vpc connector|network attachment|subnet|rfc\s*1918|vip|cidr|ingress|egress|firewall|oidc|wif|workload identity|service account|service agent|iam|kms|cmek|control plane|data plane|admin api|mcp|webhook|quota|rate limit|sla|sku|bigquery slots?|slot autoscaling|slot reservations?|autoscaling|gemini|private ip|public internet|load balancer|serverless)\b/i;

/** Domain-neutral factual claims: hard numbers, money, and commercial / legal / policy terms. */
const FACTUAL_SIGNAL =
  /(?:\d[\d,.]*\s*(?:%|percent\b|million\b|billion\b|thousand\b|gb\b|tb\b|ms\b|users?\b|seats?\b|licen[cs]es?\b)|[$€£¥]\s?\d|\b(?:pric(?:e|es|ing)|fees?|discount|budget|contract(?:ual)?|clause|warranty|liability|indemnit(?:y|ies)|regulat(?:ion|ions|ory)|complian(?:ce|t)|certif(?:ied|ication)|licens(?:e|ing)|deadline|guarantee[d]?|statute|gdpr|hipaa|soc\s*2|iso\s*\d{3,5}|tax(?:es)?|revenue|margin|interest\s+rate|api|sdk|encryption)\b)/i;

export interface FactCheckGateInput {
  enabled: boolean;
  utterance: Pick<Utterance, 'channel' | 'text'>;
  recentCards: readonly ConsultantCard[];
  now: number;
  lastCheckedAt: number;
  cooldownMs?: number;
}

/**
 * Pure 4-layer cost gate so the safety net only fires when the user ad-libs a
 * substantive factual or technical claim:
 *  1. Safety net enabled & speaker is 'you'
 *  2. Substantive statement (≥ 15 words, not a short question) with a concrete factual or technical signal (numbers, money, rules, systems)
 *  3. Does NOT echo a recently verified Sidekick card (prevents redundant double-checking)
 *  4. Respects cooldown window (default 30 s)
 */
export function shouldFactCheckUtterance(input: FactCheckGateInput): boolean {
  if (!input.enabled) return false;
  if (input.utterance.channel !== 'you') return false;
  const text = input.utterance.text.trim();
  const wc = wordCount(text);
  if (wc < 15) return false;
  if (wc < 28 && isQuestion(text)) return false;
  if (!TECHNICAL_SIGNAL.test(text) && !FACTUAL_SIGNAL.test(text)) return false;

  const cooldown = input.cooldownMs ?? DEFAULT_FACTCHECK_COOLDOWN_MS;
  if (input.lastCheckedAt > 0 && input.now - input.lastCheckedAt < cooldown) return false;

  // Skip if the user is reading back a recently verified card verbatim/closely.
  const uTokens = tokens(text);
  if (uTokens.length > 0) {
    for (const card of input.recentCards) {
      if (input.now - card.createdAt > VERIFIED_CARD_WINDOW_MS) continue;
      if (!card.verified && card.grounding !== 'docs') continue;
      const cTokens = tokens(`${card.gist} ${card.script}`);
      if (cTokens.length === 0) continue;
      if (containment(uTokens, cTokens) >= 0.45 || jaccard(uTokens, cTokens) >= 0.3) {
        return false;
      }
    }
  }

  return true;
}

export interface FactCheckContext extends IdentityFields {
  enabled: boolean;
  projectGoal: string;
  projectMemory: string;
  briefing: string;
  transcript: string;
  recentCards: readonly ConsultantCard[];
}

export interface FactCheckEngineDeps {
  store: Store<FactCheckState>;
  getContext: () => FactCheckContext;
  fetch?: typeof fetch;
  now?: () => number;
  endpoint?: string;
  cooldownMs?: number;
}

export interface FactCheckEngine {
  onUtterance: (u: Utterance) => void;
  dismiss: (id: string) => void;
  clear: () => void;
  abort: () => void;
}

export function createFactCheckEngine(deps: FactCheckEngineDeps): FactCheckEngine {
  const store = deps.store;
  const doFetch = deps.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const now = deps.now ?? Date.now;
  const endpoint = deps.endpoint ?? '/api/factcheck';
  const cooldownMs = deps.cooldownMs ?? DEFAULT_FACTCHECK_COOLDOWN_MS;

  let controller: AbortController | null = null;

  return {
    onUtterance(u) {
      if (controller) return; // single-flight: never pile up concurrent audits
      const ctx = deps.getContext();
      const t = now();
      if (
        !shouldFactCheckUtterance({
          enabled: ctx.enabled,
          utterance: u,
          recentCards: ctx.recentCards,
          now: t,
          lastCheckedAt: store.get().lastCheckedAt,
          cooldownMs,
        })
      ) {
        return;
      }

      const ctrl = new AbortController();
      controller = ctrl;
      store.set((s) => ({ ...s, checking: true, lastCheckedAt: t }));

      void (async () => {
        try {
          const res = await doFetch(endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              utterance: u.text,
              ...identityFields(ctx),
              transcript: ctx.transcript,
              projectGoal: ctx.projectGoal,
              projectMemory: ctx.projectMemory,
              briefing: ctx.briefing,
            }),
            signal: ctrl.signal,
          });
          if (!res.ok) return;
          const data = (await res.json().catch(() => null)) as {
            alert?: { claim?: string; correction?: string; say?: string; sources?: string[] } | null;
          } | null;
          if (ctrl.signal.aborted || !data?.alert?.correction || !data?.alert?.say) return;

          const alert: FactCheckAlert = {
            id: newId('fc'),
            claim: data.alert.claim || u.text.slice(0, 120),
            correction: data.alert.correction,
            say: data.alert.say,
            ...(Array.isArray(data.alert.sources) && data.alert.sources.length ? { sources: data.alert.sources } : {}),
            createdAt: now(),
          };
          store.set((s) => ({
            ...s,
            alerts: [alert, ...s.alerts].slice(0, MAX_ALERTS),
          }));
        } catch {
          // Silent by design: background safety net never interrupts or shows error banners.
        } finally {
          if (controller === ctrl) controller = null;
          store.set((s) => (s.checking ? { ...s, checking: false } : s));
        }
      })();
    },

    dismiss(id) {
      store.set((s) => ({
        ...s,
        alerts: s.alerts.map((a) => (a.id === id ? { ...a, dismissed: true } : a)),
      }));
    },

    clear() {
      controller?.abort();
      controller = null;
      store.set(EMPTY_FACTCHECK);
    },

    abort() {
      controller?.abort();
      controller = null;
      store.set((s) => (s.checking ? { ...s, checking: false } : s));
    },
  };
}
