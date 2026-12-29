'use client';
// Meetings Hub: Today's Meetings Queue (added via "Add meeting", stored locally)
// alongside Today's Completed Meetings (auto-purged at local midnight — "new day, fresh tab"),
// plus one-click switch to Custom / Profiles setup.
import type { ReactNode } from 'react';
import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import {
  Brain,
  Calendar,
  CalendarPlus,
  ChevronDown,
  Clock,
  ExternalLink,
  FileText,
  FolderKanban,
  LoaderCircle,
  Mic,
  Play,
  Plus,
  Trash2,
  Users,
  Volume2,
  MonitorUp,
} from 'lucide-react';
import { GeminiSparkle } from './ui/GoogleIcons';
import { useSlowNow } from '../hooks/useNow';
import type { MeetingTabResult } from '../lib/audio/capture';
import { requestMeetingTab } from '../lib/audio/capture';
import { formatTodayLabel, localDayKey, msUntilNextMidnight } from '../lib/dayKey';
import { mergeKeyterms, suggestKeyterms } from '../lib/keyterms';
import { matchProjectProfile } from '../lib/profileMatch';
import { loadModel, loadProfiles, saveModel } from '../lib/profiles';
import { formatAgo, formatDuration, formatShortTime } from '../lib/time';
import { attendeeKeyterms } from '../lib/vocab';
import type {
  AudioCaptureMode,
  BrainStatus,
  CompletedMeeting,
  MeetingBrief,
  NativePermissions,
  ProjectProfile,
} from '../types';
import { AVAILABLE_MODELS } from '../types';
import { AddMeetingModal } from './AddMeetingModal';
import { CompletedMeetingModal } from './CompletedMeetingModal';
import { MacHelpersModal } from './MacHelpersModal';
import type { SetupForm } from './SetupScreen';
import { SetupScreen } from './SetupScreen';
import { Logo, ThemeSwitch } from './ui/ThemeSwitch';
import { toast } from './ui/Toaster';
import { splitQueue } from '../lib/queueOrder';

interface HubSnapshot {
  dayKey: string;
  dataDir?: string;
  upcoming: MeetingBrief[];
  completed: CompletedMeeting[];
  brainStatus?: BrainStatus;
}

interface MeetingsHubProps {
  recovery?: ReactNode;
  starting: boolean;
  error: string | null;
  onStart: (form: SetupForm, meetingTab: Promise<MeetingTabResult>) => void;
  onRehearse: () => void;
}

function formatRange(startIso?: string, endIso?: string): string {
  if (!startIso) return 'Today';
  const s = Date.parse(startIso);
  if (Number.isNaN(s)) return 'Today';
  const startLabel = formatShortTime(s);
  if (!endIso) return startLabel;
  const e = Date.parse(endIso);
  if (Number.isNaN(e)) return startLabel;
  return `${startLabel} – ${formatShortTime(e)}`;
}

function timingTag(brief: MeetingBrief, nowMs: number): { label: string; highlight: boolean } | null {
  if (!brief.startTime) return null;
  const start = Date.parse(brief.startTime);
  if (Number.isNaN(start)) return null;
  const end = brief.endTime ? Date.parse(brief.endTime) : start + 45 * 60_000;
  if (nowMs >= start - 2 * 60_000 && nowMs <= end) {
    return { label: 'Happening now', highlight: true };
  }
  const diffMin = Math.round((start - nowMs) / 60_000);
  if (diffMin > 0 && diffMin <= 20) {
    return { label: `Starts in ${diffMin}m`, highlight: true };
  }
  if (diffMin > 20 && diffMin < 180) {
    const h = Math.floor(diffMin / 60);
    const m = diffMin % 60;
    return { label: h ? `In ${h}h ${m}m` : `In ${m}m`, highlight: false };
  }
  return null;
}

function safeHttpsHref(url?: string): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' ? u.toString() : null;
  } catch {
    return null;
  }
}

