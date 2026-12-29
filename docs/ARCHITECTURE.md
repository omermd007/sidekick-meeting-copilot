# Sidekick (Meeting Copilot) — System Architecture & Engineering Guide

> **Version:** v4 (Extended Brain, Two-Stage Proactive Engine & Closed-Loop Self-Evaluation)  
> **Stack:** Next.js 16 (App Router, Turbopack), React 19, TypeScript, Tailwind CSS, Deepgram Nova-3, `@google/genai` (Gemini 3.5 / 3.8 / 4), Node.js built-in `node:sqlite` (FTS5)

Sidekick is a local-first, low-latency AI meeting copilot built for live meetings, client calls, and working sessions across any domain. It transcribes both your microphone and meeting audio in real time, tracks who is in the room and what has been decided, surfaces concise first-person teleprompter cards proactively and reactively, optionally grounds answers in a local **2-Tier Extended Brain**, and instruments every call with closed-loop telemetry for daily self-evaluation and staged improvements.

---

## Table of Contents

1. [End-to-End Architecture](#1-end-to-end-architecture)
2. [Audio Capture & Live Transcription](#2-audio-capture--live-transcription)
3. [Two-Stage Proactive Trigger Engine & Anti-Spam Controls](#3-two-stage-proactive-trigger-engine--anti-spam-controls)
4. [Model Routing, Smart Search Gating & Caching](#4-model-routing-smart-search-gating--caching)
5. [Local Meetings Store & Optional 2-Tier Extended Brain](#5-local-meetings-store--optional-2-tier-extended-brain)
6. [On-Demand Coach, Whisper Chat, Diagram Upload & Safety Net](#6-on-demand-coach-whisper-chat-diagram-upload--safety-net)
7. [Live UX, Spoken-Text Hygiene & Keyboard Shortcuts](#7-live-ux-spoken-text-hygiene--keyboard-shortcuts)
8. [Closed-Loop Telemetry & Automated Daily Self-Evaluation](#8-closed-loop-telemetry--automated-daily-self-evaluation)
9. [Directory Map](#9-directory-map)
10. [Configuration & Environment Variables](#10-configuration--environment-variables)
11. [Security Model & Verification](#11-security-model--verification)

---

## 1. End-to-End Architecture

All real-time orchestration lives in plain TypeScript modules under `lib/live/` backed by tiny external stores (`lib/store.ts`). React components subscribe via `useSyncExternalStore` so streaming tokens and audio meter ticks never trigger full-page re-renders.

```mermaid
flowchart LR
  subgraph Audio["Audio & Transcription"]
    MIC["Mic (ch0: You)"] --> CAP["Audio Capture\n(Chrome Tab AudioWorklet\nor macOS Core Audio Tap)"]
    TAB["Meeting Audio (ch1: Them)"] --> CAP
    CAP --> DG["Deepgram Nova-3\n(WebSocket, 16 kHz)"]
    DG --> ASM["Transcript Assembler\n(echo & reconnect dedupe)"]
  end

  subgraph Engine["Plain-TS Live Session Engine (lib/live/)"]
    ASM --> TRG["Trigger Engine\n(Room Sense · Direct Q ·\nStage-1 Proactive · Timer)"]
    TRG -->|"Stage-1 Probe"| S1["/api/advice/score\n(Gemini 3.5 Flash-Lite)"]
    TRG -->|"Card Request"| ADV["Advisor & Sentinel Gate\n(/api/advice)"]
    ASM --> LED["Ledger Engine\n(/api/ledger)"]
    ASM --> FC["Off-Script Fact-Check\n(/api/factcheck)"]
    UI["React UI + PiP HUD"] <-->|"Stores"| Engine
    UI -->|"⌥K"| COACH["Coach Engine\n(/api/coach · Gemini 4 Neon)"]
    UI -->|"⌘K"| CHAT["Whisper Chat\n(/api/chat)"]
    UI -->|"⌘V"| DIAG["Diagram Distiller\n(/api/diagram)"]
  end

  subgraph Brain["Optional Local 2-Tier Extended Brain (~/.sidekick-brain/)"]
    LB["Local Folder\nhot/*.md + sidekick-brain.sqlite"]
    LB -->|"Tier 1 (<2 ms)\nDeduplicated Static Prefix"| SETUP["/api/setup"]
    LB -->|"Tier 2 (<10 ms)\nRead-Only FTS5 Isolated"| ADV
    LB -->|"Tier 2 (<10 ms)"| COACH
  end

  subgraph Loop["Closed-Loop Telemetry & Self-Eval"]
    UI -->|"End Meeting"| ARCH["completed/YYYY-MM-DD_<id>/\nnotes.md · ledger.json · transcript.*"]
    ARCH -->|"npm run eval:daily"| EVAL["Daily Self-Eval\n(Gemini 4 Neon Judge)"]
    EVAL --> STAGED["~/.sidekick/staged-improvements/\ndaily-report.md · staged-proposals.json"]
  end
```

---

## 2. Audio Capture & Live Transcription

| Component | Path | Responsibility |
|---|---|---|
| Browser Capture | `lib/audio/capture.ts` | Captures mic (`ch0`) + Chrome tab audio (`ch1`) as stereo 16 kHz PCM via AudioWorklet. |
| macOS Native Capture | `lib/audio/nativeCapture.ts`, `native/sidekick-audio/`, `native/sidekick-mac/`, `lib/native/runner.ts` | Optional Core Audio Process Tap (no tab picker) + macOS Accessibility active-speaker sampling (`lib/callNames/`). Automatically falls back to Chrome Tab Share if blocked by corporate endpoint policy. |
| Resilient WebSocket | `lib/deepgram/socket.ts`, `lib/deepgram/params.ts` | Streams to Deepgram `nova-3` with automatic reconnect, keyterm boosting (`lib/keyterms.ts`, `lib/vocab.ts`), and replay buffer deduplication. |
| Transcript Assembler | `lib/deepgram/assembler.ts`, `lib/echoDedupe.ts` | Splits finalized chunks into per-speaker runs, strips acoustic speaker-to-mic echo, tracks mean word confidence, and emits `Utterance` events (`speech_final` + `UtteranceEnd` backstop). |

---

## 3. Two-Stage Proactive Trigger Engine & Anti-Spam Controls

Sidekick replaces reactive timer/regex-only prompting with a **layered trigger priority pipeline** (`lib/triggerPolicy.ts`, `lib/proactivePolicy.ts`, `lib/live/triggerEngine.ts`):

### Trigger Priority Order
1. **`manual` (`⌘↵` Answer Now)** — Always fires immediately (exempt from automated cooldowns).
2. **`question_detected`** — Explicit or implicit questions from remote speakers (or any speaker in mic-only mode).
3. **`room_signal` (Room Sense)** — Audience cues (`lib/audienceSignals.ts`): `newcomer`, `context_request`, `lost`, `roster_request`, `self_framing`, `coach_nudge`.
4. **`proactive` (Two-Stage "Shine" Engine)** — High-leverage executive openings scored `>= 4/5`.
5. **`timer`** — Quiet 120 s fallback only when idle and `>= 40` new words arrived.

### Stage-1 Proactive Scorer (`/api/advice/score`)
Substantive non-question remote turns (`>= 12` words or `>= 35` accumulated remote words, spaced `>= 10 s` apart) are scored by **`gemini-3.5-flash-lite`** (`ThinkingLevel.MINIMAL`, strict JSON schema, ~250–800 ms) on a **1–5 signal bar** across 4 semantic card types:
- **`direct_question`** — Implicit/explicit technical or project ask.
- **`value_pitch`** — "Lightbulb / Shine" moment tying a pain point or bottleneck to a concrete capability, offering, or idea from your project memory and role.
- **`decision_drift`** — Discussion contradicting `projectGoal`, locked topics, scope boundaries (score 5/5), or settled ledger decisions.
- **`architecture_risk`** — Unspoken technical, delivery, dependency, compliance, or uncommitted launch-date risk conflicting with open blockers (score 5/5).

Only candidates with **`score >= 4`** proceed to Stage-2 (`/api/advice`). Stage-2 can still abort cleanly via `NO_ACTION_NEEDED` (intercepted by the streaming sentinel gate in `lib/streamGate.ts` before any UI flicker).

### False-Call & Anti-Spam Guardrails
- **Question Hygiene (`lib/triggerPolicy.ts`):** Suppresses trailing rhetorical confirmation tags (`"Right?"`, `"Yeah?"`, `"Okay?"`), social/screen-share fillers (`"Sorry?"`, `"Remember that?"`, `"Can you see my screen?"`, `"Do you wanna take a look..."`), mid-sentence ASR fragments (`"Will you talk to a"`, `"is that still"`), and questions explicitly addressed to another named peer (`"Raj, did you..."`, `"Priya, can you..."`) — while whitelisting direct handoffs to your configured first name (`lib/identity.ts`).
- **Cross-Trigger Storm Protection (`lib/proactivePolicy.ts`, `lib/live/triggerEngine.ts`, `lib/live/advisor.ts`):**
  - Every finished card (including `manual`) registers into semantic topic cooldowns (**180 s** for `value_pitch`, `decision_drift`, `architecture_risk`; **60 s** for `direct_question`; **300 s** when marked **Noise**).
  - **15 s** automated post-fire pacing window across triggers (`manual` stays exempt).
  - Queued questions that semantically overlap the card that just finished are dropped automatically.
  - Compact history of the **last 10 shown cards** (gists for all 10, full scripts for last 2, plus `USER MARKED NOISE` flags) is passed to both Stage-1 and Stage-2 for stateful deduplication.

---

## 4. Model Routing, Smart Search Gating & Caching

### Per-Path Model Matrix (`lib/grounding.ts`, `app/api/advice/route.ts`)

| Path | Default Model | Thinking Level | Live Google Search | Why |
|---|---|---|---|---|
| **Stage-1 Proactive Scorer** (`/api/advice/score`) | `gemini-3.5-flash-lite` | `MINIMAL` | No | Fast structured JSON 1–5 gate (~300–800 ms). |
| **Reactive Questions / Manual (Memory-Answerable)** | `gemini-4-helium` (default) | `MINIMAL` | **Skipped** | Fastest Gemini 4 (~0.7 s TTFT), natural spoken voice, shares implicit cache with proactive cards. |
| **Verified External Fact / Spec Questions** | `gemini-4-helium` | `LOW` | **Attached** (+ Beat-1 clarifier) | Triggered only when `Verified` mode is ON **and** `needsLiveDocsSearch()` detects a concrete external spec/fact/quota/docs query. |
| **Proactive Stage-2 "Shine" Cards** | `gemini-4-helium` | `MINIMAL` | No | Sharp consultant phrasing sharing the same warm implicit prompt cache as reactive cards. |
| **On-Demand Coach (`⌥K`)** | `gemini-4-neon` | `LOW` | Yes | Deep transcript audit & live claim/quota fact-checking. |
| **Background Ledger & Room Sense** | `gemini-3.5-flash-lite` | `MINIMAL` | No | Low-cost rolling summary, decisions, action items, audience model. |
| **Off-Script Safety Net** (`/api/factcheck`) | `gemini-3.8-flash` | `LOW` | Yes | Cost-gated post-turn fact check on your own off-script technical claims. |
| **OpenRouter Fallback** | Claude 5.5 Sonnet/Haiku, GPT-4.1 Mini, DeepSeek V3.2 | Configurable | No | Seamless fallback for non-Google models or when `GEMINI_API_KEY` is absent. |

### Prompt Caching & Context Deduplication
- **Gemini 4 Implicit Caching:** Gemini 4 models automatically apply Implicit Caching at `>= 4,096` input tokens when the static `systemInstruction` prefix is byte-identical across turns. Sidekick places static context (`MEETING FOCUS`, `ACCOUNT HOT PACK`, deduplicated `PROJECT MEMORY`, `DOCUMENT BRIEFING`) strictly in `systemInstruction`, and dynamic per-turn context (`MEETING LEDGER`, `WHO IS IN THE ROOM`, `RETRIEVED ARCHIVE SNIPPETS`, `RECENT CARDS`, `TRANSCRIPT`) strictly in the `user` message.
- **Hot-Pack Deduplication (`lib/brain/dedupeMemory.ts`):** When a Tier-1 hot pack (`~24 KB`) is auto-loaded, overlapping Sync Board / State File sections in `projectMemory` (`>= 40%` substantive line overlap) are stripped deterministically while preserving unique custom profile notes and uploaded files — cutting prompt size by ~50–70% without losing unique context.

---

## 5. Local Meetings Store & Optional 2-Tier Extended Brain

### Local Today-Only Meetings Store (`lib/meetingsStore.ts`, `lib/dayKey.ts`)
Sidekick stores today's queued briefs and finished meeting archives locally under `~/.sidekick/` (override via `SIDEKICK_DATA_DIR`):
- **`bridge/inbox/YYYY-MM-DD/<id>.json`** — Queued meeting briefs added via the **Add meeting** dialog (or dropped in as `.json`/`.md` files locally). Supports `meetingFocus`, `projectMemory`, `hotContextFile`, `attendees`, and `keyterms`.
- **`bridge/completed/YYYY-MM-DD_<id>/`** — Finished meeting 4-file bundles: `notes.md`, `ledger.json`, `transcript.txt`, `transcript.json`.
- **Fresh Daily Tab:** Local calendar rollover (machine timezone by default, overridable via `SIDEKICK_TZ`) automatically purges prior-day inbox folders and prior-day completed bundles.

### Optional Local Extended Brain (`~/.sidekick-brain/`)
If you populate `~/.sidekick-brain/` (or `SIDEKICK_BRAIN_DIR`) with local Markdown hot packs and/or an FTS5 SQLite index, Sidekick loads them automatically with zero network calls. If the folder does not exist, everything works cleanly without it:
- **Tier-1 Hot Context (`lib/brain/hotPack.ts`, `app/api/setup/route.ts`):**
  - Auto-loads `~/.sidekick-brain/hot/<projectSlug>.md` (`<= 30,000` chars) at meeting start in `< 2 ms` (zero LLM call when no files are uploaded) via `hotContextFile`, `projectSlug`, or conservative token match.
- **Tier-2 Sub-10ms Cold FTS5 Retrieval (`lib/brain/coldSearch.ts`):**
  - Uses Node.js built-in `node:sqlite` (`DatabaseSync`, `{ readOnly: true }`) with zero native dependencies (`serverExternalPackages: ['node:sqlite']` in `next.config.ts`).
  - Automatically detects atomic SQLite swaps via `statSync` (`ino`/`mtimeMs`/`size`) and transparently reopens the read-only handle.
  - Extracts top 10 high-signal domain terms/acronyms from the rolling 3,000-char transcript tail (plus Coach focus), sanitizes & quotes tokens for safe FTS5 `MATCH`, and runs a parameterized `bm25(chunks_fts, ...)` query (`2–6 ms` typical latency).
  - **Mandatory Project Isolation:** Allowed scopes are resolved exclusively server-side from `brain-manifest.json`'s `account_query_scopes[slug]`, with defense-in-depth row filtering.
  - Injects only the top **3–5 deduplicated chunks (`<= 1,800` chars total)** into `/api/advice` and `/api/coach`.

---

## 6. On-Demand Coach, Whisper Chat, Diagram Upload & Safety Net

- **On-Demand Coach (`⌥K`, `lib/live/coach.ts`, `app/api/coach/route.ts`, `lib/coachPrompt.ts`):** Runs `gemini-4-neon` with live Google Search + Tier-1/Tier-2 Extended Brain context on demand. Outputs **Claim & Quota Check**, **Read of the Room**, and **Say or Ask Next**, with one-click **Draft card**.
- **Whisper Chat (`⌘K`, `lib/live/chat.ts`, `app/api/chat/route.ts`):** Private mid-call Q&A grounded in live transcript, ledger, and project memory.
- **On-the-Fly Diagram / Screenshot Upload (`⌘V` or picker, `app/api/diagram/route.ts`):** Distills live architecture diagrams or slide screenshots mid-call and merges key facts into the session briefing.
- **Cost-Gated Safety Net (`lib/live/factCheck.ts`, `app/api/factcheck/route.ts`):** Optional background check on your own off-script technical claims; surfaces a quiet correction alert with a face-saving line only when a concrete factual discrepancy is found.

---

## 7. Live UX, Spoken-Text Hygiene & Keyboard Shortcuts

- **Spoken-Text Hygiene (`lib/prompts.ts`, `lib/cardProtocol.ts`):**
  - Deterministic `sanitizeSpokenText()` removes em dashes (`—`) and spaced en dashes (`–`) mid-stream.
  - Teleprompter prompts enforce BLUF-first answers structured in 2 short spoken paragraphs, natural conversational cadence with contractions (`SCRIPT_MAX_WORDS = 120`, `PROACTIVE_SCRIPT_MAX_WORDS = 85`), few-shot spoken voice calibration, banned AI-slop/memo openers, live-transcript precedence over stale memory, and zero hallucinated screen-share/file claims.
  - `[INTERNAL]` notes shape priorities silently and never appear in spoken scripts.
- **Live Feedback & Passive Adoption:** 1-tap **Useful** (`⌥U`) / **Noise** (`⌥N`) buttons on cards (Noise mutes that topic for 5 min), plus passive `used_in_speech` tracking (`lib/cardAdoption.ts`) matching your mic channel against recent cards.
- **Live UX Polish:** Smooth character streaming (`lib/smoothText.ts`), in-transcript search (`⌘F`, `lib/transcriptFind.ts`), deterministic speaker colors (`lib/speakerColors.ts`), Granola-style **My notes** scratchpad (`components/live/ScratchpadPanel.tsx`), and always-on-top Picture-in-Picture HUD (`⌥H`).

| Shortcut | Action |
|---|---|
| `⌘ ↵` | Answer now (manual card, bypasses auto-cooldowns) |
| `⌥ K` | Run On-Demand Coach & Fact-Checker |
| `⌘ K` | Focus Whisper Chat box |
| `⌘ F` | Find in live transcript |
| `⌥ U` / `⌥ N` | Rate current card **Useful** / **Noise** (mutes topic 5m) |
| `⌥ ←` / `⌥ →` | Previous / next card |
| `⌥ C` | Copy current card script |
| `⌥ P` | Pause / resume listening |
| `⌥ H` | Toggle always-on-top Heads-Up Display (HUD) |
| `⌥ ↑` / `⌥ ↓` | Increase / decrease teleprompter text size |
| `Esc` | Dismiss hero card to Earlier |

---

## 8. Closed-Loop Telemetry & Automated Daily Self-Evaluation

### Per-Call Telemetry (`lib/telemetry.ts`, `ledger.json`)
Every completed call automatically persists strictly additive telemetry into `completed/YYYY-MM-DD_<eventId>/ledger.json`:
- **`cardTelemetry[]`:** `card_type`, `trigger_reason`, `score`, `topic_key`, `latency_ms`, `stage1_latency_ms`, `stage2_ttft_ms`, `queue_wait_ms`, `prompt_input_tokens`, `cached_input_tokens`, `output_tokens`, `search_attached`, `search_used`, `retrieval_ms`, `retrieved_chunks`, `model`, `verified`, `grounding`, `trigger_speaker`, `trigger_excerpt`, `card_gist`, `card_text`, `user_feedback`, `used_in_speech`.
- **`suppressedTriggers[]`:** Every suppressed Stage-1 or Stage-2 candidate with score, topic, and suppression reason.
- **`telemetrySummary`:** Card counts by type, feedback totals, adoption count, p50/p95 latency.
- **`brainTelemetry`:** Active `hot_pack_slug`, `brain_built_at`, `brain_synced_at`, total lookups, p50/p95 FTS5 retrieval latency, and Coach lookup records.
- **`callTelemetry`:** Active `selected_model`, `verified_mode`, `safety_net`, `prompt_chars`, `duration_min`, `coach_runs`, `fact_check_alerts`, and `chat_turn_count`.

### Offline Replay & Daily Self-Evaluation CLIs

```bash
# Replay a saved meeting bundle to tune the 1-5 proactive threshold & judge missed moments
npm run eval:replay -- --stage1-only --sweep 3,4,5
npm run eval:replay -- --bundle ~/.sidekick/bridge/completed/<bundle> --threshold 4 --judge --out ./eval-report.md

# Run the end-of-day self-evaluation loop across all calls from today (or a specific date)
npm run eval:daily
npm run eval:daily -- --date 2026-12-14
npm run eval:daily -- --no-llm   # quantitative metrics only
```

`scripts/daily-self-eval.ts` evaluates every call from the day using quantitative metrics (`lib/eval/dailyMetrics.ts`) + a `gemini-4-neon` judge scoring **Accuracy**, **User Voice**, **Precision (No False Calls)**, **Recall (Missed Moments)**, and **Latency Fit**, then writes human-reviewable staged artifacts to `~/.sidekick/staged-improvements/<YYYY-MM-DD>/`:
- **`daily-report.md`** — Executive scorecard, latency breakdown, AI-slop / false-claim flags with natural spoken rewrites, missed moments, and prioritized proposals.
- **`staged-proposals.json`** — Machine-readable proposals (`status: "pending_review"`). Live code and prompts are **never auto-edited without human approval**.
- **`~/.sidekick/staged-improvements/history.jsonl`** — Day-over-day trend log for latency, cache hit rate, adoption rate, and 5-axis quality scores.

---

## 9. Directory Map

```text
app/
  page.tsx                        Setup ↔ Live orchestrator, IndexedDB recovery, rehearsal
  api/
    setup/route.ts                Tier-1 hot-pack auto-load + dedupe + optional doc distillation
    advice/route.ts               Live streaming card route (Tier-2 FTS5 + smart Search + routing)
    advice/score/route.ts         Stage-1 fast proactive 1-5 rubric classifier
    coach/route.ts                On-demand Coach (Gemini 4 Neon + Search + Extended Brain)
    chat/route.ts                 Private Whisper Chat
    diagram/route.ts              Mid-call screenshot/diagram distiller
    factcheck/route.ts            Off-script technical claim fact-checker
    ledger/route.ts               Rolling meeting ledger + Room Sense audience model
    notes/route.ts                End-of-meeting Markdown minutes generator
    meetings/                     Today's Queue, SSE stream, completed archive
    native/                       macOS Core Audio / Accessibility helper APIs
components/
  MeetingsHub.tsx                 Today's Queue, Add meeting, Finished Today, Brain badge
  AddMeetingModal.tsx             Manual meeting brief creation modal
  MacHelpersModal.tsx             macOS native audio / speaker-name helper permissions
  SetupScreen.tsx                 Identity, Custom / Profile setup & file dropzone
  Header.tsx                      Live bar (Verified/Fast toggle, model menu, Brain badge, Coach, Answer)
  LiveFeed.tsx                    3-pane responsive workspace
  EndMeetingDialog.tsx            Stop capture → minutes → archive bundle + telemetry
  live/                           HeroCard, EarlierCards, CardTypeBadge, TranscriptRail, LedgerRail,
                                  CoachPanel, ChatPanel, ScratchpadPanel, WhisperBar, Hud, StatusPill
lib/
  identity.ts                     Configurable user name & role persistence + prompt persona helper
  brain/                          paths.ts · manifest.ts · hotPack.ts · coldSearch.ts · dedupeMemory.ts
  eval/                           replay.ts · dailyMetrics.ts
  live/                           session.ts · advisor.ts · triggerEngine.ts · coach.ts · chat.ts ·
                                  ledgerEngine.ts · factCheck.ts · transcription.ts · rehearsal.ts
  audio/                          capture.ts (Chrome AudioWorklet) · nativeCapture.ts (macOS)
  deepgram/                       params.ts · socket.ts · assembler.ts
  callNames/                      parse.ts · attribute.ts
  prompts.ts · coachPrompt.ts     All LLM prompts & spoken-text rules
  grounding.ts · gemini.ts        Model routing, Search gating, ThinkingLevel resolution
  proactivePolicy.ts              1-5 proactive gate, 180s cooldowns, last-10 dedupe
  triggerPolicy.ts                Question detection, filler/fragment/addressee filters, arbitration
  cardProtocol.ts                 Streaming header/trailer parser + zero-em-dash sanitizer
  telemetry.ts · cardAdoption.ts  Closed-loop telemetry builders & passive mic adoption tracker
  meetingsStore.ts                Disk-backed daily meeting store & 4-file completed bundles
native/                           Swift macOS Core Audio Process Tap & Accessibility helpers
scripts/                          eval-replay.ts · daily-self-eval.ts · build-native.sh
tests/                            Unit & integration test suites running natively via `node --test`
```

---

## 10. Configuration & Environment Variables

Store keys in `.env.local` (git-ignored):

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `NEXT_PUBLIC_DEEPGRAM_API_KEY` | Yes (live audio) | — | Browser WebSocket to Deepgram Nova-3 |
| `GEMINI_API_KEY` | Recommended | — | Native `@google/genai` (advice, scorer, coach, setup, notes, daily eval) |
| `OPENROUTER_API_KEY` | Optional | — | Non-Google models (Claude, GPT, DeepSeek) & fallback |
| `GEMINI_MODEL` | No | `gemini-3.8-flash` | Setup distillation & minutes |
| `VERIFIED_ADVICE_MODEL` | No | `gemini-4-helium` | Live Search-verified questions |
| `REACTIVE_FAST_MODEL` | No | `gemini-4-helium` | Fast reactive cards when Search is skipped |
| `PROACTIVE_ADVICE_MODEL` | No | `gemini-4-helium` | Stage-2 proactive "shine" cards |
| `PROACTIVE_SCORER_MODEL` | No | `gemini-3.5-flash-lite` | Stage-1 1–5 proactive classifier |
| `COACH_MODEL` | No | `gemini-4-neon` | On-demand Coach (`⌥K`) |
| `LEDGER_MODEL` | No | `google/gemini-3.5-flash-lite` | Background ledger & Room Sense |
| `FACTCHECK_MODEL` | No | `gemini-3.8-flash` | Off-script safety net |
| `SELF_EVAL_MODEL` | No | `gemini-4-neon` | Daily self-eval judge & proposal synthesizer |
| `SIDEKICK_DATA_DIR` | No | `~/.sidekick` | Local meetings queue, archives & staged improvements root |
| `SIDEKICK_BRAIN_DIR` | No | `~/.sidekick-brain` | Optional local 2-Tier Extended Brain folder |
| `SIDEKICK_TZ` | No | Machine timezone | Calendar-day rollover timezone override |

---

## 11. Security Model & Verification

Sidekick is designed strictly for single-user `localhost` execution (`next dev -H localhost`). Implemented safeguards:
- **Path Traversal Prevention:** Single-segment `safeChildPath` / `safeBrainChildPath` checks + allow-list regexes for meeting IDs, slugs, and `hotContextFile`.
- **Parameterized SQLite & FTS5 Sanitization:** `node:sqlite` opened strictly `{ readOnly: true }`; all queries use `?` placeholders; FTS5 search terms are allow-list sanitized and double-quoted.
- **Strict Server-Side Account Isolation:** Allowed accounts come strictly from local `brain-manifest.json` (`account_query_scopes`), never from client requests.
- **Safe Subprocess Execution:** `execFile` only (never shell/exec) with hardcoded binary paths for optional macOS native helpers.
- **Security Headers & Secret Redaction:** Baseline headers (`nosniff`, `SAMEORIGIN`, `no-referrer`, `Permissions-Policy`) in `next.config.ts`; error loggers redact bearer tokens and API keys.
- **Deferred (Localhost-Only, marked `TODO(security)`):** Server-side short-lived Deepgram token minting, API route authentication/rate-limiting, nonce-based CSP, and third-party upload malware scanning must be added before any non-localhost deployment.

### Verification Commands

```bash
npm test              # Unit & integration tests via node --test
npx tsc --noEmit      # Strict TypeScript check
npm run lint          # ESLint
npm run build         # Production Next.js 16 Turbopack build
```
