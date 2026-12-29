// Server-side OpenRouter helper: per-model request parameters, error mapping
// and the SSE → plain-text stream used by /api/advice and /api/chat.
// TODO(security): authenticate + rate-limit callers before any non-localhost use.
import { AVAILABLE_MODELS, DEFAULT_MODEL_ID, resolveModel, type AIModelOption } from '../types.ts';
import { createSseParser } from './sse.ts';

export const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';
export const GEMINI_OPENAI_URL = 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions';

/** Safety caps; Gemini 3/4 share max_tokens with thinking, so ledger/coach get extra headroom. */
export const MAX_TOKENS = { card: 1200, chat: 1500, ledger: 4096, coach: 4096 } as const;

export interface ChatMsg {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export class UpstreamError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function inferModelOption(id: string): AIModelOption {
  const isReasoning = /^google\/gemini-[34]|^openai\/o[134]/.test(id);
  return {
    id,
    name: id,
    provider: id.startsWith('anthropic/')
      ? 'Anthropic'
      : id.startsWith('openai/')
      ? 'OpenAI'
      : id.startsWith('deepseek/')
      ? 'DeepSeek'
      : 'Google',
    billing: id.startsWith('google/') ? 'gemini' : 'openrouter',
    description: 'From DEFAULT_LLM_MODEL',
    ...(isReasoning ? { reasoningEffort: 'low' as const, omitTemperature: true } : { temperature: 0.4 }),
  };
}

/**
 * Known ids pass; unknown ids fall back to DEFAULT_LLM_MODEL (trusted server
 * config) and then to the default model. Doubles as the model allowlist.
 */
export function resolveServerModel(requested: unknown): AIModelOption {
  const known = AVAILABLE_MODELS.find((m) => m.id === requested);
  if (known) return known;
  const envId = process.env.DEFAULT_LLM_MODEL?.trim();
  if (envId) return AVAILABLE_MODELS.find((m) => m.id === envId) ?? inferModelOption(envId);
  return resolveModel(DEFAULT_MODEL_ID);
}

export function buildChatBody(opts: {
  model: AIModelOption;
  messages: ChatMsg[];
  maxTokens: number;
  stream: boolean;
  responseFormat?: Record<string, unknown>;
}): Record<string, unknown> {
  const { model } = opts;
  const body: Record<string, unknown> = {
    model: model.id,
    messages: opts.messages,
    max_tokens: opts.maxTokens,
    stream: opts.stream,
  };
  if (!model.omitTemperature && typeof model.temperature === 'number') body.temperature = model.temperature;
  // Anthropic budgets need ≥ 1024 tokens < max_tokens, so reasoning is only sent where configured.
  if (model.reasoningEffort) body.reasoning = { effort: model.reasoningEffort, exclude: true };
  if (opts.responseFormat) body.response_format = opts.responseFormat;
  return body;
}

/**
 * Adapts an OpenRouter chat-completions payload for Google's direct
 * OpenAI-compatible endpoint (`generativelanguage.googleapis.com/v1beta/openai`):
 * strips the `google/` model prefix and converts OpenRouter's `reasoning` object
 * into the standard `reasoning_effort` field.
 */
export function toGeminiOpenAiBody(body: Record<string, unknown>): Record<string, unknown> {
  const next: Record<string, unknown> = {
    ...body,
    model: String(body.model ?? '').replace(/^google\//, ''),
  };
  const reasoning = body.reasoning as { effort?: unknown } | undefined;
  if (reasoning && typeof reasoning === 'object') {
    delete next.reasoning;
    if (typeof reasoning.effort === 'string') next.reasoning_effort = reasoning.effort;
  }
  return next;
}

/** Generic, user-facing text for upstream failures (details stay server-side). */
export function describeUpstreamStatus(status: number, provider: 'gemini' | 'openrouter' = 'openrouter'): string {
  if (status === 401 || status === 403) {
    return provider === 'gemini'
      ? 'Gemini rejected the API key. Check GEMINI_API_KEY in .env.local.'
      : 'OpenRouter rejected the API key. Check OPENROUTER_API_KEY in .env.local.';
  }
  if (status === 402) return 'OpenRouter credits are exhausted. Top up and retry.';
  if (status === 404 && provider === 'gemini') {
    return 'The selected Gemini model is unavailable for this API key/project. Switch models.';
  }
  if (status === 408 || status === 504) return 'The model took too long to respond. Try again.';
  if (status === 429) return 'Rate limited by the model provider. Try again in a moment.';
  return 'The model provider returned an error. Try again or switch models.';
}

export async function openRouterFetch(body: Record<string, unknown>, signal?: AbortSignal): Promise<Response> {
  const isGoogle = String(body.model ?? '').startsWith('google/');
  const geminiKey = process.env.GEMINI_API_KEY || process.env.API_KEY;
  if (isGoogle && geminiKey) {
    const geminiBody = toGeminiOpenAiBody(body);
    const res = await fetch(GEMINI_OPENAI_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${geminiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(geminiBody),
      signal,
    });
    if (!res.ok) {
      console.error(`[gemini-live] upstream ${res.status} for ${String(geminiBody.model)}`);
      throw new UpstreamError(res.status >= 500 ? 502 : res.status, describeUpstreamStatus(res.status, 'gemini'));
    }
    return res;
  }

  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) {
    throw new UpstreamError(
      500,
      isGoogle
        ? 'Server is missing GEMINI_API_KEY and OPENROUTER_API_KEY (.env.local).'
        : 'Server is missing OPENROUTER_API_KEY (.env.local).',
    );
  }
  const res = await fetch(OPENROUTER_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      'HTTP-Referer': 'http://localhost:3000',
      'X-Title': 'Sidekick',
    },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) {
    // Log status + provider error code only; never prompt/transcript content.
    let code = '';
    try {
      const data = (await res.json()) as { error?: { code?: unknown; message?: unknown } };
      code = String(data?.error?.code ?? '');
    } catch {
      /* non-JSON error body */
    }
    console.error(`[openrouter] upstream ${res.status}${code ? ` (${code})` : ''} for ${String(body.model)}`);
    throw new UpstreamError(res.status >= 500 ? 502 : res.status, describeUpstreamStatus(res.status, 'openrouter'));
  }
  return res;
}

