'use client';
// Transcript rail. Finalized blocks re-render only when their own text/name/matches change
// (memo rows); interim text lives in a separate component, so a partial word re-renders
// one line, not the list. Includes Yogurt-inspired deterministic speaker colors and
// inline ⌘F search with match stepping (zero innerHTML).
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, ChevronDown, ChevronUp, Copy, PanelLeftClose, Search, UserRoundPen, X } from 'lucide-react';
import { useStore, useStoreSelector } from '../../hooks/useSilentObserver';
import { suggestedNames } from '../../lib/ledger';
import type { LiveSession } from '../../lib/live/session';
import { speakerColorFor, speakerOrder } from '../../lib/speakerColors';
import { formatShortTime } from '../../lib/time';
import { keepMatchIndex, splitHighlightSegments, stepMatchIndex, transcriptMatches } from '../../lib/transcriptFind';
import type { TranscriptMatch } from '../../lib/transcriptFind';
import { displayName, groupBlocks } from '../../lib/transcriptWindow';
import { isQuestion } from '../../lib/triggerPolicy';
import type { Channel, SpeakerNames } from '../../types';
import { toast } from '../ui/Toaster';

function RenameInput({ initial, onDone }: { initial: string; onDone: (value: string | null) => void }) {
  const ref = useRef<HTMLInputElement>(null);
  const finished = useRef(false);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  const finish = (value: string | null) => {
    if (finished.current) return;
    finished.current = true;
    onDone(value);
  };
  return (
    <input
      ref={ref}
      defaultValue={initial}
      maxLength={40}
      aria-label="Speaker name"
      className="field h-7 w-40 px-2 py-0.5 text-xs"
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          finish(e.currentTarget.value);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          finish(null);
        }
      }}
      onBlur={(e) => finish(e.currentTarget.value)}
    />
  );
}

interface BlockMatchSlice {
  start: number;
  end: number;
  globalIndex: number;
}

interface BlockRowProps {
  blockId: string;
  speakerKey: string;
  channel: Channel;
  startMs: number;
  text: string;
  name: string;
  badgeClass: string | null;
  editing: boolean;
  matches: readonly BlockMatchSlice[] | null;
  activeMatchIndex: number;
  onEdit: (blockId: string | null) => void;
  onRename: (speakerKey: string, name: string) => void;
}

const BlockRow = memo(function BlockRow({
  blockId,
  speakerKey,
  channel,
  startMs,
  text,
  name,
  badgeClass,
  editing,
  matches,
  activeMatchIndex,
  onEdit,
  onRename,
}: BlockRowProps) {
  const you = speakerKey === 'you';
  const question = channel === 'them' && isQuestion(text);
  const highlighted = matches && matches.length > 0 ? splitHighlightSegments(text, matches) : null;

  return (
    <li className={`cv-row rounded-lg px-2 py-1.5 ${question ? 'bg-accent/5 ring-1 ring-inset ring-accent/15' : ''}`}>
      <div className="mb-0.5 flex items-center gap-2 text-xs">
        {editing ? (
          <RenameInput
            initial={name}
            onDone={(value) => {
              onEdit(null);
              if (value !== null && value.trim() !== name) onRename(speakerKey, value);
            }}
          />
        ) : you ? (
          <span className="rounded-md bg-you/15 px-1.5 py-0.5 font-medium text-you">{name}</span>
        ) : (
          <button
            type="button"
            onClick={() => onEdit(blockId)}
            title="Rename speaker (applies to earlier lines too)"
            className={`rounded-md border px-1.5 py-0.5 font-medium transition-colors hover:ring-1 hover:ring-accent/50 ${
              badgeClass ?? 'border-transparent bg-surface-2 text-fg'
            }`}
          >
            {name}
          </button>
        )}
        <time className="tabular-nums text-muted">{formatShortTime(startMs)}</time>
        {question && (
          <span className="rounded bg-accent/15 px-1 font-semibold text-accent" title="Question">
            ?
          </span>
        )}
      </div>
      <p className="text-[0.95rem] leading-relaxed">
        {highlighted
          ? highlighted.map((part, idx) =>
              part.matched ? (
                <mark
                  key={idx}
                  data-active-match={part.matchIndex === activeMatchIndex ? 'true' : undefined}
                  className={
                    part.matchIndex === activeMatchIndex
                      ? 'rounded bg-accent px-0.5 text-canvas ring-2 ring-accent/40'
                      : 'rounded bg-warn/30 px-0.5 text-fg'
                  }
                >
                  {part.text}
                </mark>
              ) : (
                <span key={idx}>{part.text}</span>
              ),
            )
          : text}
      </p>
    </li>
  );
});

