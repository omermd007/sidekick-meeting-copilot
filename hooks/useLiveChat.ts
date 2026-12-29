'use client';
// Whisper chat bound to the live session: answers stream into the assistant bubble,
// context (transcript, ledger, briefing) is read from the session at send time, and
// the input stays editable while an answer streams.
import { useCallback } from 'react';
import type { LiveSession } from '../lib/live/session';
import { useStore } from './useSilentObserver';

export function useLiveChat(session: LiveSession) {
  const { messages, streaming } = useStore(session.stores.chat);
  const send = useCallback((text: string) => session.sendChat(text), [session]);
  const stop = useCallback(() => session.stopChat(), [session]);
  const clear = useCallback(() => session.clearChat(), [session]);
  return { messages, streaming, send, stop, clear };
}
