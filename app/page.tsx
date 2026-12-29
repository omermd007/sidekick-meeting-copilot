'use client';
// Sidekick orchestrator: setup ⇄ live.
// - Owns the session's lifetime (useSilentObserver disposes it when replaced).
// - Recovery: meetings are journaled to IndexedDB; after a refresh or crash the setup
//   screen offers the latest one back.
// - Rehearsal: "Rehearse with a sample meeting", or `?rehearse=1&rehearsalSpeed=N`
//   (headless screenshots / prompt tuning) replays a scripted meeting.
// - Live screen: card selection, shortcuts, the PiP HUD and the dialogs.
// Everything real-time lives in lib/live/*; components subscribe to store slices.
import { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react';
import { Download, Keyboard, RotateCcw } from 'lucide-react';
import { EditGoalModal } from '../components/EditGoalModal';
import { EndMeetingDialog } from '../components/EndMeetingDialog';
import { Header } from '../components/Header';
import { LiveFeed } from '../components/LiveFeed';
import { MeetingsHub } from '../components/MeetingsHub';
import { RecoveryBanner } from '../components/RecoveryBanner';
import type { SetupForm } from '../components/SetupScreen';
import { cardClipboardText } from '../components/live/HeroCard';
import { Hud } from '../components/live/Hud';
import { Modal } from '../components/ui/Modal';
import { toast, Toaster } from '../components/ui/Toaster';
import { useHotkeys } from '../hooks/useHotkeys';
import { hudSupported, useHudWindow } from '../hooks/useHudWindow';
import { useIsClient, useLayoutMode } from '../hooks/useMediaQuery';
import { bumpScriptSize, scriptSizeCss, useScriptSize } from '../hooks/useScriptSize';
import { useSilentObserver, useStoreSelector } from '../hooks/useSilentObserver';
import type { MeetingTabResult } from '../lib/audio/capture';
import { requestMeetingTab } from '../lib/audio/capture';
import type { SelectionState } from '../lib/cardSelection';
import { dismissSelection, FOLLOW_LIVE, holdForReading, resolveHero, selectCard, stepSelection } from '../lib/cardSelection';
import type { HotkeyAction } from '../lib/hotkeys';
import { SHORTCUTS } from '../lib/hotkeys';
import { newId } from '../lib/ids';
import { loadIdentity } from '../lib/identity';
import { mergeKeyterms } from '../lib/keyterms';
import type { RehearsalScript } from '../lib/live/rehearsal';
import type { LiveSession } from '../lib/live/session';
import { createLiveSession } from '../lib/live/session';
import { downloadText, transcriptFilename } from '../lib/minutes';
import { loadModel, loadSafetyNet, loadVerifiedMode } from '../lib/profiles';
import type { RecoverySummary } from '../lib/sessionLog';
import { openSessionLog } from '../lib/sessionLog';
import type { SessionConfig } from '../types';

// TODO(security): the Deepgram key is inlined into the browser bundle (fine for
// localhost-only use). Mint short-lived Deepgram tokens server-side before sharing this.
const DEEPGRAM_KEY = process.env.NEXT_PUBLIC_DEEPGRAM_API_KEY ?? '';

interface SetupResult {
  projectMemory: string;
  hotContext?: string;
  hotPackSlug?: string;
  brainBuiltAt?: string;
  brainSyncedAt?: string;
  briefing?: string;
  briefingSources?: string[];
  keyterms: string[];
}

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

function stopStream(stream: MediaStream | null | undefined) {
  stream?.getTracks().forEach((t) => t.stop());
}

/** Auto-load local Tier-1 hot pack (<2 ms) and, when files are attached, distill them into a briefing. */
async function runSetup(form: SetupForm): Promise<SetupResult> {
  let res: Response;
  try {
    if (form.files.length === 0) {
      res = await fetch('/api/setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectName: form.projectName,
          projectSlug: form.projectSlug,
          hotContextFile: form.hotContextFile,
          projectGoal: form.projectGoal,
          projectMemory: form.projectMemory,
        }),
      });
    } else {
      const body = new FormData();
      body.append('projectName', form.projectName);
      if (form.projectSlug) body.append('projectSlug', form.projectSlug);
      if (form.hotContextFile) body.append('hotContextFile', form.hotContextFile);
      body.append('projectGoal', form.projectGoal);
      body.append('projectMemory', form.projectMemory);
      if (form.userName) body.append('userName', form.userName);
      if (form.userRole) body.append('userRole', form.userRole);
      for (const file of form.files) body.append('files', file);
      res = await fetch('/api/setup', { method: 'POST', body });
    }
  } catch {
    if (form.files.length === 0) {
      return { projectMemory: form.projectMemory, keyterms: [] };
    }
    throw new Error('Couldn’t reach the Sidekick server. Is `npm run dev` still running?');
  }
  const data = (await res.json().catch(() => ({}))) as Partial<SetupResult> & { error?: string };
  if (!res.ok) {
    if (form.files.length === 0) {
      return { projectMemory: form.projectMemory, keyterms: [] };
    }
    throw new Error(data.error || 'Sidekick couldn’t read your documents. Try again, or remove them and start.');
  }
  return {
    projectMemory: data.projectMemory ?? form.projectMemory,
    hotContext: data.hotContext,
    hotPackSlug: data.hotPackSlug,
    brainBuiltAt: data.brainBuiltAt,
    brainSyncedAt: data.brainSyncedAt,
    briefing: data.briefing,
    briefingSources: data.briefingSources,
    keyterms: data.keyterms ?? [],
  };
}