const InterimLines = memo(function InterimLines({ session, names }: { session: LiveSession; names: SpeakerNames }) {
  const interim = useStore(session.stores.interim);
  const lines = [interim.them, interim.you].filter((l): l is NonNullable<typeof l> => Boolean(l && l.text.trim()));
  if (!lines.length) return null;
  return (
    <div className="mt-1 space-y-1 px-2" aria-hidden>
      {lines.map((l) => (
        <p key={l.speakerKey} className="text-[0.95rem] italic leading-relaxed text-muted">
          <span className="mr-1.5 text-xs font-medium not-italic">▸ {displayName(l.speakerKey, names)}</span>
          {l.text}
        </p>
      ))}
    </div>
  );
});

/** Names the ledger heard in introductions, offered as one-click renames (never applied silently). */
const NameSuggestions = memo(function NameSuggestions({ session, names }: { session: LiveSession; names: SpeakerNames }) {
  const room = useStoreSelector(session.stores.ledger, (s) => s.ledger.room);
  const segments = useStoreSelector(session.stores.transcript, (s) => s.segments);
  const [skipped, setSkipped] = useState<Record<string, string>>({});
  const suggestions = useMemo(() => suggestedNames(room, names, segments), [room, names, segments]);
  const entries = Object.entries(suggestions).filter(([key, name]) => skipped[key] !== name);
  if (!entries.length) return null;
  return (
    <div data-name-suggestions className="fade-in mx-2 mb-2 flex flex-wrap items-center gap-1.5 rounded-lg border border-line bg-surface-2/60 px-2.5 py-1.5 text-xs">
      <UserRoundPen className="h-3.5 w-3.5 shrink-0 text-muted" aria-hidden />
      <span className="text-muted">Heard introductions:</span>
      {entries.map(([key, name]) => (
        <span key={key} className="inline-flex items-center gap-0.5">
          <button
            type="button"
            className="chip border-accent/50 text-accent hover:bg-accent/10"
            onClick={() => session.renameSpeaker(key, name)}
            title={`Rename ${displayName(key, names)} to ${name}`}
          >
            {displayName(key, names)} → {name}
          </button>
          <button type="button" className="icon-action h-5 w-5" onClick={() => setSkipped((s) => ({ ...s, [key]: name }))} aria-label={`Not ${name}`}>
            <X className="h-3 w-3" />
          </button>
        </span>
      ))}
      {entries.length > 1 && (
        <button type="button" className="btn-quiet h-6 px-2 text-xs" onClick={() => entries.forEach(([key, name]) => session.renameSpeaker(key, name))}>
          Apply all
        </button>
      )}
    </div>
  );
});

