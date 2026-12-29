'use client';
// Live header: brand + focus chip · status pill · Answer now (⌘↵), Pause (⌥P), ⋯, End.
// At half-screen width it collapses to pill · Answer now · ⋯ · End (Pause moves into ⋯).
// The ⋯ menu is a native popover (light dismiss + Esc for free).
import type { ReactNode } from 'react';
import { useEffect, useId, useRef, useState } from 'react';
import {
  Brain,
  Check,
  ChevronDown,
  Compass,
  Download,
  Ellipsis,
  Keyboard,
  LoaderCircle,
  MicOff,
  MonitorUp,
  Pause,
  PictureInPicture2,
  Play,
  RotateCcw,
  ShieldCheck,
  Target,
  Zap,
} from 'lucide-react';
import { GeminiSparkle } from './ui/GoogleIcons';
import type { LayoutMode } from '../hooks/useMediaQuery';
import { useSlowNow } from '../hooks/useNow';
import { useStoreSelector } from '../hooks/useSilentObserver';
import type { LiveSession } from '../lib/live/session';
import { saveModel, saveSafetyNet, saveVerifiedMode } from '../lib/profiles';
import { formatAgo } from '../lib/time';
import { AVAILABLE_MODELS, resolveModel } from '../types';
import { shareMeetingTab } from './live/SourceBanner';
import { StatusPill } from './live/StatusPill';
import { Logo, ThemeSwitch } from './ui/ThemeSwitch';
import { toast } from './ui/Toaster';

interface HeaderProps {
  session: LiveSession;
  mode: LayoutMode;
  hudOpen: boolean;
  hudSupported: boolean;
  onEditFocus: () => void;
  onEnd: () => void;
  onStartListening: () => void;
  onStopListening: () => void;
  onNewMeeting: () => void;
  onToggleHud: () => void;
  onShowShortcuts: () => void;
  onExportTranscript: () => void;
}

function MenuItem({
  icon,
  children,
  kbd,
  onClick,
  disabled,
  danger,
}: {
  icon: ReactNode;
  children: ReactNode;
  kbd?: string;
  onClick: () => void;
  disabled?: boolean;
  danger?: boolean;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      onClick={onClick}
      disabled={disabled}
      className={`flex w-full items-center gap-2.5 rounded-md px-2.5 py-1.5 text-left text-sm transition-colors hover:bg-surface-2 disabled:opacity-50 ${
        danger ? 'text-danger' : 'text-fg'
      }`}
    >
      <span className="text-muted [&>svg]:h-4 [&>svg]:w-4">{icon}</span>
      <span className="flex-1">{children}</span>
      {kbd && <kbd className="kbd text-muted">{kbd}</kbd>}
    </button>
  );
}

