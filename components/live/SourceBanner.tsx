'use client';
// The one banner above the hero card for things that need a click: meeting audio
// missing / lost / silent, transcription offline, or a restored meeting that isn't
// listening yet. Tab sharing runs straight from the click (getDisplayMedia needs it).
import type { ReactNode } from 'react';
import { useState } from 'react';
import { Info, MonitorUp, Play, RotateCcw, TriangleAlert, X } from 'lucide-react';
import { useStore } from '../../hooks/useSilentObserver';
import { requestMeetingTab } from '../../lib/audio/capture';
import type { LiveSession } from '../../lib/live/session';
import { toast } from '../ui/Toaster';

type Tone = 'info' | 'warn' | 'danger';

const TONE_CLASS: Record<Tone, string> = {
  info: 'border-accent/35 bg-accent/10',
  warn: 'border-warn/45 bg-warn/10',
  danger: 'border-danger/45 bg-danger/10',
};

const TONE_ICON: Record<Tone, ReactNode> = {
  info: <Info className="mt-0.5 h-4 w-4 shrink-0 text-accent" aria-hidden />,
  warn: <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-warn" aria-hidden />,
  danger: <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-danger" aria-hidden />,
};

function Banner({ tone, children, actions }: { tone: Tone; children: ReactNode; actions: ReactNode }) {
  return (
    <div role={tone === 'danger' ? 'alert' : 'status'} className={`fade-in flex flex-wrap items-start gap-3 rounded-xl border px-4 py-3 text-sm ${TONE_CLASS[tone]}`}>
      {TONE_ICON[tone]}
      <div className="min-w-[12rem] flex-1">{children}</div>
      <div className="flex items-center gap-1.5">{actions}</div>
    </div>
  );
}

/** Share (or re-share) the meeting tab into a running session. Call from a click. */
export function shareMeetingTab(session: LiveSession) {
  void requestMeetingTab().then(({ stream, error }) => {
    if (stream) {
      session.attachMeeting(stream);
      toast('Meeting tab shared.');
    } else if (error) {
      toast(error, 'error');
    }
  });
}

export function SourceBanner({ session, onStartListening }: { session: LiveSession; onStartListening: () => void }) {
  const status = useStore(session.stores.status);
  const [hideMicOnly, setHideMicOnly] = useState(false);
  const running = status.phase === 'live' || status.phase === 'reconnecting' || status.phase === 'paused';

  if (status.phase === 'error') {
    const reconnect = session.canRetryConnection();
    return (
      <Banner
        tone="danger"
        actions={
          <button type="button" className="btn-ghost h-8" onClick={() => (reconnect ? session.retryConnection() : onStartListening())}>
            <RotateCcw className="h-3.5 w-3.5" aria-hidden /> {reconnect ? 'Retry' : 'Try again'}
          </button>
        }
      >
        <p className="font-medium">{reconnect ? 'Transcription is offline.' : 'Sidekick couldn’t start listening.'}</p>
        {status.error && <p className="text-muted">{status.error}</p>}
      </Banner>
    );
  }

  if (status.phase === 'idle' && status.startedAt && status.source === 'live') {
    return (
      <Banner
        tone="info"
        actions={
          <button type="button" className="btn-primary h-8" onClick={onStartListening}>
            <Play className="h-3.5 w-3.5" aria-hidden /> Resume listening
          </button>
        }
      >
        <p className="font-medium">Meeting restored. Listening is off.</p>
        <p className="text-muted">Your transcript, cards and ledger are back. Resume to keep going, or End to write the minutes.</p>
      </Banner>
    );
  }

  if (!running || status.source !== 'live') return null;

  const reshare = (
    <button type="button" className="btn-ghost h-8" onClick={() => shareMeetingTab(session)}>
      <MonitorUp className="h-3.5 w-3.5" aria-hidden /> Re-share tab
    </button>
  );

  if (status.meetingAudio === 'lost') {
    return (
      <Banner tone="warn" actions={reshare}>
        <p className="font-medium">Meeting audio lost.</p>
        <p className="text-muted">The shared tab stopped. Only your microphone is being transcribed.</p>
      </Banner>
    );
  }

  if (status.meetingAudio === 'silent') {
    return (
      <Banner tone="warn" actions={reshare}>
        <p className="font-medium">No sound from the shared tab for 2 minutes.</p>
        <p className="text-muted">Wrong tab, or “Also share tab audio” was off? Re-share the meeting tab.</p>
      </Banner>
    );
  }

  if (status.meetingAudio === 'none' && !hideMicOnly) {
    return (
      <Banner
        tone="info"
        actions={
          <>
            <button type="button" className="btn-ghost h-8" onClick={() => shareMeetingTab(session)}>
              <MonitorUp className="h-3.5 w-3.5" aria-hidden /> Share meeting tab
            </button>
            <button type="button" className="icon-action" onClick={() => setHideMicOnly(true)} aria-label="Hide this message">
              <X className="h-4 w-4" />
            </button>
          </>
        }
      >
        <p className="font-medium">Meeting audio isn’t captured.</p>
        <p className="text-muted">Only your microphone is on. Share the meeting tab so Sidekick can tell you apart from everyone else.</p>
      </Banner>
    );
  }

  return null;
}