async function loadRehearsalScript(): Promise<RehearsalScript> {
  const mod = await import('../fixtures/rehearsal-meeting.json');
  return (mod.default ?? mod) as unknown as RehearsalScript;
}

function rehearsalSpeedFromUrl(): number {
  const speed = Number(new URLSearchParams(window.location.search).get('rehearsalSpeed'));
  return Number.isFinite(speed) && speed > 0 ? speed : 1;
}

// ─── Page ─────────────────────────────────────────────────────────────────────

export default function Page() {
  const isClient = useIsClient();
  const { session, setSession } = useSilentObserver();
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const [recovery, setRecovery] = useState<{ summaries: RecoverySummary[]; nowMs: number } | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [micOnly, setMicOnly] = useState(false);
  const autoRehearsed = useRef(false);

  const refreshRecovery = useCallback(async () => {
    const log = await openSessionLog();
    if (!log) return;
    await log.purge().catch(() => 0); // meetings untouched for 7 days
    const summaries = await log.listRecoverable().catch(() => [] as RecoverySummary[]);
    setRecovery(summaries.length ? { summaries, nowMs: Date.now() } : null);
  }, []);

  useEffect(() => {
    let alive = true;
    void openSessionLog().then(async (log) => {
      if (!log || !alive) return;
      await log.purge().catch(() => 0);
      const summaries = await log.listRecoverable().catch(() => [] as RecoverySummary[]);
      if (alive) setRecovery(summaries.length ? { summaries, nowMs: Date.now() } : null);
    });
    return () => {
      alive = false;
    };
  }, []);

  const startRehearsal = async (speed: number) => {
    setStarting(true);
    setStartError(null);
    try {
      const script = await loadRehearsalScript();
      const identity = loadIdentity();
      const config: SessionConfig = {
        sessionId: newId('rehearsal'),
        userName: identity.name,
        userRole: identity.role,
        projectName: script.config.projectName,
        projectGoal: script.config.projectGoal,
        projectMemory: script.config.projectMemory,
        keyterms: mergeKeyterms(script.config.keyterms),
        selectedModel: loadModel(),
        verifiedMode: loadVerifiedMode(),
        safetyNet: loadSafetyNet(),
      };
      // Rehearsals aren't journaled (log: null), so they never show up in recovery.
      const next = createLiveSession({ config, source: 'rehearsal', rehearsal: { script, speed }, log: null });
      setMicOnly(true);
      setSession(next);
      void next.start(null);
    } catch (err) {
      setStartError(errorMessage(err, 'Couldn’t load the sample meeting.'));
    } finally {
      setStarting(false);
    }
  };

  const autoRehearse = useEffectEvent(() => {
    void startRehearsal(rehearsalSpeedFromUrl());
  });

  useEffect(() => {
    const url = new URL(window.location.href);
    if (autoRehearsed.current || url.searchParams.get('rehearse') !== '1') return;
    autoRehearsed.current = true;
    // One-shot: drop the flag so a reload lands on setup (and its recovery banner) instead
    // of starting another rehearsal. rehearsalSpeed stays, for the Rehearse button.
    url.searchParams.delete('rehearse');
    window.history.replaceState(null, '', url);
    autoRehearse();
  }, []);

  const startLive = async (form: SetupForm, meetingTab: Promise<MeetingTabResult>) => {
    setStarting(true);
    setStartError(null);
    // The tab picker is already open (it had to start inside the click); Tier-1 hot pack
    // (and any attached documents) load in parallel (<2 ms when no files are attached).
    const setup = runSetup(form);
    const [tabResult, setupResult] = await Promise.allSettled([meetingTab, setup]);
    const tab: MeetingTabResult =
      tabResult.status === 'fulfilled' ? tabResult.value : { stream: null, error: 'Could not capture the meeting tab. Try sharing it again.' };

    if (setupResult.status === 'rejected') {
      stopStream(tab.stream);
      setStartError(errorMessage(setupResult.reason, 'Sidekick couldn’t read your documents. Try again.'));
      setStarting(false);
      return;
    }
    const useNative = !form.micOnly && form.audioMode === 'native';
    if (!form.micOnly && !useNative && !tab.stream && !tab.error) {
      // Picker cancelled: stay on setup (mic-only is one click away).
      setStarting(false);
      toast('Tab sharing was cancelled. Start again when you’re ready, or start with mic only.', 'info');
      return;
    }
    // A share without audio: start on the mic; the banner offers Share meeting tab.
    if (tab.error) toast(tab.error, 'error');

    const distilled = setupResult.value;
    const config: SessionConfig = {
      sessionId: newId('meeting'),
      meetingId: form.meetingId,
      meetingTitle: form.meetingTitle,
      attendees: form.attendees,
      userName: form.userName,
      userRole: form.userRole,
      projectName: form.projectName,
      projectSlug: distilled?.hotPackSlug ?? form.projectSlug,
      hotContextFile: form.hotContextFile,
      hotContext: distilled?.hotContext,
      hotPackSlug: distilled?.hotPackSlug,
      brainBuiltAt: distilled?.brainBuiltAt,
      brainSyncedAt: distilled?.brainSyncedAt,
      projectGoal: form.projectGoal,
      projectMemory: distilled?.projectMemory ?? form.projectMemory,
      briefing: distilled?.briefing,
      briefingSources: distilled?.briefingSources,
      keyterms: mergeKeyterms(form.keyterms, distilled?.keyterms),
      selectedModel: form.model,
      verifiedMode: loadVerifiedMode(),
      safetyNet: loadSafetyNet(),
      audioMode: useNative ? 'native' : 'browser',
    };
    const log = await openSessionLog();
    const next = createLiveSession({
      config,
      source: 'live',
      deepgramKey: DEEPGRAM_KEY,
      mipOptOut: false,
      log: log?.writer(config.sessionId) ?? null,
    });
    setMicOnly(form.micOnly);
    setRecovery(null);
    setSession(next);
    setStarting(false);
    void next.start(tab.stream); // failures show in the live banner with Try again
  };

  const restore = async (id: string) => {
    if (!recovery) return;
    setRestoring(true);
    try {
      const log = await openSessionLog();
      const stored = log ? await log.load(id) : null;
      if (!log || !stored) {
        void refreshRecovery();
        toast('That meeting is no longer available.', 'error');
        return;
      }
      const { record } = stored;
      const next = createLiveSession({
        config: record.config,
        source: 'live',
        deepgramKey: DEEPGRAM_KEY,
        mipOptOut: false,
        restored: {
          startedAt: record.startedAt,
          segments: stored.segments,
          cards: stored.cards,
          ledger: stored.ledger,
          names: record.names ?? {},
          scratchpadNotes: record.scratchpadNotes ?? '',
        },
        log: log.writer(record.id, record),
      });
      setMicOnly(false);
      setRecovery(null);
      setSession(next); // restored meetings wait for "Resume listening" (the tab picker needs a click)
    } catch (err) {
      toast(errorMessage(err, 'Couldn’t restore that meeting.'), 'error');
    } finally {
      setRestoring(false);
    }
  };

  const discard = async (id: string) => {
    setRecovery((r) => {
      if (!r) return r;
      const summaries = r.summaries.filter((s) => s.id !== id);
      return summaries.length ? { ...r, summaries } : null;
    });
    const log = await openSessionLog();
    await log?.delete(id).catch(() => undefined);
  };

  const newMeeting = async () => {
    const old = session;
    if (!old) return;
    old.dispose();
    setSession(null);
    setStartError(null);
    // "New meeting" means done with this one: drop it from the recovery journal.
    if (old.source === 'live') {
      const log = await openSessionLog();
      await log?.delete(old.id).catch(() => undefined);
    }
    void refreshRecovery();
  };

  if (!isClient) return <div className="min-h-screen" />;

  return (
    <>
      {session ? (
        <LiveScreen key={session.id} session={session} micOnly={micOnly} onNewMeeting={() => void newMeeting()} />
      ) : (
        <MeetingsHub
          starting={starting}
          error={startError}
          onStart={(form, tab) => void startLive(form, tab)}
          onRehearse={() => void startRehearsal(rehearsalSpeedFromUrl())}
          recovery={
            recovery && (
              <div className="flex flex-col gap-2">
                {recovery.summaries.map((summary) => (
                  <RecoveryBanner
                    key={summary.id}
                    summary={summary}
                    nowMs={recovery.nowMs}
                    busy={restoring}
                    longest={
                      recovery.summaries.length > 1 &&
                      summary.id === [...recovery.summaries].sort((a, b) => b.durationMs - a.durationMs)[0]?.id
                    }
                    onRestore={() => void restore(summary.id)}
                    onDiscard={() => void discard(summary.id)}
                  />
                ))}
              </div>
            )
          }
        />
      )}
      <Toaster />
    </>
  );
}

