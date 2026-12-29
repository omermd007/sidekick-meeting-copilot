// Whisper chat engine: streams /api/chat answers into the assistant bubble. Plain TS.
// Context (transcript, ledger, briefing) is read from the live session at send time.
import type { ChatMessage } from '../../types.ts';
import type { IdentityFields } from '../identity.ts';
import { newId } from '../ids.ts';
import type { Store } from '../store.ts';

export interface ChatState {
  messages: ChatMessage[];
  streaming: boolean;
}

export const EMPTY_CHAT: ChatState = { messages: [], streaming: false };

export interface ChatContext extends IdentityFields {
  model: string;
  verified?: boolean;
  projectName?: string;
  projectSlug?: string;
  hotContextFile?: string;
  hotContext?: string;
  projectGoal: string;
  projectMemory: string;
  briefing: string;
  ledger: string;
  /** renderRoom(): who is here, newcomers, pending asks, coach note. */
  room: string;
  transcript: string;
}

export interface ChatEngineDeps {
  store: Store<ChatState>;
  getContext: () => ChatContext;
  fetch?: typeof fetch;
  now?: () => number;
  scheduleRender?: (fn: () => void) => void;
  endpoint?: string;
}

export interface ChatEngine {
  send: (text: string) => Promise<void>;
  stop: () => void;
  clear: () => void;
}

const MAX_HISTORY = 30;
const MAX_MESSAGE_CHARS = 8_000;

export function createChatEngine(deps: ChatEngineDeps): ChatEngine {
  const store = deps.store;
  const doFetch = deps.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const now = deps.now ?? Date.now;
  const render = deps.scheduleRender ?? ((fn: () => void) => fn());
  const endpoint = deps.endpoint ?? '/api/chat';
  let controller: AbortController | null = null;

  function patchMessage(id: string, patch: Partial<ChatMessage>) {
    store.set((s) => ({ ...s, messages: s.messages.map((m) => (m.id === id ? { ...m, ...patch } : m)) }));
  }

  return {
    async send(text) {
      const question = text.trim();
      if (!question || store.get().streaming) return;
      const user: ChatMessage = { id: newId('msg'), role: 'user', content: question, createdAt: now() };
      const reply: ChatMessage = { id: newId('msg'), role: 'assistant', content: '', createdAt: now(), pending: true };
      const history = [...store.get().messages.filter((m) => !m.error && !m.pending && m.content.trim()), user]
        .slice(-MAX_HISTORY)
        .map((m) => ({ role: m.role, content: m.content.slice(0, MAX_MESSAGE_CHARS) }));
      store.set((s) => ({ messages: [...s.messages, user, reply], streaming: true }));

      const ctrl = new AbortController();
      controller = ctrl;
      let content = '';
      let renderQueued = false;
      const flush = () => {
        renderQueued = false;
        patchMessage(reply.id, { content });
      };
      try {
        const res = await doFetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...deps.getContext(), messages: history }),
          signal: ctrl.signal,
        });
        if (!res.ok || !res.body) {
          const data = (await res.json().catch(() => ({}))) as { error?: unknown };
          throw new Error(typeof data.error === 'string' ? data.error : 'Sidekick could not answer. Try again.');
        }
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          content += decoder.decode(value, { stream: true });
          if (!renderQueued) {
            renderQueued = true;
            render(flush);
          }
        }
        content += decoder.decode();
        patchMessage(reply.id, { content: content.trim() || 'No answer was generated.', pending: false });
      } catch (err) {
        const aborted = err instanceof Error && err.name === 'AbortError';
        if (aborted) patchMessage(reply.id, { content: content.trim() ? `${content.trim()} …` : 'Stopped.', pending: false });
        else {
          const message = err instanceof Error && err.message ? err.message : 'Sidekick could not answer. Try again.';
          patchMessage(reply.id, {
            content: content.trim() ? `${content.trim()}\n\n(Answer interrupted: ${message})` : message,
            pending: false,
            error: !content.trim(),
          });
        }
      } finally {
        if (controller === ctrl) controller = null;
        store.set((s) => ({ ...s, streaming: false }));
      }
    },
    stop() {
      controller?.abort();
    },
    clear() {
      controller?.abort();
      store.set(EMPTY_CHAT);
    },
  };
}
