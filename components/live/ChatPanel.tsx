'use client';
// Whisper chat thread. Answers stream into the assistant bubble (rendered with React,
// never innerHTML). Autoscroll stays pinned to the newest message until you scroll up.
import { memo, useEffect, useRef } from 'react';
import { Trash2 } from 'lucide-react';
import { useLiveChat } from '../../hooks/useLiveChat';
import { useSmoothText } from '../../hooks/useSmoothText';
import type { LiveSession } from '../../lib/live/session';
import { formatShortTime } from '../../lib/time';
import type { ChatMessage } from '../../types';
import { GeminiSparkle } from '../ui/GoogleIcons';
import { RichText } from '../ui/RichText';
import { QUICK_PROMPTS } from './WhisperBar';

const Message = memo(function Message({ message }: { message: ChatMessage }) {
  const user = message.role === 'user';
  const smoothContent = useSmoothText(message.content, !user && Boolean(message.pending));
  return (
    <li className={`flex flex-col gap-1 ${user ? 'items-end' : 'items-start'}`}>
      <span className="px-1 text-xs text-muted">
        {user ? 'You' : 'Sidekick'} · {formatShortTime(message.createdAt)}
      </span>
      {user ? (
        <p className="max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-tr-sm border border-accent/30 bg-accent/10 px-3.5 py-2.5 text-sm leading-relaxed">
          {message.content}
        </p>
      ) : (
        <div
          className={`max-w-[95%] rounded-2xl rounded-tl-sm border px-3.5 py-2.5 text-sm leading-relaxed ${
            message.error ? 'border-danger/40 bg-danger/10' : 'border-line bg-surface'
          }`}
        >
          {message.pending && !message.content ? (
            <span className="flex items-center gap-2 text-muted" aria-live="polite">
              <span className="caret" /> Reading the transcript…
            </span>
          ) : (
            <RichText text={smoothContent} caret={Boolean(message.pending)} />
          )}
        </div>
      )}
    </li>
  );
});

export function ChatPanel({ session, onPrompt }: { session: LiveSession; onPrompt: (prompt: string) => void }) {
  const { messages, streaming, clear } = useLiveChat(session);
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);

  useEffect(() => {
    const el = scrollRef.current;
    const content = contentRef.current;
    if (!el || !content) return;
    const onScroll = () => {
      pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
    };
    const ro = new ResizeObserver(() => {
      if (pinned.current) el.scrollTop = el.scrollHeight;
    });
    ro.observe(content);
    el.addEventListener('scroll', onScroll, { passive: true });
    el.scrollTop = el.scrollHeight;
    return () => {
      ro.disconnect();
      el.removeEventListener('scroll', onScroll);
    };
  }, []);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div ref={scrollRef} className="scroll-thin min-h-0 flex-1 overflow-y-auto">
        <div ref={contentRef} className="px-1 py-2">
          {messages.length === 0 ? (
            <div className="flex flex-col items-center gap-3 px-4 py-10 text-center">
              <div className="flex h-11 w-11 items-center justify-center rounded-full bg-accent/10 text-accent">
                <GeminiSparkle colored className="h-5 w-5" />
              </div>
              <h2 className="text-lg font-semibold">Whisper to Sidekick</h2>
              <p className="max-w-md text-sm text-muted">
                Ask what someone meant, get an exact line to say, or give an instruction like “don’t bring up pricing”. Sidekick reads the
                live transcript, the ledger and your project memory.
              </p>
              <div className="grid w-full max-w-md grid-cols-1 gap-2 sm:grid-cols-2">
                {QUICK_PROMPTS.map((q) => (
                  <button key={q.label} type="button" onClick={() => onPrompt(q.prompt)} className="btn-ghost justify-start py-2 text-left">
                    {q.label}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <>
              <div className="mb-2 flex justify-end">
                <button type="button" className="btn-quiet h-7 px-2 text-xs" onClick={clear} disabled={streaming}>
                  <Trash2 className="h-3.5 w-3.5" aria-hidden /> Clear chat
                </button>
              </div>
              <ul className="space-y-4">
                {messages.map((m) => (
                  <Message key={m.id} message={m} />
                ))}
              </ul>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
