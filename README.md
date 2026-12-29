# Sidekick — Real-Time AI Meeting Copilot

**Sidekick** is a local-first, low-latency AI meeting assistant built to act as your silent partner during live meetings and client calls. It listens to both sides of the conversation, tracks who is in the room and what has been decided, surfaces crisp first-person teleprompter cards proactively and reactively, optionally grounds answers in a local **2-Tier Extended Brain** folder, and runs a closed-loop daily self-evaluation pipeline that stages prompt and latency improvements for your review.

> [!NOTE]
> Designed as a single-user `localhost` tool running in Chrome next to Google Meet, Zoom, or Teams. For full system design, data flows, and security notes, see **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)**.

## ✨ Key Capabilities

- **Configurable Identity & Reusable Project Profiles.** Set your name and role on the setup screen (stored locally in your browser) and save reusable project goals, standing context/memory, and custom vocabulary keyterms for any industry or role.
- **Dual-Channel Live Transcription.** Deepgram Nova-3 transcribes your mic (`You`) and the meeting audio (`Them`) on separate channels with speaker diarization, echo removal, and custom keyterm boosting. Supports Chrome Tab Share and optional macOS Core Audio Process Tap (`npm run build:native`).
- **Two-Stage Proactive "Shine" Engine.** Beyond answering explicit questions, a fast Stage-1 classifier (`gemini-3.5-flash-lite`, 1–5 signal bar, strict `>= 4` gate) spots high-leverage moments and routes them to your active card model across 4 distinct card types:
  - **Direct Question** — BLUF-first answers in 1–2 crisp spoken paragraphs.
  - **Value Pitch (Shine)** — Connects a pain point or bottleneck raised in the room to a concrete capability, offering, or idea grounded in your project memory and role.
  - **Decision Drift** — Catches scope creep, boundary drift, or contradictions against your meeting focus / settled ledger decisions.
  - **Technical / Delivery Risk** — Flags unspoken technical, delivery, dependency, compliance, or uncommitted launch-date risks.
- **Anti-Spam & False-Call Hygiene.** Suppresses rhetorical confirmation tags (`"Right?"`), trivial fillers (`"Sorry?"`, `"Can you see my screen?"`), mid-sentence ASR fragments, and peer-addressed questions (`"Raj, can you..."`) while keeping direct handoffs to your configured first name instant. Enforces 180 s per-topic dedupe (including manual cards), 15 s automated post-fire pacing, and 5-minute topic muting when you mark a card **Noise**.
- **Optional Local 2-Tier Extended Brain (`~/.sidekick-brain/`).** Drop local Markdown hot packs and an optional FTS5 SQLite index into `~/.sidekick-brain/` (or set `SIDEKICK_BRAIN_DIR`) with zero remote sync required — works cleanly with or without the folder:
  - **Tier-1 Hot Packs (`< 2 ms`):** Auto-loads matching project context files into the static `systemInstruction` (deduplicated against `projectMemory` to keep prompt caching fast and compact).
  - **Tier-2 Cold FTS5 Retrieval (`< 10 ms`):** Read-only `node:sqlite` FTS5 search with server-side project isolation (`account_query_scopes`), injecting only the top 3–5 matching chunks (`<= 1,800` chars) into `/api/advice` and `/api/coach`.
- **Smart Search Gating & Fast Model Routing.** Routes routine project/memory questions directly on your fast model (`gemini-4-helium` / `gemini-3.8-flash`) and attaches live Google Search + Beat-1 quick clarifier only when a question genuinely needs external verification.
- **Room Sense & On-Demand Coach (`⌥K`).** Tracks who is in the room (newcomers, pending asks, audience dynamics) and provides an on-demand `gemini-4-neon` + Google Search Coach to fact-check claims and numbers mid-call.
- **Whisper Chat (`⌘K`), Mid-Call Diagrams (`⌘V`), My Notes & PiP HUD (`⌥H`).** Ask private questions, paste live slides or diagrams, take scratchpad notes woven into minutes, and float the current card in an always-on-top Picture-in-Picture HUD.
- **Today's Meetings Hub & Daily Fresh Tab.** Queue today's meetings manually with **Add meeting** (or start directly from any saved profile), archive finished meetings locally into 4-file bundles (`notes.md`, `ledger.json`, `transcript.txt`, `transcript.json`), and auto-reset every local calendar day.
- **Closed-Loop Telemetry & Automated Daily Self-Eval.** Logs per-card latency, token/cache hits, FTS5 retrieval metrics, 1-tap `Useful`/`Noise` feedback (`⌥U`/`⌥N`), and passive `used_in_speech` adoption into `ledger.json`. Run `npm run eval:daily` to audit every call on Accuracy, User Voice, Precision, Recall, and Latency — staging concrete improvement proposals in `~/.sidekick/staged-improvements/` for your approval.

