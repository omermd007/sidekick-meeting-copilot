'use client';
// End: stop capture (Deepgram drain) → final ledger pass → minutes → download.
// Failures show inline with Retry; nothing is lost (the session stays readable and is
// still in IndexedDB until you start a new meeting).
import type { ReactNode } from 'react';
import { useState } from 'react';
import { CircleCheck, Download, FileText, LoaderCircle, RotateCcw, TriangleAlert } from 'lucide-react';
import type { LiveSession } from '../lib/live/session';
import { downloadText, minutesDocument, minutesFilename } from '../lib/minutes';
import { buildBrainTelemetry, buildCallTelemetry, buildCardTelemetry, buildSuppressedTelemetry } from '../lib/telemetry';
import { displayName } from '../lib/transcriptWindow';
import { GeminiSparkle } from './ui/GoogleIcons';
import { Modal } from './ui/Modal';

type State =
  | { kind: 'confirm' }
  | { kind: 'working'; step: 'stopping' | 'minutes' }
  | { kind: 'done'; filename: string; doc: string }
  | { kind: 'error'; message: string };

interface EndMeetingDialogProps {
  session: LiveSession;
  onClose: () => void;
  onNewMeeting: () => void;
}

async function readError(res: Response): Promise<string> {
  try {
    const data = (await res.json()) as { error?: unknown };
    if (typeof data.error === 'string' && data.error.trim()) return data.error;
  } catch {
    /* not JSON */
  }
  return 'Sidekick couldn’t write the minutes. Try again.';
}