export function MeetingsHub({ recovery, starting, error, onStart, onRehearse }: MeetingsHubProps) {
  const [mountedAt] = useState(() => Date.now());
  const now = useSlowNow() || mountedAt;
  const [view, setView] = useState<'today' | 'custom'>('today');
  const [dayKey, setDayKey] = useState(() => localDayKey());
  const [upcoming, setUpcoming] = useState<MeetingBrief[]>([]);
  const [completed, setCompleted] = useState<CompletedMeeting[]>([]);
  const [brainStatus, setBrainStatus] = useState<BrainStatus | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [model, setModel] = useState(() => loadModel());
  const [profiles, setProfiles] = useState<ProjectProfile[]>(() => loadProfiles());
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [editedFocus, setEditedFocus] = useState<Record<string, string>>({});
  const [profileOverride, setProfileOverride] = useState<Record<string, string>>({});
  const [showMacHelpers, setShowMacHelpers] = useState(false);
  const [showAddMeeting, setShowAddMeeting] = useState(false);
  const [reviewing, setReviewing] = useState<CompletedMeeting | null>(null);
  const [nativePerms, setNativePerms] = useState<NativePermissions | null>(null);
  const [audioMode, setAudioMode] = useState<AudioCaptureMode>('browser');

  const nativeReady = Boolean(
    nativePerms &&
      nativePerms.helpersBuilt &&
      !nativePerms.blockedByPolicy &&
      nativePerms.mic === 'authorized' &&
      nativePerms.systemAudio === 0,
  );

  // Check macOS native helper availability once on mount.
  useEffect(() => {
    let alive = true;
    void fetch('/api/native/status', { cache: 'no-store' })
      .then((r) => (r.ok ? (r.json() as Promise<NativePermissions>) : null))
      .then((perms) => {
        if (!alive || !perms) return;
        setNativePerms(perms);
        if (perms.helpersBuilt && !perms.blockedByPolicy && perms.mic === 'authorized' && perms.systemAudio === 0) {
          setAudioMode('native');
        }
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  const applySnapshot = useCallback((snap: HubSnapshot) => {
    setDayKey(snap.dayKey || localDayKey());
    setUpcoming(snap.upcoming ?? []);
    setCompleted(snap.completed ?? []);
    if (snap.brainStatus) setBrainStatus(snap.brainStatus);
    setLoaded(true);
  }, []);

  // Subscribe to live SSE stream (updates instantly when a brief is added/changed on disk or midnight flips).
  useEffect(() => {
    let alive = true;
    // Initial fetch for immediate render.
    void fetch('/api/meetings', { cache: 'no-store' })
      .then((r) => (r.ok ? (r.json() as Promise<HubSnapshot>) : null))
      .then((snap) => {
        if (alive && snap) applySnapshot(snap);
      })
      .catch(() => {
        if (alive) setLoaded(true);
      });

    const es = new EventSource('/api/meetings/stream');
    es.addEventListener('snapshot', (ev) => {
      if (!alive) return;
      try {
        const snap = JSON.parse((ev as MessageEvent<string>).data) as HubSnapshot;
        applySnapshot(snap);
      } catch {
        /* ignore */
      }
    });
    return () => {
      alive = false;
      es.close();
    };
  }, [applySnapshot]);

  // Local midnight rollover → fresh tab automatically!
  useEffect(() => {
    const timer = setTimeout(() => {
      setDayKey(localDayKey());
      setUpcoming([]);
      setCompleted([]);
      setReviewing(null);
      void fetch('/api/meetings', { cache: 'no-store' })
        .then((r) => (r.ok ? (r.json() as Promise<HubSnapshot>) : null))
        .then((snap) => snap && applySnapshot(snap))
        .catch(() => undefined);
    }, msUntilNextMidnight());
    return () => clearTimeout(timer);
  }, [dayKey, applySnapshot]);

  const activeUpcoming = useMemo(() => upcoming.filter((m) => m.status !== 'completed'), [upcoming]);
  // Finished meetings sink to "Earlier today"; the next/current one is highlighted at the top.
  const queue = useMemo(() => splitQueue(activeUpcoming, now), [activeUpcoming, now]);
  const queueOrdered = useMemo(() => [...queue.remaining, ...queue.past], [queue]);
  const firstPastId = queue.past[0]?.id ?? null;

  const addBrief = (brief: MeetingBrief) => {
    setUpcoming((prev) => [...prev.filter((m) => m.id !== brief.id), brief]);
    toast(`Added “${brief.title}” to today’s queue.`, 'success');
  };

  const deleteBrief = async (id: string) => {
    try {
      const res = await fetch(`/api/meetings/${encodeURIComponent(id)}?kind=brief`, { method: 'DELETE' });
      if (!res.ok) throw new Error();
      setUpcoming((prev) => prev.filter((m) => m.id !== id));
      toast('Removed from today’s queue.');
    } catch {
      toast('Couldn’t remove meeting.', 'error');
    }
  };

  const deleteCompleted = async (id: string) => {
    try {
      const res = await fetch(`/api/meetings/${encodeURIComponent(id)}?kind=completed`, { method: 'DELETE' });
      if (!res.ok) throw new Error();
      setCompleted((prev) => prev.filter((m) => m.id !== id));
      setReviewing((cur) => (cur?.id === id ? null : cur));
      toast('Removed from today’s completed meetings.');
    } catch {
      toast('Couldn’t remove meeting.', 'error');
    }
  };

  const resolveBriefProfile = useCallback(
    (brief: MeetingBrief): ProjectProfile | null => {
      const override = profileOverride[brief.id];
      if (override === '__none__') return null;
      if (override) return profiles.find((p) => p.id === override) ?? null;
      return matchProjectProfile(brief, profiles);
    },
    [profileOverride, profiles],
  );

  const startFromBrief = (brief: MeetingBrief, micOnly: boolean) => {
    if (starting) return;
    const matched = resolveBriefProfile(brief);
    const focus = (editedFocus[brief.id] ?? brief.meetingFocus).trim();
    if (!focus) {
      setExpandedId(brief.id);
      toast('Add a Meeting Focus first — type one below or use your profile focus.', 'info');
      return;
    }

    const useNative = !micOnly && audioMode === 'native' && nativeReady;
    // Chrome tab picker MUST run synchronously inside the click gesture when in browser mode.
    const tab =
      micOnly || useNative
        ? Promise.resolve<MeetingTabResult>({ stream: null, error: null })
        : requestMeetingTab();

    const combinedMemory = [matched?.projectMemory?.trim(), brief.projectMemory?.trim()].filter(Boolean).join('\n\n---\n\n');
    const keyterms = mergeKeyterms(
      brief.keyterms,
      attendeeKeyterms(brief.attendees),
      matched?.keyterms,
      suggestKeyterms(`${focus}\n${brief.projectMemory ?? ''}`, 20),
    );

    onStart(
      {
        meetingId: brief.id,
        meetingTitle: brief.title,
        attendees: brief.attendees,
        projectName: brief.projectName || matched?.name || brief.title,
        projectSlug: brief.projectName,
        hotContextFile: brief.hotContextFile,
        projectGoal: focus,
        projectMemory: combinedMemory,
        keyterms,
        files: [],
        model,
        micOnly,
        audioMode: useNative ? 'native' : 'browser',
      },
      tab,
    );
  };

  const chooseModel = (id: string) => {
    setModel(id);
    saveModel(id);
  };

  const todayLabel = formatTodayLabel(now);

  return (
    <div
      className="setup-glow min-h-screen"
      onPointerMove={(e) => {
        e.currentTarget.style.setProperty('--mx', `${e.clientX}px`);
        e.currentTarget.style.setProperty('--my', `${e.clientY}px`);
      }}
    >
      <div className="mx-auto flex max-w-6xl flex-col gap-5 px-4 pb-16 pt-6 sm:px-6">
        {/* Top bar */}
        <header className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <Logo />
            <span className="chip border-line bg-surface/70 py-1 text-xs text-fg" title="Past meetings auto-clear daily for a fresh tab">
              <Calendar className="h-3.5 w-3.5 text-accent" aria-hidden />
              {todayLabel}
              <span className="text-muted">· Fresh daily</span>
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Capture mode pill */}
            {nativePerms?.platform === 'darwin' && (
              <button
                type="button"
                onClick={() => {
                  if (nativeReady) {
                    setAudioMode((m) => (m === 'native' ? 'browser' : 'native'));
                    toast(audioMode === 'native' ? 'Switched to Chrome Tab Share.' : 'Switched to Mac System Audio (no tab picker).', 'info');
                  } else {
                    setShowMacHelpers(true);
                  }
                }}
                className={`chip cursor-pointer py-1 transition-colors hover:border-accent/50 hover:text-fg ${
                  audioMode === 'native' && nativeReady ? 'border-live/45 bg-live/10 text-live' : 'bg-surface/70'
                }`}
                title="Switch audio capture mode or inspect Mac helper permissions"
              >
                {audioMode === 'native' && nativeReady ? (
                  <>
                    <Volume2 className="h-3.5 w-3.5" aria-hidden /> Mac System Audio
                  </>
                ) : (
                  <>
                    <MonitorUp className="h-3.5 w-3.5" aria-hidden /> Chrome Tab Share
                  </>
                )}
              </button>
            )}

            {/* Subtle Extended Brain status badge */}
            {brainStatus?.available && (
              <span
                className="chip border-line bg-surface/70 py-1 text-xs text-muted"
                title={
                  `Extended Brain (local ~/.sidekick-brain) · ` +
                  `${brainStatus.chunkCount.toLocaleString()} chunks · Hot packs: ${brainStatus.hotPacks.join(', ') || 'none'}` +
                  (brainStatus.builtAt ? ` · Built ${formatAgo(Date.parse(brainStatus.builtAt), now)}` : '')
                }
              >
                <Brain className="h-3.5 w-3.5 text-accent" aria-hidden />
                <span>
                  Brain updated: {brainStatus.syncedAt ? formatAgo(Date.parse(brainStatus.syncedAt), now) : 'ready'}
                </span>
              </span>
            )}

            <ThemeSwitch />
          </div>
        </header>

        {/* Hero title + View switcher + Model selector */}
        <div className="flex flex-wrap items-end justify-between gap-4 pt-1">
          <div className="space-y-1">
            <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">Today&rsquo;s Meetings</h1>
            <p className="text-sm text-muted">
              Add today&rsquo;s meetings with a focus, then click <strong>Start listening</strong> — or start straight from a profile.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div role="tablist" aria-label="Workspace view" className="inline-flex rounded-xl border border-line bg-surface p-1">
              <button
                type="button"
                role="tab"
                aria-selected={view === 'today'}
                onClick={() => {
                  setProfiles(loadProfiles());
                  setView('today');
                }}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
                  view === 'today' ? 'bg-surface-2 text-fg' : 'text-muted hover:text-fg'
                }`}
              >
                <Calendar className="h-3.5 w-3.5" aria-hidden />
                Today&rsquo;s Queue
                {activeUpcoming.length > 0 && (
                  <span className="rounded-full bg-accent/15 px-1.5 py-0 text-[11px] tabular-nums text-accent">
                    {activeUpcoming.length}
                  </span>
                )}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={view === 'custom'}
                onClick={() => setView('custom')}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
                  view === 'custom' ? 'bg-surface-2 text-fg' : 'text-muted hover:text-fg'
                }`}
              >
                <FolderKanban className="h-3.5 w-3.5" aria-hidden />
                Custom / Profiles
              </button>
            </div>

            {view === 'today' && (
              <select
                aria-label="Active AI model"
                value={model}
                onChange={(e) => chooseModel(e.target.value)}
                className="field h-9 w-auto py-1 text-xs"
              >
                <optgroup label="Google — Gemini API">
                  {AVAILABLE_MODELS.filter((m) => m.billing === 'gemini').map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name}
                    </option>
                  ))}
                </optgroup>
                <optgroup label="OpenRouter">
                  {AVAILABLE_MODELS.filter((m) => m.billing === 'openrouter').map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name}
                    </option>
                  ))}
                </optgroup>
              </select>
            )}
          </div>
        </div>

        {recovery}

        {error && (
          <div role="alert" className="rounded-xl border border-danger/40 bg-danger/10 px-4 py-3 text-sm">
            {error}
          </div>
        )}

        {view === 'custom' ? (
          <SetupScreen
            embedded
            starting={starting}
            error={null}
            audioMode={audioMode === 'native' && nativeReady ? 'native' : 'browser'}
            onStart={onStart}
            onRehearse={onRehearse}
          />
        ) : (
          <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_22rem]">
            {/* Left / Main: Today's upcoming queue */}
            <section aria-label="Upcoming meetings" className="space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-semibold uppercase tracking-wider text-muted">
                  Upcoming &amp; Ready ({queue.remaining.length})
                </h2>
                <div className="flex items-center gap-2">
                  <button type="button" className="btn-quiet h-7 px-2 text-xs" onClick={onRehearse} disabled={starting}>
                    <GeminiSparkle colored className="h-3.5 w-3.5" /> Rehearse
                  </button>
                  <button type="button" className="btn-quiet h-7 px-2 text-xs" onClick={() => setView('custom')}>
                    <FolderKanban className="h-3.5 w-3.5" aria-hidden /> From profile
                  </button>
                  <button type="button" className="btn-ghost h-7 px-2 text-xs" onClick={() => setShowAddMeeting(true)}>
                    <Plus className="h-3.5 w-3.5" aria-hidden /> Add meeting
                  </button>
                </div>
              </div>

              {!loaded ? (
                <div className="panel flex items-center gap-2.5 p-6 text-sm text-muted">
                  <LoaderCircle className="h-4 w-4 animate-spin text-accent" aria-hidden /> Loading today&rsquo;s meetings…
                </div>
              ) : activeUpcoming.length === 0 ? (
                <div className="panel space-y-4 p-6 text-center sm:p-8">
                  <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-accent/10 text-accent">
                    <CalendarPlus className="h-6 w-6" aria-hidden />
                  </div>
                  <div className="space-y-1.5">
                    <h3 className="text-base font-semibold text-fg">No meetings queued yet for {todayLabel}</h3>
                    <p className="mx-auto max-w-md text-sm text-muted">
                      Add a meeting with its title, time, and focus so it&rsquo;s one click away when the call starts — or start
                      right now from a saved profile.
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    <button type="button" className="btn-primary" onClick={() => setShowAddMeeting(true)}>
                      <Plus className="h-4 w-4" aria-hidden /> Add meeting
                    </button>
                    <button type="button" className="btn-ghost" onClick={() => setView('custom')}>
                      Start custom meeting
                    </button>
                  </div>
                </div>
              ) : (
                <ul className="space-y-3">
                  {queueOrdered.map((brief) => {
                    const hasPrompt = Boolean((editedFocus[brief.id] ?? brief.meetingFocus).trim());
                    const timing = timingTag(brief, now);
                    const expanded = expandedId === brief.id;
                    const joinHref = safeHttpsHref(brief.meetingUrl);
                    const matched = resolveBriefProfile(brief);
                    const briefMemChars = brief.projectMemory?.trim().length ?? 0;
                    const profileMemChars = matched?.projectMemory?.trim().length ?? 0;
                    const totalMemChars = briefMemChars + profileMemChars;
                    const isNext = brief.id === queue.nextId;
                    const isPast = queue.past.includes(brief);

                    return (
                      <Fragment key={brief.id}>
                      {brief.id === firstPastId && (
                        <li aria-hidden className="flex items-center gap-2 pt-3 text-xs font-semibold uppercase tracking-wider text-muted">
                          Earlier today ({queue.past.length})
                          <span className="h-px flex-1 bg-line" />
                        </li>
                      )}
                      <li
                        className={`panel overflow-hidden transition-colors ${
                          isNext
                            ? 'border-accent ring-2 ring-accent/40 shadow-lg shadow-accent/10'
                            : isPast
                              ? 'border-line opacity-60 hover:opacity-100'
                              : 'border-line'
                        }`}
                      >
                        <div className="p-4 sm:p-5">
                          <div className="flex flex-wrap items-start justify-between gap-3">
                            <div className="min-w-0 flex-1 space-y-1.5">
                              <div className="flex flex-wrap items-center gap-2 text-xs">
                                <span className="inline-flex items-center gap-1 font-medium tabular-nums text-fg">
                                  <Clock className="h-3.5 w-3.5 text-muted" aria-hidden />
                                  {formatRange(brief.startTime, brief.endTime)}
                                </span>
                                {timing && (
                                  <span
                                    className={`chip py-0 text-[11px] font-medium ${
                                      timing.highlight ? 'border-accent/50 bg-accent/15 text-accent' : ''
                                    }`}
                                  >
                                    {timing.label}
                                  </span>
                                )}
                                {hasPrompt ? (
                                  <span className="chip border-live/45 bg-live/10 py-0 text-[11px] font-medium text-live">
                                    <GeminiSparkle className="h-3 w-3" />
                                    Focus ready
                                    {brief.promptUpdatedAt ? ` · ${formatAgo(Date.parse(brief.promptUpdatedAt), now)}` : ''}
                                  </span>
                                ) : (
                                  <span className="chip border-warn/45 bg-warn/10 py-0 text-[11px] font-medium text-warn">
                                    No focus yet
                                  </span>
                                )}
                                {(brief.projectName || matched) && (
                                  <span className="chip py-0 text-[11px]">
                                    <FolderKanban className="h-3 w-3" aria-hidden />
                                    {brief.projectName ?? matched?.name}
                                    {matched && brief.projectName && matched.name.toLowerCase() !== brief.projectName.toLowerCase()
                                      ? ` + ${matched.name}`
                                      : ''}
                                  </span>
                                )}
                                {totalMemChars > 0 && (
                                  <span
                                    className="chip py-0 text-[11px]"
                                    title={`Project memory loaded: ${briefMemChars.toLocaleString()} chars from meeting notes${
                                      profileMemChars ? ` + ${profileMemChars.toLocaleString()} chars from "${matched?.name}" profile` : ''
                                    }`}
                                  >
                                    <Brain className="h-3 w-3 text-accent" aria-hidden />
                                    Memory {(totalMemChars / 1000).toFixed(1)}k
                                  </span>
                                )}
                              </div>

                              <h3 className="text-lg font-semibold leading-snug text-fg">
                                {isNext && (
                                  <span className="mr-2 inline-block rounded-full bg-accent px-2 py-0.5 align-middle text-[10px] font-bold uppercase tracking-wide text-white">
                                    Next up
                                  </span>
                                )}
                                {brief.title}
                              </h3>

                              {brief.attendees && brief.attendees.length > 0 && (
                                <p className="flex items-center gap-1.5 text-xs text-muted">
                                  <Users className="h-3.5 w-3.5 shrink-0" aria-hidden />
                                  <span className="truncate">
                                    {brief.attendees.map((a) => (a.role ? `${a.name} (${a.role})` : a.name)).join(' · ')}
                                  </span>
                                </p>
                              )}

                              {hasPrompt && !expanded && (
                                <p className="line-clamp-2 pt-0.5 text-xs leading-relaxed text-muted">
                                  {editedFocus[brief.id] ?? brief.meetingFocus}
                                </p>
                              )}
                            </div>

                            <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                              {joinHref && (
                                <a
                                  href={joinHref}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="btn-ghost h-9 px-2.5 text-xs"
                                  title="Open meeting call link"
                                >
                                  Join <ExternalLink className="h-3.5 w-3.5" aria-hidden />
                                </a>
                              )}
                              <button
                                type="button"
                                className="btn-primary h-9"
                                disabled={starting}
                                onClick={() => startFromBrief(brief, false)}
                              >
                                {starting ? (
                                  <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden />
                                ) : (
                                  <Play className="h-4 w-4" aria-hidden />
                                )}
                                Start listening
                              </button>
                            </div>
                          </div>

                          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-line/70 pt-2.5 text-xs">
                            <button
                              type="button"
                              onClick={() => setExpandedId(expanded ? null : brief.id)}
                              className="inline-flex items-center gap-1 text-muted transition-colors hover:text-fg"
                            >
                              <ChevronDown className={`h-3.5 w-3.5 transition-transform ${expanded ? 'rotate-180' : ''}`} aria-hidden />
                              {expanded ? 'Hide prompt & memory' : 'Inspect / edit prompt & memory'}
                            </button>
                            <div className="flex items-center gap-2">
                              <button
                                type="button"
                                className="btn-quiet h-7 px-2 text-xs"
                                disabled={starting}
                                onClick={() => startFromBrief(brief, true)}
                              >
                                <Mic className="h-3.5 w-3.5" aria-hidden /> Mic only
                              </button>
                              <button
                                type="button"
                                className="icon-action h-7 w-7 hover:text-danger"
                                onClick={() => void deleteBrief(brief.id)}
                                aria-label={`Remove ${brief.title}`}
                                title="Remove from today's queue"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          </div>

                          {expanded && (
                            <div className="mt-3 space-y-3 border-t border-line/70 pt-3">
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <label htmlFor={`profile-${brief.id}`} className="text-xs font-medium text-muted">
                                  Paired Custom Profile (merges standing memory &amp; keyterms)
                                </label>
                                <select
                                  id={`profile-${brief.id}`}
                                  value={profileOverride[brief.id] ?? matched?.id ?? '__none__'}
                                  onChange={(e) => setProfileOverride((prev) => ({ ...prev, [brief.id]: e.target.value }))}
                                  className="field h-8 w-auto py-1 text-xs"
                                >
                                  <option value="__none__">None (meeting notes only)</option>
                                  {profiles.map((p) => (
                                    <option key={p.id} value={p.id}>
                                      {p.name} ({Math.round(p.projectMemory.length / 1000)}k memory)
                                    </option>
                                  ))}
                                </select>
                              </div>

                              <div className="rounded-lg border border-line/80 bg-canvas/50 px-3 py-2 text-xs text-muted">
                                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                                  <span className="font-medium text-fg">Active Project Memory:</span>
                                  <span>
                                    Meeting notes: <strong className="text-fg">{briefMemChars.toLocaleString()}</strong> chars
                                  </span>
                                  <span>·</span>
                                  <span>
                                    Custom Profile ({matched ? matched.name : 'none'}):{' '}
                                    <strong className="text-fg">{profileMemChars.toLocaleString()}</strong> chars
                                  </span>
                                </div>
                              </div>

                              <div>
                                <div className="mb-1.5 flex items-center justify-between gap-2">
                                  <label htmlFor={`focus-${brief.id}`} className="label mb-0">
                                    Meeting Focus prompt (editable before start)
                                  </label>
                                  {!hasPrompt && matched?.projectGoal.trim() && (
                                    <button
                                      type="button"
                                      className="btn-quiet h-6 px-2 text-xs text-accent"
                                      onClick={() => setEditedFocus((prev) => ({ ...prev, [brief.id]: matched.projectGoal }))}
                                    >
                                      Use &ldquo;{matched.name}&rdquo; profile focus
                                    </button>
                                  )}
                                </div>
                                <textarea
                                  id={`focus-${brief.id}`}
                                  rows={5}
                                  value={editedFocus[brief.id] ?? brief.meetingFocus}
                                  onChange={(e) => setEditedFocus((prev) => ({ ...prev, [brief.id]: e.target.value }))}
                                  placeholder="Goal, agenda, who is in the room, and what Sidekick should help you with…"
                                  className="field resize-y font-mono text-xs leading-relaxed"
                                />
                              </div>
                              {brief.keyterms && brief.keyterms.length > 0 && (
                                <p className="text-[11px] text-muted">
                                  <strong>Keyterms ({brief.keyterms.length}):</strong> {brief.keyterms.join(', ')}
                                </p>
                              )}
                            </div>
                          )}
                        </div>
                      </li>
                      </Fragment>
                    );
                  })}
                </ul>
              )}
            </section>

            {/* Right Rail: Today's Completed Meetings (auto-purged tomorrow) */}
            <aside aria-label="Completed meetings today" className="space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-semibold uppercase tracking-wider text-muted">
                  Finished Today ({completed.length})
                </h2>
                <span className="text-[11px] text-muted">Resets tomorrow</span>
              </div>

              {completed.length === 0 ? (
                <div className="panel p-5 text-center text-xs text-muted">
                  <FileText className="mx-auto mb-2 h-5 w-5 opacity-60" aria-hidden />
                  <p>Completed calls from today appear here with minutes, ledger, and transcript — then auto-clear tomorrow.</p>
                </div>
              ) : (
                <ul className="space-y-2.5">
                  {completed.map((m) => (
                    <li key={m.id}>
                      <button
                        type="button"
                        onClick={() => setReviewing(m)}
                        className="panel group w-full p-3.5 text-left transition-colors hover:border-accent/45 hover:bg-surface-2/40"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <span className="line-clamp-2 text-sm font-medium text-fg group-hover:text-accent">
                            {m.title}
                          </span>
                        </div>
                        <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[11px] tabular-nums text-muted">
                          <span>{formatShortTime(m.startedAt)}</span>
                          <span>·</span>
                          <span>{formatDuration(m.durationMs)}</span>
                          {m.ledger && m.ledger.actionItems.length > 0 && (
                            <>
                              <span>·</span>
                              <span>{m.ledger.actionItems.length} actions</span>
                            </>
                          )}
                        </div>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </aside>
          </div>
        )}
      </div>

      {showAddMeeting && <AddMeetingModal onClose={() => setShowAddMeeting(false)} onAdded={addBrief} />}

      {showMacHelpers && nativePerms && (
        <MacHelpersModal
          nativePerms={nativePerms}
          onClose={() => setShowMacHelpers(false)}
          onNativeUpdated={(perms) => {
            setNativePerms(perms);
            if (perms.helpersBuilt && !perms.blockedByPolicy && perms.mic === 'authorized' && perms.systemAudio === 0) {
              setAudioMode('native');
            }
          }}
        />
      )}

      {reviewing && (
        <CompletedMeetingModal
          meeting={reviewing}
          onClose={() => setReviewing(null)}
          onDelete={(id) => void deleteCompleted(id)}
        />
      )}
    </div>
  );
}
