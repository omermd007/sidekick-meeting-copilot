// Live SSE stream for the Meetings Hub:
// - Watches the local inbox/ and completed/ folders for changes (HTTP upserts or manual file drops)
// - Emits a fresh snapshot immediately whenever a brief lands or local midnight flips
// TODO(security): authenticate + rate-limit before any non-localhost use.
import fs from 'node:fs';
import type { NextRequest } from 'next/server';
import { getLocalBrainStatus } from '@/lib/brain/manifest';
import { localDayKey } from '@/lib/dayKey';
import { ensureDataDirs, listCompletedMeetings, listUpcomingMeetings } from '@/lib/meetingsStore';

export const dynamic = 'force-dynamic';

function snapshotJson(): string {
  return JSON.stringify({
    dayKey: localDayKey(),
    upcoming: listUpcomingMeetings(),
    completed: listCompletedMeetings(),
    brainStatus: getLocalBrainStatus(),
  });
}

export async function GET(req: NextRequest) {
  const { inbox, inboxToday, completed } = ensureDataDirs();
  const encoder = new TextEncoder();

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      let lastSent = '';
      let debounce: ReturnType<typeof setTimeout> | null = null;
      const watchers: fs.FSWatcher[] = [];

      const send = (force = false) => {
        if (closed) return;
        try {
          const payload = snapshotJson();
          if (!force && payload === lastSent) return;
          lastSent = payload;
          controller.enqueue(encoder.encode(`event: snapshot\ndata: ${payload}\n\n`));
        } catch {
          cleanup();
        }
      };

      const scheduleSend = () => {
        if (closed) return;
        if (debounce) clearTimeout(debounce);
        debounce = setTimeout(() => send(false), 180);
      };

      for (const dir of [inbox, inboxToday, completed]) {
        try {
          const w = fs.watch(dir, { persistent: false }, () => scheduleSend());
          watchers.push(w);
        } catch {
          /* fs.watch optional fallback to timer */
        }
      }

      // Send initial snapshot immediately.
      send(true);

      // Periodic tick: catches local midnight rollover and any dir changes fs.watch missed.
      const tick = setInterval(() => {
        if (closed) return;
        send(false);
        try {
          controller.enqueue(encoder.encode(': keepalive\n\n'));
        } catch {
          cleanup();
        }
      }, 10_000);

      const cleanup = () => {
        if (closed) return;
        closed = true;
        if (debounce) clearTimeout(debounce);
        clearInterval(tick);
        for (const w of watchers) {
          try {
            w.close();
          } catch {
            /* ignore */
          }
        }
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      };

      req.signal.addEventListener('abort', cleanup, { once: true });
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-store, no-transform',
      Connection: 'keep-alive',
    },
  });
}
