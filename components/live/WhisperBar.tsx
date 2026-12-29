'use client';
// Whisper box (⌘K) + live mid-call diagram/screenshot uploader (⌘V paste, drag-drop,
// or file picker) + quick prompts. Sending a text question switches the center column
// to Chat; uploading a screenshot without text adds its Gemini Vision topology reading
// straight into the active session briefing without leaving your current tab.
import type { ChangeEvent, DragEvent, RefObject } from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowUp, FileText, ImagePlus, Layers, LoaderCircle, Square, Trash2, X } from 'lucide-react';
import { useLiveChat } from '../../hooks/useLiveChat';
import { useStoreSelector } from '../../hooks/useSilentObserver';
import { mergeDiagramIntoBriefing } from '../../lib/diagramPrompt';
import { mergeKeyterms } from '../../lib/keyterms';
import type { LiveSession } from '../../lib/live/session';
import { formatClock, formatShortTime } from '../../lib/time';
import { formatTranscript } from '../../lib/transcriptWindow';
import type { SessionConfig } from '../../types';
import { Modal } from '../ui/Modal';
import { RichText } from '../ui/RichText';
import { toast } from '../ui/Toaster';

/** v3's quick prompts (wording kept); labels shortened for the chip row. */
export const QUICK_PROMPTS: { label: string; prompt: string }[] = [
  {
    label: 'What should I say next?',
    prompt: 'What is the best exact script or talking point for me to say right now based on the latest transcript?',
  },
  {
    label: 'Explain that',
    prompt: 'What was just said or asked in the last minute of the transcript? Explain the core point simply.',
  },
  {
    label: 'Discovery questions',
    prompt: 'Suggest 2-3 deep, high-impact discovery questions I should ask the other side right now.',
  },
  {
    label: 'Summarize last 2 min',
    prompt: 'Give me a 2-bullet concise summary of the key takeaways from the last 2 minutes of the meeting.',
  },
];

const MAX_FILES = 5;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const ALLOWED_MIME = /^(image\/(png|jpeg|jpg|webp)|application\/pdf)$/i;
const ALLOWED_EXT = /\.(png|jpe?g|webp|pdf)$/i;