// ─── Live screen ──────────────────────────────────────────────────────────────

type Dialog = 'focus' | 'end' | 'shortcuts' | 'new' | null;

interface LiveScreenProps {
  session: LiveSession;
  /** Started with "mic only": resuming doesn't open the tab picker. */
  micOnly: boolean;
  onNewMeeting: () => void;
}

function LiveScreen({ session, micOnly, onNewMeeting }: LiveScreenProps) {
  const mode = useLayoutMode();
  const hud = useHudWindow();
  const scriptSize = useScriptSize();
  const whisperRef = useRef<HTMLInputElement>(null);
  const [selection, setSelection] = useState<SelectionState>(FOLLOW_LIVE);
  const [dialog, setDialog] = useState<Dialog>(null);
  const drafting = useStoreSelector(session.stores.advice, (s) => s.draft !== null);
  const running = useStoreSelector(session.stores.status, (s) => s.phase !== 'idle' && s.phase !== 'stopped' && s.phase !== 'error');
  const goal = useStoreSelector(session.stores.config, (c) => c.projectGoal);
  const memory = useStoreSelector(session.stores.config, (c) => c.projectMemory);

  // Script size (⌥↑/⌥↓) → CSS variable, in the main window and the HUD.
  useEffect(() => {
    const css = scriptSizeCss(scriptSize);
    document.documentElement.style.setProperty('--script-size', css);
    hud.pipWindow?.document.documentElement.style.setProperty('--script-size', css);
  }, [scriptSize, hud.pipWindow]);

  // Closing the tab mid-meeting stops capture: ask first (the journal survives either way).
  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (session.isRunning()) e.preventDefault();
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [session]);

  // ─── card selection (reads the store at event time) ─────────────────────────

  const step = useCallback(
    (dir: -1 | 1) =>
      setSelection((sel) => {
        const { cards, draft } = session.stores.advice.get();
        return stepSelection(cards, draft !== null, sel, dir);
      }),
    [session],
  );
  const dismiss = useCallback(
    () =>
      setSelection((sel) => {
        const { cards, draft } = session.stores.advice.get();
        return dismissSelection(cards, draft !== null, sel);
      }),
    [session],
  );
  const select = useCallback(
    (id: string) => {
      const { cards, draft } = session.stores.advice.get();
      setSelection(selectCard(cards, draft !== null, id));
    },
    [session],
  );
  const followLive = useCallback(() => setSelection(FOLLOW_LIVE), []);
  const prevCard = useCallback(() => step(-1), [step]);
  const nextCard = useCallback(() => step(1), [step]);
  const answerNow = useCallback(() => session.answerNow(), [session]);

  // Reading hold: a new question doesn't swap out the card you're still reading
  // (recent, or under the pointer here or in the HUD); it waits behind "New answer ▸".
  const pipWindow = hud.pipWindow;
  useEffect(() => {
    let lastDraftId = session.stores.advice.get().draft?.id ?? null;
    return session.stores.advice.subscribe(() => {
      const { cards, draft } = session.stores.advice.get();
      const id = draft?.id ?? null;
      if (draft && id !== lastDraftId) {
        const hovering = Boolean(
          document.querySelector('[data-hero-card]:hover') || pipWindow?.document.querySelector('[data-hero-card]:hover'),
        );
        setSelection((sel) => holdForReading(cards, sel, draft.reason, Date.now(), hovering) ?? sel);
      }
      lastDraftId = id;
    });
  }, [session, pipWindow]);

  // ─── actions ────────────────────────────────────────────────────────────────

  const startListening = () => {
    if (session.source === 'rehearsal' || micOnly || session.stores.config.get().audioMode === 'native') {
      void session.start(null);
      return;
    }
    const tab = requestMeetingTab(); // synchronously: the picker needs this click
    void tab.then(({ stream, error }) => {
      if (!stream && !error) {
        toast('Tab sharing was cancelled.', 'info');
        return;
      }
      if (error) toast(error, 'error');
      return session.start(stream);
    });
  };

  const toggleHud = () => {
    if (hud.pipWindow) {
      hud.close();
      return;
    }
    if (!hudSupported()) {
      toast('The heads-up display needs Chrome 116 or newer.', 'error');
      return;
    }
    hud.open().catch(() => toast('Couldn’t open the heads-up display.', 'error'));
  };

  const exportTranscript = () => {
    downloadText(transcriptFilename(session.stores.config.get().projectName, Date.now()), session.exportTranscript());
    toast('Transcript downloaded.');
  };

  const copyHeroCard = (event: KeyboardEvent) => {
    const { cards, draft } = session.stores.advice.get();
    const { slot } = resolveHero(cards, draft !== null, selection);
    if (slot.kind !== 'card') {
      toast(draft ? 'The card is still being written.' : 'No card to copy yet.', 'info');
      return;
    }
    // From the HUD, the clipboard belongs to the PiP window that has focus.
    const win = (event.target as Node | null)?.ownerDocument?.defaultView ?? window;
    win.navigator.clipboard.writeText(cardClipboardText(slot.card)).then(
      () => toast('Card copied.'),
      () => toast('Couldn’t copy the card.', 'error'),
    );
  };

  const saveFocus = (nextGoal: string, nextMemory: string, andAnswer: boolean) => {
    session.updateContext({ projectGoal: nextGoal, projectMemory: nextMemory });
    toast('Focus & memory updated.');
    if (andAnswer) session.answerNow();
  };

  const rateHeroCard = (kind: 'up' | 'down') => {
    const { cards, draft } = session.stores.advice.get();
    const { slot } = resolveHero(cards, draft !== null, selection);
    if (slot.kind !== 'card') return;
    const next = slot.card.feedback === kind ? undefined : kind;
    session.setFeedback(slot.card.id, next);
    if (next === 'up') toast('Marked Useful.', 'info');
    else if (next === 'down') toast('Marked Noise · topic muted 5m.', 'info');
  };

  const onHotkey = (action: HotkeyAction, event: KeyboardEvent) => {
    switch (action) {
      case 'answerNow':
        session.answerNow();
        break;
      case 'runCoach':
        void session.runCoach();
        break;
      case 'focusWhisper':
        whisperRef.current?.ownerDocument.defaultView?.focus();
        whisperRef.current?.focus();
        break;
      case 'findTranscript':
        window.dispatchEvent(new CustomEvent('sidekick:find-transcript'));
        break;
      case 'dismiss':
        dismiss();
        break;
      case 'prevCard':
        step(-1);
        break;
      case 'nextCard':
        step(1);
        break;
      case 'copyCard':
        copyHeroCard(event);
        break;
      case 'markUseful':
        rateHeroCard('up');
        break;
      case 'markNoise':
        rateHeroCard('down');
        break;
      case 'togglePause':
        session.togglePause();
        break;
      case 'toggleHud':
        toggleHud(); // keydown counts as user activation for the PiP window
        break;
      case 'scriptBigger':
        bumpScriptSize(1);
        break;
      case 'scriptSmaller':
        bumpScriptSize(-1);
        break;
    }
  };
  useHotkeys(onHotkey, hud.pipWindow?.document ?? null);

  const closeDialog = () => setDialog(null);

  return (
    <div className="flex h-screen flex-col overflow-hidden">
      <Header
        session={session}
        mode={mode}
        hudOpen={Boolean(hud.pipWindow)}
        hudSupported={hudSupported()}
        onEditFocus={() => setDialog('focus')}
        onEnd={() => setDialog('end')}
        onStartListening={startListening}
        onStopListening={() => void session.stop()}
        onNewMeeting={() => setDialog('new')}
        onToggleHud={toggleHud}
        onShowShortcuts={() => setDialog('shortcuts')}
        onExportTranscript={exportTranscript}
      />
      <LiveFeed
        session={session}
        mode={mode}
        selection={selection}
        whisperRef={whisperRef}
        onSelectCard={select}
        onBackToLatest={followLive}
        onDismiss={dismiss}
        onShowLast={followLive}
        onStartListening={startListening}
      />
      {hud.pipWindow && (
        <Hud
          pipWindow={hud.pipWindow}
          session={session}
          selection={selection}
          onPrev={prevCard}
          onNext={nextCard}
          onAnswerNow={answerNow}
          onClose={hud.close}
        />
      )}

      {dialog === 'focus' && <EditGoalModal initialGoal={goal} initialMemory={memory} busy={drafting} onClose={closeDialog} onSave={saveFocus} />}
      {dialog === 'end' && <EndMeetingDialog session={session} onClose={closeDialog} onNewMeeting={onNewMeeting} />}
      {dialog === 'shortcuts' && <ShortcutsDialog onClose={closeDialog} />}
      {dialog === 'new' && (
        <NewMeetingDialog
          running={running}
          rehearsal={session.source === 'rehearsal'}
          onClose={closeDialog}
          onExport={exportTranscript}
          onConfirm={onNewMeeting}
        />
      )}
    </div>
  );
}

