'use client';
// "Add meeting" dialog for the Meetings Hub: saves a brief to today's local queue via
// POST /api/meetings (brief upsert). The parent mounts it only while open, so every open
// starts with a fresh form.
import { useState } from 'react';
import { CalendarPlus, LoaderCircle, Plus } from 'lucide-react';
import type { MeetingBrief } from '../types';
import { Modal } from './ui/Modal';

interface AddMeetingModalProps {
  onClose: () => void;
  onAdded: (brief: MeetingBrief) => void;
}

/** Combine today's local date with an "HH:MM" time input into an ISO timestamp. */
function todayAtIso(hhmm: string): string | undefined {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
  if (!m) return undefined;
  const d = new Date();
  d.setHours(Number(m[1]), Number(m[2]), 0, 0);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

export function AddMeetingModal({ onClose, onAdded }: AddMeetingModalProps) {
  const [title, setTitle] = useState('');
  const [time, setTime] = useState('');
  const [focus, setFocus] = useState('');
  const [memory, setMemory] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async () => {
    if (!title.trim() || saving) return;
    setSaving(true);
    setError(null);
    try {
      const startTime = time ? todayAtIso(time) : undefined;
      const res = await fetch('/api/meetings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: 'brief',
          source: 'manual',
          title: title.trim(),
          ...(startTime ? { startTime } : {}),
          meetingFocus: focus.trim(),
          ...(memory.trim() ? { projectMemory: memory.trim() } : {}),
        }),
      });
      const data = (await res.json().catch(() => ({}))) as { meeting?: MeetingBrief; error?: string };
      if (!res.ok || !data.meeting) throw new Error(data.error || 'Couldn’t add meeting.');
      onAdded(data.meeting);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Couldn’t add meeting.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      size="lg"
      icon={<CalendarPlus className="h-5 w-5" />}
      title="Add meeting"
      description="Queue a meeting for today. It clears automatically tomorrow."
      onClose={onClose}
      dismissible={!saving}
      footer={
        <>
          <button type="button" className="btn-quiet mr-auto" onClick={onClose} disabled={saving}>
            Cancel
          </button>
          <button type="button" className="btn-primary" onClick={() => void save()} disabled={!title.trim() || saving}>
            {saving ? <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden /> : <Plus className="h-4 w-4" aria-hidden />}
            Add to today
          </button>
        </>
      }
    >
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_9rem]">
          <div>
            <label htmlFor="add-meeting-title" className="label">
              Title
            </label>
            <input
              id="add-meeting-title"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="e.g. Weekly sync with Acme"
              maxLength={160}
              className="field"
              autoFocus
            />
          </div>
          <div>
            <label htmlFor="add-meeting-time" className="label">
              Start time <span className="font-normal text-muted">(optional)</span>
            </label>
            <input id="add-meeting-time" type="time" value={time} onChange={(e) => setTime(e.target.value)} className="field" />
          </div>
        </div>

        <div>
          <label htmlFor="add-meeting-focus" className="label">
            Meeting focus <span className="font-normal text-muted">(optional — you can add it later)</span>
          </label>
          <textarea
            id="add-meeting-focus"
            rows={4}
            value={focus}
            onChange={(e) => setFocus(e.target.value)}
            placeholder="Goal, agenda, who is in the room, and what Sidekick should help you with…"
            className="field resize-y leading-relaxed"
          />
        </div>

        <div>
          <label htmlFor="add-meeting-memory" className="label">
            Notes / memory <span className="font-normal text-muted">(optional)</span>
          </label>
          <textarea
            id="add-meeting-memory"
            rows={4}
            value={memory}
            onChange={(e) => setMemory(e.target.value)}
            placeholder="Background facts, prior decisions, constraints…"
            className="field resize-y font-mono text-xs leading-relaxed"
          />
        </div>

        {error && (
          <p role="alert" className="rounded-lg border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-fg">
            {error}
          </p>
        )}
        <button type="submit" hidden aria-hidden tabIndex={-1} />
      </form>
    </Modal>
  );
}
