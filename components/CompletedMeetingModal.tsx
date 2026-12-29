'use client';
// Review modal for today's completed meetings (Minutes, Transcript, Ledger, My Notes).
import { useState } from 'react';
import { Check, Copy, Download, FileText, Trash2 } from 'lucide-react';
import { downloadText, minutesDocument, minutesFilename } from '../lib/minutes';
import { formatDuration, formatShortTime } from '../lib/time';
import type { CompletedMeeting } from '../types';
import { Modal } from './ui/Modal';
import { RichText } from './ui/RichText';
import { toast } from './ui/Toaster';

type ReviewTab = 'minutes' | 'transcript' | 'ledger' | 'notes';

export function CompletedMeetingModal({
  meeting,
  onClose,
  onDelete,
}: {
  meeting: CompletedMeeting;
  onClose: () => void;
  onDelete: (id: string) => void;
}) {
  const [tab, setTab] = useState<ReviewTab>('minutes');
  const [copied, setCopied] = useState(false);

  const fullDoc = minutesDocument(meeting.minutes || `# ${meeting.title}`, meeting.transcript);

  const copy = () => {
    const text =
      tab === 'transcript'
        ? meeting.transcript
        : tab === 'notes'
          ? meeting.scratchpadNotes ?? ''
          : meeting.minutes || fullDoc;
    void navigator.clipboard.writeText(text).then(
      () => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1_200);
        toast('Copied.');
      },
      () => toast('Couldn’t copy.', 'error'),
    );
  };

  const download = () => {
    downloadText(minutesFilename(meeting.title, meeting.endedAt), fullDoc);
    toast('Markdown downloaded.');
  };

  const tabs: { id: ReviewTab; label: string; show: boolean }[] = [
    { id: 'minutes', label: 'Minutes', show: true },
    { id: 'transcript', label: 'Transcript', show: true },
    { id: 'ledger', label: 'Ledger', show: Boolean(meeting.ledger) },
    { id: 'notes', label: 'My notes', show: Boolean(meeting.scratchpadNotes?.trim()) },
  ];

  return (
    <Modal
      size="lg"
      icon={<FileText className="h-5 w-5" />}
      title={meeting.title}
      description={`${meeting.projectName} · ${formatShortTime(meeting.startedAt)} · ${formatDuration(meeting.durationMs)}`}
      onClose={onClose}
      footer={
        <>
          <button
            type="button"
            className="btn-quiet mr-auto text-danger hover:text-danger"
            onClick={() => onDelete(meeting.id)}
          >
            <Trash2 className="h-4 w-4" aria-hidden /> Remove
          </button>
          <button type="button" className="btn-ghost" onClick={copy}>
            {copied ? <Check className="h-4 w-4 text-live" aria-hidden /> : <Copy className="h-4 w-4" aria-hidden />}
            {copied ? 'Copied' : 'Copy'}
          </button>
          <button type="button" className="btn-primary" onClick={download}>
            <Download className="h-4 w-4" aria-hidden /> Download .md
          </button>
        </>
      }
    >
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line pb-2.5">
          <div className="flex items-center gap-1">
            {tabs
              .filter((t) => t.show)
              .map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setTab(t.id)}
                  className={`rounded-lg px-2.5 py-1 text-xs font-medium transition-colors ${
                    tab === t.id ? 'bg-surface-2 text-fg' : 'text-muted hover:text-fg'
                  }`}
                >
                  {t.label}
                </button>
              ))}
          </div>
        </div>

        <div className="scroll-thin max-h-[55vh] overflow-y-auto pr-1 text-sm">
          {tab === 'minutes' && (
            meeting.minutes ? (
              <RichText text={meeting.minutes} className="leading-relaxed" />
            ) : (
              <p className="text-muted">No minutes generated for this session.</p>
            )
          )}

          {tab === 'transcript' && (
            <pre className="whitespace-pre-wrap font-sans text-sm leading-relaxed text-fg">
              {meeting.transcript || 'No transcript recorded.'}
            </pre>
          )}

          {tab === 'ledger' && meeting.ledger && (
            <div className="space-y-4">
              {meeting.ledger.summary && (
                <div>
                  <h4 className="mb-1 text-xs font-semibold uppercase tracking-wider text-muted">Summary</h4>
                  <p className="leading-relaxed text-fg">{meeting.ledger.summary}</p>
                </div>
              )}
              {meeting.ledger.decisions.length > 0 && (
                <div>
                  <h4 className="mb-1 text-xs font-semibold uppercase tracking-wider text-muted">Decisions</h4>
                  <ul className="list-disc space-y-1 pl-5">
                    {meeting.ledger.decisions.map((d, i) => (
                      <li key={i}>
                        {d.text}
                        {d.by ? <span className="text-muted"> — {d.by}</span> : null}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {meeting.ledger.actionItems.length > 0 && (
                <div>
                  <h4 className="mb-1 text-xs font-semibold uppercase tracking-wider text-muted">Action items</h4>
                  <ul className="list-disc space-y-1 pl-5">
                    {meeting.ledger.actionItems.map((a, i) => (
                      <li key={i}>
                        <strong>{a.owner}:</strong> {a.task}
                        {a.due ? <span className="text-muted"> (due {a.due})</span> : null}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {meeting.ledger.openQuestions.length > 0 && (
                <div>
                  <h4 className="mb-1 text-xs font-semibold uppercase tracking-wider text-muted">Open questions</h4>
                  <ul className="list-disc space-y-1 pl-5">
                    {meeting.ledger.openQuestions.map((q, i) => (
                      <li key={i}>
                        {q.text}
                        {q.askedBy ? <span className="text-muted"> — {q.askedBy}</span> : null}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}

          {tab === 'notes' && (
            <pre className="whitespace-pre-wrap font-mono text-xs leading-relaxed text-fg">
              {meeting.scratchpadNotes}
            </pre>
          )}
        </div>
      </div>
    </Modal>
  );
}