function ShortcutsDialog({ onClose }: { onClose: () => void }) {
  return (
    <Modal
      size="sm"
      icon={<Keyboard className="h-5 w-5" />}
      title="Keyboard shortcuts"
      description="They work in the heads-up display too. ⌥ shortcuts pause while you type in a text field."
      onClose={onClose}
    >
      <dl className="divide-y divide-line text-sm">
        {SHORTCUTS.map((s) => (
          <div key={s.keys} className="flex items-center justify-between gap-4 py-2">
            <dt className="text-muted">{s.label}</dt>
            <dd>
              <kbd className="kbd whitespace-nowrap px-1.5 py-0.5 text-xs text-fg">{s.keys}</kbd>
            </dd>
          </div>
        ))}
      </dl>
    </Modal>
  );
}

function NewMeetingDialog({
  running,
  rehearsal,
  onClose,
  onExport,
  onConfirm,
}: {
  running: boolean;
  rehearsal: boolean;
  onClose: () => void;
  onExport: () => void;
  onConfirm: () => void;
}) {
  return (
    <Modal
      size="sm"
      icon={<RotateCcw className="h-5 w-5" />}
      title="Start a new meeting?"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn-quiet mr-auto" onClick={onExport}>
            <Download className="h-4 w-4" aria-hidden /> Export transcript
          </button>
          <button type="button" className="btn-ghost" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn bg-danger text-canvas hover:bg-danger/90" onClick={onConfirm}>
            New meeting
          </button>
        </>
      }
    >
      <p className="text-sm leading-relaxed text-muted">
        {running ? 'Sidekick stops listening, and this ' : 'This '}
        {rehearsal ? 'rehearsal is cleared.' : 'meeting’s transcript, cards and ledger are removed from this browser.'} Want the minutes? Use{' '}
        <span className="font-medium text-fg">End</span> first.
      </p>
    </Modal>
  );
}