function normalizeDiagramFile(file: File, index: number): File | null {
  const mime = (file.type || '').toLowerCase();
  const name = file.name || '';
  if (!ALLOWED_MIME.test(mime) && !ALLOWED_EXT.test(name)) {
    toast(`"${name || 'File'}" isn’t supported. Use PNG, JPG, WebP, or PDF.`, 'error');
    return null;
  }
  if (file.size > MAX_FILE_BYTES) {
    toast(`"${name || 'Screenshot'}" is larger than 10 MB.`, 'error');
    return null;
  }
  // Clipboard screenshots arrive as generic "image.png"; give each a timestamped label.
  if (!name || /^image\.(png|jpe?g|webp)$/i.test(name)) {
    const ext = mime === 'image/jpeg' || mime === 'image/jpg' ? 'jpg' : mime === 'image/webp' ? 'webp' : 'png';
    const stamp = formatClock(Date.now()).replace(/:/g, '-');
    const suffix = index > 0 ? `-${index + 1}` : '';
    return new File([file], `screenshot-${stamp}${suffix}.${ext}`, { type: file.type || `image/${ext}` });
  }
  return file;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

interface DiagramUploadResult {
  analysis?: string;
  sources?: string[];
  keyterms?: string[];
  error?: string;
}

interface WhisperBarProps {
  session: LiveSession;
  inputRef: RefObject<HTMLInputElement | null>;
  onSent: () => void;
  chips?: boolean;
}

export function WhisperBar({ session, inputRef, onSent, chips = true }: WhisperBarProps) {
  const { streaming, send, stop } = useLiveChat(session);
  const briefing = useStoreSelector(session.stores.config, (c) => c.briefing ?? '');
  const sourceCount = useStoreSelector(session.stores.config, (c) => c.briefingSources?.length ?? 0);

  const [text, setText] = useState('');
  const [staged, setStaged] = useState<File[]>([]);
  const [uploading, setUploading] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [viewerOpen, setViewerOpen] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const stageFiles = useCallback(
    (rawFiles: File[]) => {
      const valid: File[] = [];
      rawFiles.forEach((f, idx) => {
        const normalized = normalizeDiagramFile(f, idx);
        if (normalized) valid.push(normalized);
      });
      if (valid.length === 0) return;
      setStaged((prev) => {
        const combined = [...prev, ...valid];
        if (combined.length > MAX_FILES) {
          toast(`Up to ${MAX_FILES} screenshots at once.`, 'info');
          return combined.slice(0, MAX_FILES);
        }
        return combined;
      });
      inputRef.current?.focus();
    },
    [inputRef],
  );

  // Global screenshot paste (⌘V anywhere in the live window stages clipboard images).
  useEffect(() => {
    const doc = formRef.current?.ownerDocument ?? document;
    const onPaste = (e: ClipboardEvent) => {
      if (uploading) return;
      const items = Array.from(e.clipboardData?.items ?? []);
      const files = items
        .filter((it) => it.kind === 'file' && ALLOWED_MIME.test(it.type))
        .map((it) => it.getAsFile())
        .filter((f): f is File => f !== null);
      if (files.length === 0) return;
      e.preventDefault();
      stageFiles(files);
    };
    doc.addEventListener('paste', onPaste);
    return () => doc.removeEventListener('paste', onPaste);
  }, [stageFiles, uploading]);

  const onPickFiles = (e: ChangeEvent<HTMLInputElement>) => {
    const picked = Array.from(e.target.files ?? []);
    e.target.value = '';
    if (picked.length) stageFiles(picked);
  };

  const onDrop = (e: DragEvent<HTMLFormElement>) => {
    e.preventDefault();
    setDragOver(false);
    if (uploading) return;
    const dropped = Array.from(e.dataTransfer?.files ?? []);
    if (dropped.length) stageFiles(dropped);
  };

  const removeStaged = (idx: number) => {
    setStaged((prev) => prev.filter((_, i) => i !== idx));
  };

  const uploadAndApply = async (filesToUpload: File[], note: string) => {
    setUploading(true);
    try {
      const cfg = session.stores.config.get();
      const transcriptTail = formatTranscript(session.stores.transcript.get().segments, session.stores.names.get()).slice(-4_000);
      const body = new FormData();
      for (const f of filesToUpload) body.append('files', f);
      body.append('projectGoal', cfg.projectGoal);
      body.append('transcriptTail', transcriptTail);
      if (cfg.userName) body.append('userName', cfg.userName);
      if (cfg.userRole) body.append('userRole', cfg.userRole);
      if (note) body.append('note', note);

      const res = await fetch('/api/diagram', { method: 'POST', body });
      const data = (await res.json().catch(() => ({}))) as DiagramUploadResult;
      if (!res.ok || !data.analysis) {
        throw new Error(data.error || 'Could not read that diagram. Try again.');
      }

      const sources = data.sources?.length ? data.sources : filesToUpload.map((f) => f.name);
      const latestCfg = session.stores.config.get();
      const nextBriefing = mergeDiagramIntoBriefing(latestCfg.briefing, {
        sources,
        timeLabel: formatShortTime(Date.now()),
        note: note || undefined,
        analysis: data.analysis,
      });
      const nextSources = Array.from(new Set([...(latestCfg.briefingSources ?? []), ...sources]));
      const nextKeyterms = mergeKeyterms(latestCfg.keyterms, data.keyterms ?? []);

      // Update live config store + IndexedDB journal without replacing the session.
      const patchConfig = session.updateContext as (patch: Partial<SessionConfig>) => void;
      patchConfig({
        briefing: nextBriefing,
        briefingSources: nextSources,
        keyterms: nextKeyterms,
      });

      setStaged([]);
      setText('');

      if (note) {
        void send(`[Uploaded diagram: ${sources.join(', ')}] ${note}`);
        onSent();
      } else {
        toast(`Diagram added to live context (${sources.join(', ')})`);
      }
    } catch (err) {
      toast(err instanceof Error && err.message ? err.message : 'Diagram upload failed.', 'error');
    } finally {
      setUploading(false);
    }
  };

  const submit = (value: string) => {
    if (uploading) return;
    const q = value.trim();
    if (staged.length > 0) {
      void uploadAndApply(staged, q);
      return;
    }
    if (!q || streaming) return;
    void send(q);
    setText('');
    onSent();
  };

  const clearBriefing = () => {
    const patchConfig = session.updateContext as (patch: Partial<SessionConfig>) => void;
    patchConfig({ briefing: undefined, briefingSources: undefined });
    setViewerOpen(false);
    toast('Cleared diagram & document briefing from this session.', 'info');
  };

  const busy = uploading || streaming;

  return (
    <div className="space-y-2">
      {staged.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 rounded-xl border border-accent/40 bg-accent/5 px-2.5 py-1.5 text-xs">
          {staged.map((f, idx) => (
            <span key={`${f.name}-${idx}`} className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-surface px-2 py-1 text-fg">
              {f.type === 'application/pdf' ? (
                <FileText className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden />
              ) : (
                <ImagePlus className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden />
              )}
              <span className="max-w-[160px] truncate font-medium">{f.name}</span>
              <span className="text-muted">({formatSize(f.size)})</span>
              <button
                type="button"
                disabled={uploading}
                onClick={() => removeStaged(idx)}
                className="rounded p-0.5 text-muted hover:bg-surface-2 hover:text-fg disabled:opacity-50"
                aria-label={`Remove ${f.name}`}
              >
                <X className="h-3 w-3" />
              </button>
            </span>
          ))}
          <span className="ml-auto text-[11px] text-muted">
            {uploading ? 'Distilling diagram with Gemini Vision…' : 'Press ↵ to add to context, or type a question first'}
          </span>
        </div>
      )}

      <form
        ref={formRef}
        onDragOver={(e) => {
          e.preventDefault();
          if (!dragOver) setDragOver(true);
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={onDrop}
        className={`flex items-center gap-2 rounded-xl border bg-canvas p-1.5 pl-2 transition-colors focus-within:border-accent/60 focus-within:ring-2 focus-within:ring-accent/20 ${
          dragOver ? 'border-accent bg-accent/5 ring-2 ring-accent/25' : 'border-line'
        }`}
        onSubmit={(e) => {
          e.preventDefault();
          submit(text);
        }}
      >
        <input
          ref={fileInputRef}
          type="file"
          accept="image/png,image/jpeg,image/webp,application/pdf,.png,.jpg,.jpeg,.webp,.pdf"
          multiple
          className="hidden"
          onChange={onPickFiles}
        />
        <button
          type="button"
          disabled={uploading}
          onClick={() => fileInputRef.current?.click()}
          className="btn-icon h-8 w-8 shrink-0 text-muted hover:text-fg disabled:opacity-50"
          aria-label="Upload diagram or screenshot"
          title="Upload diagram/screenshot (PNG, JPG, WebP, PDF) — or paste with ⌘V"
        >
          {uploading ? <LoaderCircle className="h-4 w-4 animate-spin text-accent" /> : <ImagePlus className="h-4 w-4" />}
        </button>

        <input
          ref={inputRef}
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder={
            staged.length > 0
              ? 'Optional note or question about this diagram (or press ↵ to add to context)…'
              : 'Ask Sidekick, whisper an instruction, or paste a screenshot (⌘V)…'
          }
          aria-label="Ask Sidekick"
          className="min-w-0 flex-1 bg-transparent py-1.5 text-sm text-fg placeholder:text-muted/80 focus:outline-none"
        />
        <kbd className="kbd hidden text-muted sm:inline">⌘K</kbd>
        {streaming && staged.length === 0 ? (
          <button type="button" className="btn-icon h-8 w-8" onClick={stop} aria-label="Stop answer" title="Stop">
            <Square className="h-3.5 w-3.5" />
          </button>
        ) : (
          <button
            type="submit"
            className="btn-primary h-8 w-8 p-0"
            disabled={uploading || (!text.trim() && staged.length === 0)}
            aria-label={staged.length > 0 ? 'Upload diagram' : 'Send'}
            title={staged.length > 0 ? 'Distill diagram into live context (↵)' : 'Send (↵)'}
          >
            {uploading ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <ArrowUp className="h-4 w-4" />}
          </button>
        )}
      </form>

      {chips && (
        <div className="no-scrollbar flex items-center gap-1.5 overflow-x-auto">
          {sourceCount > 0 && (
            <button
              type="button"
              onClick={() => setViewerOpen(true)}
              className="chip shrink-0 border-accent/50 bg-accent/10 py-1 font-medium text-accent transition-colors hover:bg-accent/20"
              title="View distilled diagrams & documents in live context"
            >
              <Layers className="h-3 w-3" aria-hidden />
              {sourceCount} {sourceCount === 1 ? 'diagram/doc' : 'diagrams/docs'}
            </button>
          )}
          {QUICK_PROMPTS.map((q) => (
            <button
              key={q.label}
              type="button"
              disabled={busy}
              onClick={() => submit(q.prompt)}
              className="chip shrink-0 whitespace-nowrap py-1 transition-colors hover:border-accent/50 hover:text-fg disabled:opacity-50"
            >
              {q.label}
            </button>
          ))}
        </div>
      )}

      {viewerOpen && (
        <Modal
          size="lg"
          icon={<Layers className="h-5 w-5" />}
          title="Visual & Document Context"
          description="Live cards (Now), Coach (⌥K), Whisper Chat, and Minutes all read this extracted context."
          onClose={() => setViewerOpen(false)}
          footer={
            <>
              <button type="button" className="btn-quiet mr-auto text-danger hover:text-danger" onClick={clearBriefing}>
                <Trash2 className="h-4 w-4" aria-hidden /> Clear visual context
              </button>
              <button
                type="button"
                className="btn-ghost"
                onClick={() => {
                  setViewerOpen(false);
                  fileInputRef.current?.click();
                }}
              >
                <ImagePlus className="h-4 w-4" aria-hidden /> Upload another
              </button>
              <button type="button" className="btn-primary" onClick={() => setViewerOpen(false)}>
                Done
              </button>
            </>
          }
        >
          {briefing.trim() ? (
            <div className="text-sm leading-relaxed">
              <RichText text={briefing} />
            </div>
          ) : (
            <p className="text-sm text-muted">No diagrams or documents in context yet.</p>
          )}
        </Modal>
      )}
    </div>
  );
}