export function EndMeetingDialog({ session, onClose, onNewMeeting }: EndMeetingDialogProps) {
  const [state, setState] = useState<State>({ kind: 'confirm' });
  const working = state.kind === 'working';

  const run = async () => {
    try {
      setState({ kind: 'working', step: 'stopping' });
      await session.stop(); // no-op when already stopped
      const payload = session.notesPayload();
      if (!payload.transcript.trim()) {
        setState({ kind: 'error', message: 'Nothing was transcribed, so there’s nothing to summarize yet.' });
        return;
      }
      setState({ kind: 'working', step: 'minutes' });
      const res = await fetch('/api/notes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw new Error(await readError(res));
      const data = (await res.json()) as { notes?: string; title?: string };
      if (!data.notes) throw new Error('The minutes came back empty. Try again.');
      const endedAt = Date.now();
      const doc = minutesDocument(data.notes, payload.transcript);
      const filename = minutesFilename(data.title ?? '', endedAt);
      downloadText(filename, doc);

      // Archive to today's local disk library (auto-purges tomorrow).
      if (session.source === 'live') {
        const cfg = session.stores.config.get();
        const startedAt = session.stores.status.get().startedAt ?? endedAt;
        const segments = session.stores.transcript.get().segments;
        const names = session.stores.names.get();
        const cards = session.stores.advice.get().cards;
        const suppressed = session.stores.advice.get().suppressed;
        const coachAnalyses = session.stores.coach.get().analyses;
        const factCheckAlerts = session.stores.factCheck.get().alerts;
        const chatMessages = session.stores.chat.get().messages;
        const ledger = session.stores.ledger.get().ledger;
        const cardTelemetry = buildCardTelemetry(cards, startedAt);
        const suppressedTriggers = buildSuppressedTelemetry(suppressed, startedAt);
        const brainTelemetry = buildBrainTelemetry({
          hotPackSlug: cfg.hotPackSlug ?? cfg.projectSlug,
          brainBuiltAt: cfg.brainBuiltAt,
          brainSyncedAt: cfg.brainSyncedAt,
          cards,
          coachAnalyses,
          startedAt,
        });
        const callTelemetry = buildCallTelemetry({
          config: cfg,
          startedAt,
          endedAt,
          coachAnalyses,
          factCheckAlerts,
          chatTurnCount: chatMessages.filter((m) => m.role === 'user').length,
        });
        const cleanSegments = segments
          .filter((s) => !s.echo)
          .map((s) => ({
            id: s.id,
            speaker: displayName(s.speakerKey, names),
            channel: s.channel,
            text: s.text,
            startMs: s.startMs,
            endMs: s.endMs,
          }));
        void fetch('/api/meetings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            kind: 'completed',
            id: cfg.meetingId || cfg.sessionId,
            title: cfg.meetingTitle || data.title?.replace(/_/g, ' ') || cfg.projectName,
            projectName: cfg.projectName,
            startedAt,
            endedAt,
            attendees: cfg.attendees,
            minutes: data.notes,
            transcript: payload.transcript,
            segments: cleanSegments,
            ledger,
            scratchpadNotes: payload.scratchpadNotes,
            meetingFocus: cfg.projectGoal,
            segmentCount: cleanSegments.length,
            cardCount: cards.length,
            cardTelemetry,
            suppressedTriggers,
            ...(brainTelemetry ? { brainTelemetry } : {}),
            callTelemetry,
          }),
        }).catch(() => undefined);
      }

      setState({ kind: 'done', filename, doc });
    } catch (err) {
      setState({ kind: 'error', message: err instanceof Error && err.message ? err.message : 'Something went wrong. Try again.' });
    }
  };

  let body: ReactNode;
  let footer: ReactNode;
  if (state.kind === 'confirm') {
    body = (
      <p className="text-sm leading-relaxed text-muted">
        Sidekick stops listening (your mic and the shared tab are released), finishes the transcript and ledger, then downloads one
        Markdown file: the minutes with decisions and action items on top, the full transcript below.
      </p>
    );
    footer = (
      <>
        <button type="button" className="btn-quiet" onClick={onClose}>
          Cancel
        </button>
        <button type="button" className="btn-primary" onClick={run}>
          <GeminiSparkle className="h-4 w-4" /> End &amp; write minutes
        </button>
      </>
    );
  } else if (state.kind === 'working') {
    body = (
      <p className="flex items-center gap-2.5 text-sm" role="status">
        <LoaderCircle className="h-4 w-4 animate-spin text-accent" aria-hidden />
        {state.step === 'stopping' ? 'Finishing the transcript and ledger…' : 'Writing the minutes… (about 10–30 seconds)'}
      </p>
    );
    footer = (
      <button type="button" className="btn-primary" disabled>
        Working…
      </button>
    );
  } else if (state.kind === 'done') {
    body = (
      <div className="flex items-start gap-2.5 text-sm">
        <CircleCheck className="mt-0.5 h-4 w-4 shrink-0 text-live" aria-hidden />
        <div>
          <p className="font-medium">Minutes downloaded &amp; saved to Today&rsquo;s Meetings</p>
          <p className="break-all text-muted">{state.filename}</p>
        </div>
      </div>
    );
    footer = (
      <>
        <button type="button" className="btn-quiet mr-auto" onClick={() => downloadText(state.filename, state.doc)}>
          <Download className="h-4 w-4" aria-hidden /> Download again
        </button>
        <button type="button" className="btn-ghost" onClick={onClose}>
          Back to the meeting
        </button>
        <button type="button" className="btn-primary" onClick={onNewMeeting}>
          Today&rsquo;s meetings
        </button>
      </>
    );
  } else {
    body = (
      <div role="alert" className="flex items-start gap-2.5 rounded-lg border border-danger/40 bg-danger/10 px-3 py-2.5 text-sm">
        <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-danger" aria-hidden />
        <p>{state.message}</p>
      </div>
    );
    footer = (
      <>
        <button type="button" className="btn-quiet" onClick={onClose}>
          Close
        </button>
        <button type="button" className="btn-primary" onClick={run}>
          <RotateCcw className="h-4 w-4" aria-hidden /> Retry
        </button>
      </>
    );
  }

  return (
    <Modal
      size="sm"
      icon={<FileText className="h-5 w-5" />}
      title={state.kind === 'done' ? 'Meeting ended' : 'End meeting & write minutes'}
      onClose={onClose}
      dismissible={!working}
      footer={footer}
    >
      {body}
    </Modal>
  );
}