export const TranscriptRail = memo(function TranscriptRail({
  session,
  onCollapse,
}: {
  session: LiveSession;
  onCollapse?: () => void;
}) {
  const segments = useStoreSelector(session.stores.transcript, (s) => s.segments);
  const names = useStore(session.stores.names);
  const running = useStoreSelector(session.stores.status, (s) => s.phase !== 'idle' && s.phase !== 'stopped' && s.phase !== 'error');
  const blocks = useMemo(() => groupBlocks(segments), [segments]);
  const order = useMemo(() => speakerOrder([], blocks.map((b) => b.speakerKey)), [blocks]);

  const [editing, setEditing] = useState<string | null>(null);
  const [away, setAway] = useState(false);
  const [findOpen, setFindOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [selectedMatch, setSelectedMatch] = useState<TranscriptMatch | null>(null);

  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const findInputRef = useRef<HTMLInputElement>(null);
  const pinned = useRef(true);

  const matches = useMemo(() => (findOpen ? transcriptMatches(blocks, query) : []), [findOpen, blocks, query]);
  const activeIndex = useMemo(() => keepMatchIndex(matches, selectedMatch), [matches, selectedMatch]);

  const matchesByBlock = useMemo(() => {
    if (!matches.length) return null;
    const map = new Map<string, BlockMatchSlice[]>();
    matches.forEach((m, globalIndex) => {
      const list = map.get(m.blockId) ?? [];
      list.push({ start: m.start, end: m.end, globalIndex });
      map.set(m.blockId, list);
    });
    return map;
  }, [matches]);

  // External ⌘F event opens and focuses the find bar.
  useEffect(() => {
    const onFind = () => {
      setFindOpen(true);
      requestAnimationFrame(() => {
        findInputRef.current?.focus();
        findInputRef.current?.select();
      });
    };
    window.addEventListener('sidekick:find-transcript', onFind);
    return () => window.removeEventListener('sidekick:find-transcript', onFind);
  }, []);

  // Scroll the active search match into view cleanly.
  useEffect(() => {
    if (!findOpen || !matches.length) return;
    const el = scrollRef.current?.querySelector<HTMLElement>('[data-active-match="true"]');
    if (el) {
      pinned.current = false;
      el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  }, [findOpen, activeIndex, matches.length, query]);

  const onEdit = useCallback((blockId: string | null) => setEditing(blockId), []);
  const onRename = useCallback((key: string, name: string) => session.renameSpeaker(key, name), [session]);

  useEffect(() => {
    const el = scrollRef.current;
    const content = contentRef.current;
    if (!el || !content) return;
    const onScroll = () => {
      const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
      pinned.current = atBottom;
      setAway(!atBottom);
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

  const jumpToLive = () => {
    const el = scrollRef.current;
    if (!el) return;
    pinned.current = true;
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  };

  const openFind = () => {
    setFindOpen(true);
    requestAnimationFrame(() => {
      findInputRef.current?.focus();
      findInputRef.current?.select();
    });
  };

  const closeFind = () => {
    setFindOpen(false);
    setQuery('');
    setSelectedMatch(null);
  };

  const stepMatch = (delta: number) => {
    if (!matches.length) return;
    const nextIdx = stepMatchIndex(activeIndex, delta, matches.length);
    setSelectedMatch(matches[nextIdx] ?? null);
  };

  const copy = () => {
    navigator.clipboard.writeText(session.exportTranscript()).then(
      () => toast('Transcript copied.'),
      () => toast('Couldn’t copy the transcript.', 'error'),
    );
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-11 shrink-0 items-center gap-2 border-b border-line pl-4 pr-2">
        <h2 className="rail-title">Transcript</h2>
        {blocks.length > 0 && <span className="text-xs tabular-nums text-muted">{blocks.length} turns</span>}
        <div className="ml-auto flex items-center">
          <button
            type="button"
            className={`icon-action ${findOpen ? 'bg-surface-2 text-accent' : ''}`}
            onClick={() => (findOpen ? closeFind() : openFind())}
            aria-label="Find in transcript (⌘F)"
            title="Find in transcript (⌘F)"
            disabled={!blocks.length}
          >
            <Search className="h-4 w-4" />
          </button>
          <button type="button" className="icon-action" onClick={copy} aria-label="Copy transcript" title="Copy transcript" disabled={!blocks.length}>
            <Copy className="h-4 w-4" />
          </button>
          {onCollapse && (
            <button type="button" className="icon-action" onClick={onCollapse} aria-label="Hide transcript" title="Hide transcript">
              <PanelLeftClose className="h-4 w-4" />
            </button>
          )}
        </div>
      </div>

      {findOpen && (
        <div className="fade-in flex shrink-0 items-center gap-1.5 border-b border-line bg-surface/80 px-2.5 py-1.5">
          <Search className="h-3.5 w-3.5 shrink-0 text-muted" aria-hidden />
          <input
            ref={findInputRef}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setSelectedMatch(null);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                closeFind();
              } else if (e.key === 'Enter') {
                e.preventDefault();
                stepMatch(e.shiftKey ? -1 : 1);
              }
            }}
            placeholder="Find in transcript…"
            aria-label="Find in transcript"
            className="min-w-0 flex-1 bg-transparent text-xs text-fg placeholder:text-muted/70 focus:outline-none"
          />
          {query.trim() && (
            <span className="text-[11px] tabular-nums text-muted">
              {matches.length ? `${activeIndex + 1} / ${matches.length}` : '0 / 0'}
            </span>
          )}
          <button type="button" className="icon-action h-6 w-6" onClick={() => stepMatch(-1)} disabled={!matches.length} aria-label="Previous match">
            <ChevronUp className="h-3.5 w-3.5" />
          </button>
          <button type="button" className="icon-action h-6 w-6" onClick={() => stepMatch(1)} disabled={!matches.length} aria-label="Next match">
            <ChevronDown className="h-3.5 w-3.5" />
          </button>
          <button type="button" className="icon-action h-6 w-6" onClick={closeFind} aria-label="Close search">
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      <div className="relative min-h-0 flex-1">
        <div ref={scrollRef} className="scroll-thin h-full overflow-y-auto px-2 py-3">
          <div ref={contentRef}>
            <NameSuggestions session={session} names={names} />
            {blocks.length === 0 ? (
              <p className="px-2 py-6 text-sm text-muted">
                {running ? 'Listening… the transcript appears here as people speak.' : 'Nothing transcribed yet.'}
              </p>
            ) : (
              <ul className="space-y-1">
                {blocks.map((b) => (
                  <BlockRow
                    key={b.id}
                    blockId={b.id}
                    speakerKey={b.speakerKey}
                    channel={b.channel}
                    startMs={b.startMs}
                    text={b.text}
                    name={displayName(b.speakerKey, names)}
                    badgeClass={speakerColorFor(b.speakerKey, order)?.className ?? null}
                    editing={editing === b.id}
                    matches={matchesByBlock?.get(b.id) ?? null}
                    activeMatchIndex={activeIndex}
                    onEdit={onEdit}
                    onRename={onRename}
                  />
                ))}
              </ul>
            )}
            <InterimLines session={session} names={names} />
          </div>
        </div>
        {away && (
          <button
            type="button"
            onClick={jumpToLive}
            className="fade-in absolute bottom-3 left-1/2 inline-flex -translate-x-1/2 items-center gap-1 rounded-full border border-line bg-surface-2 px-3 py-1 text-xs font-medium shadow-lg hover:text-accent"
          >
            <ArrowDown className="h-3.5 w-3.5" aria-hidden /> Jump to live
          </button>
        )}
      </div>
    </div>
  );
});