export function Header(props: HeaderProps) {
  const { session, mode, hudOpen, hudSupported } = props;
  const phase = useStoreSelector(session.stores.status, (s) => s.phase);
  const meetingAudio = useStoreSelector(session.stores.status, (s) => s.meetingAudio);
  const drafting = useStoreSelector(session.stores.advice, (s) => s.draft !== null);
  const coachStreaming = useStoreSelector(session.stores.coach, (s) => s.streaming);
  const [mountedAt] = useState(() => Date.now());
  const goal = useStoreSelector(session.stores.config, (c) => c.projectGoal);
  const hotPackSlug = useStoreSelector(session.stores.config, (c) => c.hotPackSlug);
  const brainSyncedAt = useStoreSelector(session.stores.config, (c) => c.brainSyncedAt);
  const modelId = useStoreSelector(session.stores.config, (c) => c.selectedModel);
  const now = useSlowNow() || mountedAt;
  const verifiedMode = useStoreSelector(session.stores.config, (c) => Boolean(c.verifiedMode));
  const safetyNet = useStoreSelector(session.stores.config, (c) => Boolean(c.safetyNet));
  const currentModel = resolveModel(modelId);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const menuId = useId();
  const menuRef = useRef<HTMLDivElement>(null);
  const modelMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!modelMenuOpen) return;
    const handlePointerDown = (e: PointerEvent) => {
      if (modelMenuRef.current && !modelMenuRef.current.contains(e.target as Node)) {
        setModelMenuOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setModelMenuOpen(false);
      }
    };
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [modelMenuOpen]);

  const running = phase === 'starting' || phase === 'live' || phase === 'reconnecting' || phase === 'paused';
  const paused = phase === 'paused';
  const narrow = mode === 'narrow';
  const live = session.source === 'live';

  const act = (fn: () => void) => () => {
    menuRef.current?.hidePopover();
    fn();
  };

  const chooseModel = (id: string) => {
    session.setModel(id);
    saveModel(id);
    toast(`Model: ${resolveModel(id).name}`, 'info');
  };

  const toggleVerified = () => {
    const next = !verifiedMode;
    session.setVerifiedMode(next);
    saveVerifiedMode(next);
    toast(next ? 'Verified Mode ON (Gemini 4 + Google Search)' : 'Fast Mode ON (instant cards, no doc search)', 'info');
  };

  const toggleSafetyNet = () => {
    const next = !safetyNet;
    session.setSafetyNet(next);
    saveSafetyNet(next);
    toast(next ? 'Auto fact-check ON (off-script claims only)' : 'Auto fact-check OFF', 'info');
  };

  const pauseButton = (
    <button
      type="button"
      className="btn-icon"
      onClick={() => session.togglePause()}
      aria-label={paused ? 'Resume listening (⌥P)' : 'Pause listening (⌥P)'}
      title={paused ? 'Resume (⌥P)' : 'Pause (⌥P)'}
      aria-pressed={paused}
    >
      {paused ? <Play className="h-4 w-4" /> : <Pause className="h-4 w-4" />}
    </button>
  );

  return (
    <header className="grid h-14 shrink-0 grid-cols-[auto_1fr_auto] items-center gap-3 border-b border-line bg-canvas px-3 sm:px-4 lg:grid-cols-[1fr_auto_1fr]">
      <div className="flex min-w-0 items-center gap-3">
        <Logo compact={narrow} />
        {mode === 'wide' && goal && (
          <button
            type="button"
            onClick={props.onEditFocus}
            className="chip min-w-0 max-w-xs py-1 transition-colors hover:border-accent/50 hover:text-fg"
            title="Edit focus & memory"
          >
            <Target className="h-3.5 w-3.5 shrink-0" aria-hidden />
            <span className="truncate">Focus: {goal}</span>
          </button>
        )}
        {mode === 'wide' && hotPackSlug && (
          <span
            className="chip shrink-0 border-line bg-surface/70 py-1 text-[11px] text-muted"
            title={`Tier-1 hot pack loaded (${hotPackSlug}) + local FTS5 cold retrieval active`}
          >
            <Brain className="h-3 w-3 shrink-0 text-accent" aria-hidden />
            <span>
              Brain updated: {brainSyncedAt ? formatAgo(Date.parse(brainSyncedAt), now) : hotPackSlug}
            </span>
          </span>
        )}
      </div>

      <div className="flex min-w-0 justify-center">
        <StatusPill session={session} compact={narrow} />
      </div>

      <div className="flex items-center justify-end gap-1.5 sm:gap-2">
        {/* Verified vs Fast toggle */}
        <button
          type="button"
          onClick={toggleVerified}
          aria-pressed={verifiedMode}
          title={
            verifiedMode
              ? 'Verified Mode ON: Gemini 4 + live Google Search grounding + Beat-1 clarifier (~4–7s). Click for Fast Mode.'
              : 'Fast Mode ON: ~1s cards without live doc search. Click to enable Verified Mode.'
          }
          className={`flex h-9 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 ${
            verifiedMode
              ? 'border-live/50 bg-live/10 text-live hover:bg-live/15'
              : 'border-line bg-surface text-muted hover:bg-surface-2 hover:text-fg'
          }`}
        >
          <ShieldCheck className="h-3.5 w-3.5 shrink-0" aria-hidden />
          <span className="hidden sm:inline">{verifiedMode ? 'Verified' : 'Fast'}</span>
        </button>

        {/* Model selector dropdown */}
        <div className="relative" ref={modelMenuRef}>
          <button
            type="button"
            onClick={() => setModelMenuOpen((open) => !open)}
            aria-expanded={modelMenuOpen}
            aria-haspopup="menu"
            title={`Active model: ${currentModel.name}`}
            className="flex h-9 items-center gap-1.5 sm:gap-2 rounded-lg border border-line bg-surface px-2.5 text-xs text-fg hover:bg-surface-2 hover:border-accent/40 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
          >
            <GeminiSparkle colored className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate max-w-[90px] sm:max-w-[140px] font-medium">
              {currentModel.name}
            </span>
            <ChevronDown
              className={`h-3.5 w-3.5 shrink-0 text-muted transition-transform duration-150 ${
                modelMenuOpen ? 'rotate-180' : ''
              }`}
              aria-hidden
            />
          </button>

          {modelMenuOpen && (
            <div
              role="menu"
              aria-label="Select AI Model"
              className="absolute right-0 top-full mt-1.5 w-72 sm:w-80 rounded-xl border border-line bg-surface p-1.5 text-fg shadow-2xl z-50 max-h-[calc(100vh-5rem)] overflow-y-auto"
            >
              <div className="px-2.5 py-1 text-[11px] font-semibold tracking-wider text-muted uppercase">
                Gemini API
              </div>
              <div role="group" aria-label="Gemini API" className="mt-1 space-y-0.5">
                {AVAILABLE_MODELS.filter((m) => m.billing === 'gemini').map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={m.id === modelId}
                    onClick={() => {
                      chooseModel(m.id);
                      setModelMenuOpen(false);
                    }}
                    className={`flex w-full items-start gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-sm transition-colors ${
                      m.id === modelId ? 'bg-surface-2 font-medium' : 'hover:bg-surface-2/70'
                    }`}
                  >
                    <span className="flex h-5 w-4 shrink-0 items-center justify-center pt-0.5">
                      {m.id === modelId && <Check className="h-3.5 w-3.5 text-accent" />}
                    </span>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center justify-between gap-1.5">
                        <span className="truncate text-fg text-xs sm:text-sm font-medium">{m.name}</span>
                        {m.tag && (
                          <span className="shrink-0 text-[10px] font-medium text-muted bg-surface-2 px-1.5 py-0.5 rounded border border-line">
                            {m.tag}
                          </span>
                        )}
                      </div>
                      <p className="line-clamp-1 text-[11px] text-muted mt-0.5">{m.description}</p>
                    </div>
                  </button>
                ))}
              </div>

              <div className="my-1.5 border-t border-line" />

              <div className="px-2.5 py-1 text-[11px] font-semibold tracking-wider text-muted uppercase">
                OpenRouter
              </div>
              <div role="group" aria-label="OpenRouter" className="mt-1 space-y-0.5">
                {AVAILABLE_MODELS.filter((m) => m.billing === 'openrouter').map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={m.id === modelId}
                    onClick={() => {
                      chooseModel(m.id);
                      setModelMenuOpen(false);
                    }}
                    className={`flex w-full items-start gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-sm transition-colors ${
                      m.id === modelId ? 'bg-surface-2 font-medium' : 'hover:bg-surface-2/70'
                    }`}
                  >
                    <span className="flex h-5 w-4 shrink-0 items-center justify-center pt-0.5">
                      {m.id === modelId && <Check className="h-3.5 w-3.5 text-accent" />}
                    </span>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center justify-between gap-1.5">
                        <span className="truncate text-fg text-xs sm:text-sm font-medium">{m.name}</span>
                        {m.tag && (
                          <span className="shrink-0 text-[10px] font-medium text-muted bg-surface-2 px-1.5 py-0.5 rounded border border-line">
                            {m.tag}
                          </span>
                        )}
                      </div>
                      <p className="line-clamp-1 text-[11px] text-muted mt-0.5">{m.description}</p>
                    </div>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>

        <button
          type="button"
          className="btn-ghost h-9"
          onClick={() => void session.runCoach()}
          disabled={coachStreaming}
          title="Analyze transcript & verify claims with Gemini 4 Neon (⌥K)"
          aria-busy={coachStreaming}
        >
          {coachStreaming ? <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden /> : <Compass className="h-4 w-4" aria-hidden />}
          {coachStreaming ? (narrow ? 'Coach…' : 'Analyzing…') : 'Coach'}
          {!narrow && !coachStreaming && <kbd className="kbd ml-0.5">⌥K</kbd>}
        </button>

        <button
          type="button"
          className="btn-primary h-9"
          onClick={() => (drafting ? session.redraftAdvice() : session.answerNow())}
          title={drafting ? 'Drafting is slow? Cancel it and draft a fresh card (⌘↵)' : 'Get a suggestion for the conversation right now (⌘↵)'}
          aria-busy={drafting}
        >
          {drafting ? <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden /> : <Zap className="h-4 w-4" aria-hidden />}
          {drafting ? (narrow ? 'Redraft' : 'Drafting… redraft') : narrow ? 'Answer' : 'Answer now'}
          {!narrow && !drafting && <kbd className="kbd ml-0.5">⌘↵</kbd>}
        </button>

        {running && !narrow && pauseButton}
        {(phase === 'idle' || phase === 'stopped') && live && (
          <button type="button" className="btn-ghost h-9" onClick={props.onStartListening}>
            <Play className="h-4 w-4" aria-hidden /> {narrow ? 'Resume' : 'Resume listening'}
          </button>
        )}

        <button type="button" popoverTarget={menuId} className="btn-icon" aria-label="More" aria-haspopup="menu" title="More">
          <Ellipsis className="h-4 w-4" />
        </button>
        <div
          id={menuId}
          ref={menuRef}
          popover="auto"
          role="menu"
          className="menu-popover w-72 rounded-xl border border-line bg-surface p-1.5 text-fg shadow-2xl"
        >
          <MenuItem icon={<Target />} onClick={act(props.onEditFocus)}>
            Focus &amp; memory…
          </MenuItem>
          <MenuItem icon={<PictureInPicture2 />} kbd="⌥H" onClick={act(props.onToggleHud)} disabled={!hudSupported}>
            {hudOpen ? 'Close heads-up display' : 'Heads-up display'}
          </MenuItem>
          {running && live && (
            <MenuItem icon={<MonitorUp />} onClick={act(() => shareMeetingTab(session))}>
              {meetingAudio === 'active' ? 'Re-share meeting tab' : 'Share meeting tab'}
            </MenuItem>
          )}
          {running && narrow && (
            <MenuItem icon={paused ? <Play /> : <Pause />} kbd="⌥P" onClick={act(() => session.togglePause())}>
              {paused ? 'Resume listening' : 'Pause listening'}
            </MenuItem>
          )}
          <MenuItem icon={<ShieldCheck />} onClick={act(toggleSafetyNet)}>
            Auto fact-check (off-script): {safetyNet ? 'On' : 'Off'}
          </MenuItem>
          <MenuItem icon={<Download />} onClick={act(props.onExportTranscript)}>
            Export transcript
          </MenuItem>
          <MenuItem icon={<Keyboard />} onClick={act(props.onShowShortcuts)}>
            Keyboard shortcuts
          </MenuItem>

          <div className="my-1.5 border-t border-line" />
          <div className="flex items-center justify-between px-2.5 py-1">
            <span className="text-xs font-medium text-muted">Theme</span>
            <ThemeSwitch />
          </div>

          <div className="my-1.5 border-t border-line" />
          {running && (
            <MenuItem icon={<MicOff />} onClick={act(props.onStopListening)}>
              Stop listening
            </MenuItem>
          )}
          <MenuItem icon={<RotateCcw />} onClick={act(props.onNewMeeting)} danger>
            New meeting…
          </MenuItem>
        </div>

        <button type="button" className="btn-ghost h-9" onClick={props.onEnd} disabled={phase === 'stopping'}>
          End
        </button>
      </div>
    </header>
  );
}