## 🏃 Run Locally

**Prerequisites:**
- Node.js **22.18+** (Node **25+** recommended for built-in `node:sqlite` FTS5 support).
- Google Chrome (for Tab Audio capture and Document Picture-in-Picture HUD).
- Headphones recommended for cleanest dual-channel audio separation.

1. **Install dependencies:**
   ```bash
   npm install
   ```
2. **Create `.env.local` from the example template** (git-ignored) and add your own API keys:
   ```bash
   cp .env.example .env.local
   ```
   ```bash
   NEXT_PUBLIC_DEEPGRAM_API_KEY=...
   GEMINI_API_KEY=...          # Recommended: native Gemini models + Search + daily eval
   OPENROUTER_API_KEY=...      # Optional: Claude / GPT / DeepSeek & fallback
   ```
   See [docs/ARCHITECTURE.md#10-configuration--environment-variables](docs/ARCHITECTURE.md#10-configuration--environment-variables) for all optional model and directory overrides.
3. **Start the dev server:**
   ```bash
   npm run dev
   ```
   Open <http://localhost:3000>.

**Try without a live call:** click **Rehearse** in the UI or open `http://localhost:3000/?rehearse=1&rehearsalSpeed=3`.

## ⌨️ Keyboard Shortcuts

| Keys | Action |
|---|---|
| `⌘ ↵` | Answer now (manual card) |
| `⌥ K` | Run On-Demand Coach & Fact-Checker |
| `⌘ K` | Ask Sidekick (Whisper Chat) |
| `⌘ F` | Find in live transcript |
| `⌥ U` / `⌥ N` | Mark card **Useful** / **Noise** (mutes topic 5m) |
| `⌥ ←` / `⌥ →` | Previous / next card |
| `⌥ C` | Copy current card |
| `⌥ P` | Pause / resume listening |
| `⌥ H` | Always-on-top Heads-Up Display (HUD) |
| `⌥ ↑` / `⌥ ↓` | Script text size |
| `Esc` | Dismiss hero card to Earlier |

## 🧱 Architecture Snapshot

```mermaid
flowchart LR
  audio["Mic (You) + Tab/Native (Them)"] --> dg["Deepgram Nova-3"]
  dg --> eng["Live Session Engine (lib/live/)"]
  brain[("~/.sidekick-brain/ (optional)\nTier-1 Hot + Tier-2 FTS5")] --> eng
  eng -->|"Stage-1 (1-5)"| score["/api/advice/score\n(3.5 Flash-Lite)"]
  eng -->|"Cards"| advice["/api/advice\n(4 Helium / 3.8 Flash)"]
  eng -->|"⌥K"| coach["/api/coach\n(4 Neon + Search)"]
  eng -->|"Ledger"| ledger["/api/ledger"]
  eng -->|"End"| archive["completed/ Bundles\n(notes · ledger · transcript)"]
  archive -->|"npm run eval:daily"| eval["Staged Self-Eval Proposals\n(Human Review Gate)"]
```

For the full subsystem deep dive, file map, and data contracts, read **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)**.

## 🧪 Development & Evaluation

```bash
npm test                     # Unit & integration tests via node --test
npx tsc --noEmit             # Strict TypeScript check
npm run lint                 # ESLint
npm run build && npm start   # Production build on localhost:3000
npm run eval:replay -- --stage1-only --sweep 3,4,5   # Offline threshold sweep
npm run eval:daily           # End-of-day quality + latency audit & staged proposals
```

## 🔒 Security (Localhost Scope)

Sidekick binds strictly to `localhost` (`-H localhost`) for single-workstation personal use. Path traversal guards, parameterized read-only SQLite queries, strict server-side project isolation, `execFile`-only native helper subprocesses, and baseline security headers are enforced; multi-user authentication, server-minted Deepgram tokens, rate-limiting, and CSP are intentionally deferred and tagged `TODO(security)` in the codebase.
