'use client';
// Live layout shell. It owns only layout state (tabs, rail visibility, the splitter);
// every child subscribes to its own store slice, so a streamed token re-renders the
// hero card, not this tree.
//
//   wide   ≥ 1280 px: transcript ⇹ [Now | Chat] · ledger rail   (rails collapsible)
//   medium ≥  900 px: transcript ⇹ [Now | Chat | Ledger]
//   narrow  < 900 px: [Now | Chat | Transcript | Ledger]  (half-screen next to Meet)
//
// The transcript/center splitter keeps v3's behavior (percent, 15–85, double-click →
// 50). A drag writes a CSS variable, so it re-renders nothing; the value is committed
// (and saved) on release.
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent, RefObject } from 'react';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { PanelLeftOpen, PanelRightOpen } from 'lucide-react';
import type { LayoutMode } from '../hooks/useMediaQuery';
import { useStoreSelector } from '../hooks/useSilentObserver';
import type { SelectionState } from '../lib/cardSelection';
import type { LiveSession } from '../lib/live/session';
import { clampSplit, loadSplit, saveSplit, SPLIT_DEFAULT } from '../lib/profiles';
import { ChatPanel } from './live/ChatPanel';
import { CoachPanel } from './live/CoachPanel';
import { EarlierCards } from './live/EarlierCards';
import { HeroCard } from './live/HeroCard';
import { LedgerRail } from './live/LedgerRail';
import { ScratchpadPanel } from './live/ScratchpadPanel';
import { SourceBanner } from './live/SourceBanner';
import { TranscriptRail } from './live/TranscriptRail';
import { WhisperBar } from './live/WhisperBar';

export type LiveTab = 'now' | 'coach' | 'chat' | 'notes' | 'transcript' | 'ledger';

const TABS: Record<LayoutMode, LiveTab[]> = {
  wide: ['now', 'coach', 'chat', 'notes'],
  medium: ['now', 'coach', 'chat', 'notes', 'ledger'],
  narrow: ['now', 'coach', 'chat', 'notes', 'transcript', 'ledger'],
};

const TAB_LABEL: Record<LiveTab, string> = {
  now: 'Now',
  coach: 'Coach',
  chat: 'Chat',
  notes: 'My notes',
  transcript: 'Transcript',
  ledger: 'Ledger',
};

interface LiveFeedProps {
  session: LiveSession;
  mode: LayoutMode;
  selection: SelectionState;
  whisperRef: RefObject<HTMLInputElement | null>;
  onSelectCard: (id: string) => void;
  onBackToLatest: () => void;
  onDismiss: () => void;
  onShowLast: () => void;
  onStartListening: () => void;
}

/** Screen readers hear each new card's gist once (aria-live), without moving focus. */
function GistAnnouncer({ session }: { session: LiveSession }) {
  const gist = useStoreSelector(session.stores.advice, (s) => s.cards[s.cards.length - 1]?.gist ?? '');
  return (
    <p className="sr-only" aria-live="polite">
      {gist ? `New suggestion: ${gist}` : ''}
    </p>
  );
}

function TabButton({
  tab,
  active,
  dot,
  panelId,
  onSelect,
}: {
  tab: LiveTab;
  active: boolean;
  dot: boolean;
  panelId: string;
  onSelect: (tab: LiveTab) => void;
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      aria-controls={panelId}
      onClick={() => onSelect(tab)}
      className={`relative inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg px-3 text-sm font-medium transition-colors ${
        active ? 'bg-surface-2 text-fg' : 'text-muted hover:bg-surface-2/60 hover:text-fg'
      }`}
    >
      {TAB_LABEL[tab]}
      {dot && (
        <>
          <span className="h-1.5 w-1.5 rounded-full bg-accent" aria-hidden />
          <span className="sr-only">(new activity)</span>
        </>
      )}
    </button>
  );
}