/**
 * OpenRouter SSE → plain UTF-8 text of `choices[0].delta.content`.
 * Comments (": OPENROUTER PROCESSING") and reasoning deltas are dropped;
 * `[DONE]` closes; an error frame errors the stream so the client can show it.
 */
export function openRouterTextStream(upstream: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const reader = upstream.getReader();
  let finished = false; // [DONE] seen, error frame seen, or cancelled
  let errored = false;
  let cancelled = false;

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      const parser = createSseParser((event) => {
        if (finished) return;
        if (event.data === '[DONE]') {
          finished = true;
          return;
        }
        let json: { choices?: { delta?: { content?: unknown } }[]; error?: { message?: unknown } };
        try {
          json = JSON.parse(event.data);
        } catch {
          return; // ignore malformed frames
        }
        if (json.error) {
          finished = true;
          errored = true;
          console.error('[openrouter] mid-stream error frame');
          controller.error(new Error('The model stream failed. Try again.'));
          return;
        }
        const piece = json.choices?.[0]?.delta?.content;
        if (typeof piece === 'string' && piece) controller.enqueue(encoder.encode(piece));
      });
      try {
        while (!finished) {
          const { value, done } = await reader.read();
          if (done) break;
          parser.push(decoder.decode(value, { stream: true }));
        }
        if (!finished) {
          parser.push(decoder.decode());
          parser.flush();
        }
        if (!errored && !cancelled) controller.close();
      } catch (err) {
        if (!errored && !cancelled) {
          errored = true;
          controller.error(err);
        }
      } finally {
        if (finished) reader.cancel().catch(() => undefined);
      }
    },
    cancel(reason) {
      finished = true;
      cancelled = true;
      return reader.cancel(reason).catch(() => undefined);
    },
  });
}

export const STREAM_HEADERS = {
  'Content-Type': 'text/plain; charset=utf-8',
  'Cache-Control': 'no-store, no-transform',
  'X-Content-Type-Options': 'nosniff',
  'X-Accel-Buffering': 'no',
} as const;