export function LiveFeed({
  session,
  mode,
  selection,
  whisperRef,
  onSelectCard,
  onBackToLatest,
  onDismiss,
  onShowLast,
  onStartListening,
}: LiveFeedProps) {
  const [tab, setTab] = useState<LiveTab>('now');
  const [showTranscript, setShowTranscript] = useState(true);
  const [showLedger, setShowLedger] = useState(true);
  const [split, setSplit] = useState(loadSplit);
  const areaRef = useRef<HTMLDivElement>(null);
  const drag = useRef<{ left: number; width: number; value: number } | null>(null);
  const panelId = useId();

  const running = useStoreSelector(
    session.stores.status,
    (s) => s.phase === 'starting' || s.phase === 'live' || s.phase === 'reconnecting' || s.phase === 'paused',
  );
  const drafting = useStoreSelector(session.stores.advice, (s) => s.draft !== null);
  const chatStreaming = useStoreSelector(session.stores.chat, (s) => s.streaming);
  const coachStreaming = useStoreSelector(session.stores.coach, (s) => s.streaming);
  const hasNotes = useStoreSelector(session.stores.scratchpad, (n) => Boolean(n.trim()));

  const tabs = TABS[mode];
  const shown: LiveTab = tabs.includes(tab) ? tab : 'now';
  const rails = mode !== 'narrow';

  // ⌘F reveals the transcript rail (or switches to the Transcript tab on narrow layout).
  useEffect(() => {
    const onFind = () => {
      if (rails) setShowTranscript(true);
      else setTab('transcript');
    };
    window.addEventListener('sidekick:find-transcript', onFind);
    return () => window.removeEventListener('sidekick:find-transcript', onFind);
  }, [rails]);

  // A question (or Answer now) brings the Now tab forward: the suggested reply is the
  // point of the app. Timer check-ins only light the tab's dot.
  // If the user is on Chat or Coach, don't interrupt an automatic draft: the tab dot alerts them.
  useEffect(() => {
    let lastDraftId = session.stores.advice.get().draft?.id ?? null;
    return session.stores.advice.subscribe(() => {
      const draft = session.stores.advice.get().draft;
      const id = draft?.id ?? null;
      if (draft && id !== lastDraftId && draft.reason !== 'timer') {
        const deliberate = draft.reason === 'manual' || draft.signalKind === 'coach_nudge';
        setTab((prev) => (!deliberate && (prev === 'chat' || prev === 'coach' || prev === 'notes') ? prev : 'now'));
      }
      lastDraftId = id;
    });
  }, [session]);

  // Clicking Coach in the Header or pressing ⌥K opens the Coach tab right away.
  useEffect(() => {
    let lastCoachId = session.stores.coach.get().analyses[0]?.id ?? null;
    return session.stores.coach.subscribe(() => {
      const id = session.stores.coach.get().analyses[0]?.id ?? null;
      if (id && id !== lastCoachId) setTab('coach');
      lastCoachId = id;
    });
  }, [session]);

  const hideTranscript = useCallback(() => setShowTranscript(false), []);
  const hideLedger = useCallback(() => setShowLedger(false), []);
  const showChat = useCallback(() => setTab('chat'), []);
  const goDeeper = useCallback(
    (cardId: string) => {
      setTab('chat');
      void session.goDeeper(cardId);
    },
    [session],
  );
  const draftFromCoach = useCallback(
    (text: string) => {
      setTab('now');
      session.draftFromCoach(text);
    },
    [session],
  );
  const askFromEmptyChat = useCallback((prompt: string) => void session.sendChat(prompt), [session]);
  const answerNow = useCallback(() => session.answerNow(), [session]);

  // ─── splitter ───────────────────────────────────────────────────────────────

  const commitSplit = (value: number) => {
    const next = clampSplit(value);
    setSplit(next);
    saveSplit(next);
  };

  const onSplitDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    const area = areaRef.current;
    if (e.button !== 0 || !area) return;
    e.preventDefault();
    const rect = area.getBoundingClientRect();
    drag.current = { left: rect.left, width: rect.width, value: split };
    e.currentTarget.setPointerCapture(e.pointerId);
    document.documentElement.classList.add('resizing');
  };

  const onSplitMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    const area = areaRef.current;
    if (!d || !area || d.width <= 0) return;
    d.value = clampSplit(((e.clientX - d.left) / d.width) * 100);
    area.style.setProperty('--split', `${d.value}%`);
  };

  const onSplitEnd = () => {
    const d = drag.current;
    if (!d) return;
    drag.current = null;
    document.documentElement.classList.remove('resizing');
    commitSplit(d.value);
  };

  const onSplitKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 10 : 2;
    const next =
      e.key === 'ArrowLeft' ? split - step : e.key === 'ArrowRight' ? split + step : e.key === 'Home' ? 15 : e.key === 'End' ? 85 : null;
    if (next === null || e.altKey || e.metaKey || e.ctrlKey) return;
    e.preventDefault();
    commitSplit(next);
  };

  // ─── layout ─────────────────────────────────────────────────────────────────

  const center = (
    <section aria-label="Suggestions and chat" className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex h-11 shrink-0 items-center gap-1 border-b border-line px-2 sm:px-3">
        {rails && !showTranscript && (
          <button type="button" className="icon-action mr-1" onClick={() => setShowTranscript(true)} aria-label="Show transcript" title="Show transcript">
            <PanelLeftOpen className="h-4 w-4" />
          </button>
        )}
        <div role="tablist" aria-label="Live view" className="no-scrollbar flex min-w-0 items-center gap-1 overflow-x-auto">
          {tabs.map((t) => (
            <TabButton
              key={t}
              tab={t}
              active={shown === t}
              panelId={panelId}
              onSelect={setTab}
              dot={
                shown !== t &&
                ((t === 'now' && drafting) ||
                  (t === 'coach' && coachStreaming) ||
                  (t === 'chat' && chatStreaming) ||
                  (t === 'notes' && hasNotes))
              }
            />
          ))}
        </div>
        {mode === 'wide' && !showLedger && (
          <button type="button" className="icon-action ml-auto" onClick={() => setShowLedger(true)} aria-label="Show ledger" title="Show ledger">
            <PanelRightOpen className="h-4 w-4" />
          </button>
        )}
      </div>

      <div id={panelId} role="tabpanel" aria-label={TAB_LABEL[shown]} className="min-h-0 flex-1">
        {shown === 'now' && (
          <div className="scroll-thin h-full overflow-y-auto">
            <div className="mx-auto w-full max-w-3xl space-y-4 px-3 py-4 sm:px-5">
              <SourceBanner session={session} onStartListening={onStartListening} />
              <HeroCard
                session={session}
                selection={selection}
                running={running}
                onBackToLatest={onBackToLatest}
                onDismiss={onDismiss}
                onShowLast={onShowLast}
                onGoDeeper={goDeeper}
                onAnswerNow={answerNow}
              />
              <EarlierCards session={session} selection={selection} onSelect={onSelectCard} onGoDeeper={goDeeper} />
            </div>
          </div>
        )}
        {shown === 'coach' && (
          <div className="mx-auto h-full w-full max-w-3xl px-3 sm:px-5">
            <CoachPanel session={session} draftingCard={drafting} onDraftCard={draftFromCoach} />
          </div>
        )}
        {shown === 'chat' && (
          <div className="mx-auto h-full w-full max-w-3xl px-3 sm:px-5">
            <ChatPanel session={session} onPrompt={askFromEmptyChat} />
          </div>
        )}
        {shown === 'notes' && (
          <div className="mx-auto h-full w-full max-w-3xl px-3 sm:px-5">
            <ScratchpadPanel session={session} />
          </div>
        )}
        {shown === 'transcript' && <TranscriptRail session={session} />}
        {shown === 'ledger' && <LedgerRail session={session} />}
      </div>

      <div className="shrink-0 border-t border-line bg-canvas px-3 py-3 sm:px-5">
        <div className="mx-auto w-full max-w-3xl">
          <WhisperBar session={session} inputRef={whisperRef} onSent={showChat} />
        </div>
      </div>
    </section>
  );

  return (
    <div className="flex min-h-0 flex-1">
      <GistAnnouncer session={session} />
      <div ref={areaRef} className="flex min-w-0 flex-1" style={{ '--split': `${split}%` } as CSSProperties}>
        {rails && showTranscript && (
          <>
            <aside aria-label="Transcript" className="min-w-0 shrink-0" style={{ width: 'var(--split)' }}>
              <TranscriptRail session={session} onCollapse={hideTranscript} />
            </aside>
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label="Resize transcript"
              aria-valuemin={15}
              aria-valuemax={85}
              aria-valuenow={Math.round(split)}
              tabIndex={0}
              title="Drag to resize · double-click for 50/50"
              onPointerDown={onSplitDown}
              onPointerMove={onSplitMove}
              onPointerUp={onSplitEnd}
              onPointerCancel={onSplitEnd}
              onLostPointerCapture={onSplitEnd}
              onDoubleClick={() => commitSplit(SPLIT_DEFAULT)}
              onKeyDown={onSplitKey}
              className="group relative w-1.5 shrink-0 cursor-col-resize touch-none select-none focus-visible:outline-none"
            >
              <span
                aria-hidden
                className="absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-line transition-colors group-hover:bg-accent/60 group-focus-visible:bg-accent group-active:bg-accent"
              />
            </div>
          </>
        )}
        {center}
      </div>
      {mode === 'wide' && showLedger && (
        <aside aria-label="Meeting ledger" className="w-80 shrink-0 border-l border-line">
          <LedgerRail session={session} onCollapse={hideLedger} />
        </aside>
      )}
    </div>
  );
}
