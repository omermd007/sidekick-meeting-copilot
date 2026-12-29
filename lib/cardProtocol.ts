// Streaming-friendly card protocol. The model answers:
//
//   GIST: Tokenize PII at ingestion with Sensitive Data Protection
//   REPLYING_TO: Speaker 2 | "how do we keep PII out of the analytics layer?"
//   GROUNDING: docs
//   MODE: verified_answer
//   ---
//   That's the right place to draw the line. I'd tokenize at ingestion…
//
// The server may also append a grounded-sources trailer after the stream body:
//   [[SIDEKICK_SOURCES: cloud.google.com · Private Service Connect || ...]]
//
// parseCard() runs on every streamed chunk, tolerates markdown decoration
// ("**GIST:**"), missing fields and a missing separator. If the model ignores
// the protocol entirely, the whole text becomes the script and the gist is its
// first sentence.
import type { CardMode, CardType, Grounding } from '../types.ts';
import { splitSentences, truncateWords } from './text.ts';

export const SOURCES_TRAILER_PREFIX = '[[SIDEKICK_SOURCES:';
export const META_TRAILER_PREFIX = '[[SIDEKICK_META:';

export interface CardStreamMeta {
  ttftMs?: number;
  cachedTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  retrievalMs?: number;
  searchAttached?: boolean;
  searchUsed?: boolean;
}

export function formatSourcesTrailer(sources: readonly string[]): string {
  const clean = sources.map((s) => s.replace(/[\r\n|\[\]]+/g, ' ').trim()).filter(Boolean);
  if (clean.length === 0) return '';
  return `\n${SOURCES_TRAILER_PREFIX} ${clean.join(' || ')}]]`;
}

export function formatMetaTrailer(meta: CardStreamMeta): string {
  const parts: string[] = [];
  if (typeof meta.ttftMs === 'number' && Number.isFinite(meta.ttftMs) && meta.ttftMs >= 0) {
    parts.push(`ttft=${Math.round(meta.ttftMs)}`);
  }
  if (typeof meta.cachedTokens === 'number' && Number.isFinite(meta.cachedTokens) && meta.cachedTokens > 0) {
    parts.push(`cached=${Math.round(meta.cachedTokens)}`);
  }
  if (typeof meta.inputTokens === 'number' && Number.isFinite(meta.inputTokens) && meta.inputTokens > 0) {
    parts.push(`in=${Math.round(meta.inputTokens)}`);
  }
  if (typeof meta.outputTokens === 'number' && Number.isFinite(meta.outputTokens) && meta.outputTokens > 0) {
    parts.push(`out=${Math.round(meta.outputTokens)}`);
  }
  if (typeof meta.retrievalMs === 'number' && Number.isFinite(meta.retrievalMs) && meta.retrievalMs >= 0) {
    parts.push(`brainMs=${Math.round(meta.retrievalMs * 100) / 100}`);
  }
  if (meta.searchAttached !== undefined) {
    parts.push(`search=${meta.searchAttached ? 1 : 0}`);
  }
  if (meta.searchUsed !== undefined) {
    parts.push(`searchUsed=${meta.searchUsed ? 1 : 0}`);
  }
  if (parts.length === 0) return '';
  return `\n${META_TRAILER_PREFIX} ${parts.join(' ')}]]`;
}

/**
 * Deterministic spoken-text sanitizer: guarantees zero em dashes (—) or spaced
 * en dashes (–) in card headlines and teleprompter scripts, replacing them with
 * natural spoken punctuation while keeping hyphenated product names intact.
 */
export function sanitizeSpokenText(text: string): string {
  if (!text) return text;
  return text
    .replace(/\s*\u2014\s*/g, ', ')
    .replace(/\s+\u2013\s+/g, ', ')
    .replace(/\u2013/g, '-')
    .replace(/,\s*,+/g, ',')
    .replace(/([.?!])\s*,/g, '$1');
}

export interface ParsedCard {
  cardType?: CardType;
  gist?: string;
  replyingTo?: { speaker: string; quote: string };
  grounding: Grounding;
  mode?: CardMode;
  sources?: string[];
  meta?: CardStreamMeta;
  script: string;
  /** Header finished (or absent) → `script` is safe to render. */
  headerDone: boolean;
  /** The model used the TYPE/GIST/REPLYING_TO/GROUNDING header. */
  protocol: boolean;
}

export const GIST_MAX_WORDS = 12;

const HEADER_LINE = /^[\s#>*_`-]*(TYPE|CARD[\s_-]?TYPE|GIST|REPLYING[\s_-]?TO|GROUNDING|MODE)[\s*_`]*[:\-–—][\s*_`]*(.*)$/i;
const SEPARATOR = /^\s*(?:-{3,}|\*{3,}|_{3,}|—{2,})\s*$/;
const HEADER_PREFIXES = ['TYPE:', 'CARD_TYPE:', 'CARD TYPE:', 'GIST:', 'REPLYING_TO:', 'REPLYING TO:', 'GROUNDING:', 'MODE:'];
const NONE_VALUES = new Set(['', 'none', 'n/a', 'na', '-', 'null', 'nobody', 'no one', 'general']);

function stripDecor(s: string): string {
  return s.replace(/^[\s*_`"“”'‘’]+|[\s*_`"“”'‘’]+$/g, '').trim();
}

/** Could this incomplete line still turn into a header key or separator? */
function couldBecomeHeader(line: string): boolean {
  const core = line.replace(/^[\s#>*_`]+/, '').toUpperCase();
  if (!core) return true;
  if (/^[-*_—]+$/.test(core)) return true; // separator in progress
  return HEADER_PREFIXES.some((p) => p.startsWith(core) || core.startsWith(p.slice(0, -1)));
}

function parseReplyingTo(raw: string): ParsedCard['replyingTo'] {
  const value = raw.trim();
  if (NONE_VALUES.has(stripDecor(value).toLowerCase())) return undefined;
  let speaker = value;
  let quote = '';
  const pipe = value.indexOf('|');
  if (pipe >= 0) {
    speaker = value.slice(0, pipe);
    quote = value.slice(pipe + 1);
  } else {
    const m = value.match(/^(.*?)\s*[:–—-]\s*["“'‘](.*)$/);
    if (m) {
      speaker = m[1];
      quote = m[2];
    }
  }
  speaker = stripDecor(speaker);
  quote = stripDecor(quote);
  if (!speaker && !quote) return undefined;
  return { speaker: speaker || 'Someone', quote };
}

function parseGrounding(raw: string): Grounding {
  const v = stripDecor(raw).toLowerCase();
  if (v.includes('unverified')) return 'unverified';
  if (v.includes('docs') || v.includes('search') || v.includes('verified')) return 'docs';
  if (v.includes('memory')) return 'memory';
  if (v.includes('general')) return 'general';
  return 'unknown';
}

function parseMode(raw: string): CardMode | undefined {
  const v = stripDecor(raw).toLowerCase().replace(/[\s-]+/g, '_');
  if (v.includes('ask') || v.includes('clarif')) return 'ask_first';
  if (v.includes('defer') || v.includes('park')) return 'defer';
  if (v.includes('verified')) return 'verified_answer';
  if (v.includes('answer')) return 'answer';
  return undefined;
}

function parseCardType(raw: string): CardType | undefined {
  const v = stripDecor(raw).toLowerCase().replace(/[\s-]+/g, '_');
  if (v.includes('value') || v.includes('pitch') || v.includes('shine') || v.includes('lightbulb')) return 'value_pitch';
  if (v.includes('drift') || v.includes('scope') || v.includes('goal')) return 'decision_drift';
  if (v.includes('risk') || v.includes('arch')) return 'architecture_risk';
  if (v.includes('question') || v === 'direct') return 'direct_question';
  return undefined;
}

/** Strip complete or in-progress [[SIDEKICK_SOURCES: ...]] and [[SIDEKICK_META: ...]] trailers from streamed text. */
function extractTrailers(src: string): { body: string; sources?: string[]; meta?: CardStreamMeta } {
  let body = src;
  let sources: string[] | undefined;
  let meta: CardStreamMeta | undefined;

  const metaIdx = body.lastIndexOf(META_TRAILER_PREFIX);
  if (metaIdx >= 0) {
    const rest = body.slice(metaIdx + META_TRAILER_PREFIX.length);
    const end = rest.indexOf(']]');
    const inner = (end >= 0 ? rest.slice(0, end) : rest).trim();
    const after = end >= 0 ? rest.slice(end + 2) : '';
    body = `${body.slice(0, metaIdx)}${after}`.replace(/\s+$/, '');
    const parsedMeta: CardStreamMeta = {};
    for (const part of inner.split(/\s+/)) {
      const [k, v] = part.split('=');
      const n = Number(v);
      if (!Number.isFinite(n)) continue;
      if (k === 'ttft' && n >= 0) parsedMeta.ttftMs = Math.round(n);
      if (k === 'cached' && n > 0) parsedMeta.cachedTokens = Math.round(n);
      if (k === 'in' && n > 0) parsedMeta.inputTokens = Math.round(n);
      if (k === 'out' && n > 0) parsedMeta.outputTokens = Math.round(n);
      if (k === 'brainMs' && n >= 0) parsedMeta.retrievalMs = Math.round(n * 100) / 100;
      if (k === 'search') parsedMeta.searchAttached = n === 1;
      if (k === 'searchUsed') parsedMeta.searchUsed = n === 1;
    }
    if (
      parsedMeta.ttftMs !== undefined ||
      parsedMeta.cachedTokens !== undefined ||
      parsedMeta.inputTokens !== undefined ||
      parsedMeta.outputTokens !== undefined ||
      parsedMeta.retrievalMs !== undefined ||
      parsedMeta.searchAttached !== undefined ||
      parsedMeta.searchUsed !== undefined
    ) {
      meta = parsedMeta;
    }
  }

  const srcIdx = body.lastIndexOf(SOURCES_TRAILER_PREFIX);
  if (srcIdx >= 0) {
    const rest = body.slice(srcIdx + SOURCES_TRAILER_PREFIX.length);
    const end = rest.indexOf(']]');
    const inner = (end >= 0 ? rest.slice(0, end) : rest).trim();
    const after = end >= 0 ? rest.slice(end + 2) : '';
    body = `${body.slice(0, srcIdx)}${after}`.replace(/\s+$/, '');
    const list = inner
      .split('||')
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 6);
    if (list.length) sources = list;
  }

  // Hide any partial trailer prefix at the tail while streaming (e.g. "\n[[SIDEK").
  const bracket = body.lastIndexOf('[[');
  if (bracket >= 0) {
    const tail = body.slice(bracket);
    if (SOURCES_TRAILER_PREFIX.startsWith(tail) || META_TRAILER_PREFIX.startsWith(tail)) {
      body = body.slice(0, bracket).replace(/\s+$/, '');
    }
  }
  return { body, sources, meta };
}

function firstSentenceGist(script: string): string | undefined {
  const plain = script.replace(/[*_`#>]/g, '').trim();
  if (!plain) return undefined;
  const first = splitSentences(plain)[0] ?? plain;
  return truncateWords(first.replace(/[.!?…]+$/, ''), GIST_MAX_WORDS);
}

export function parseCard(text: string, opts: { final?: boolean } = {}): ParsedCard {
  const final = Boolean(opts.final);
  const { body: withoutTrailer, sources, meta } = extractTrailers(text);
  // Drop a wrapping code fence some models add.
  let src = withoutTrailer.replace(/^\s*```[a-z]*\s*\n/i, '');
  if (final) src = src.replace(/\n```\s*$/, '');

  const result: ParsedCard = {
    grounding: 'unknown',
    ...(sources ? { sources } : {}),
    ...(meta ? { meta } : {}),
    script: '',
    headerDone: false,
    protocol: false,
  };
  if (!src.trim()) {
    result.headerDone = final;
    return result;
  }

  const lines = src.split(/\r?\n/);
  const endsWithNewline = /\n$/.test(src);
  const firstIdx = lines.findIndex((l) => l.trim() !== '');
  const firstLine = lines[firstIdx];
  const firstLineComplete = firstIdx < lines.length - 1 || endsWithNewline;

  if (!HEADER_LINE.test(firstLine)) {
    if (!final && !firstLineComplete && couldBecomeHeader(firstLine)) return result; // "GI", "**GRO"
    // No protocol: everything is script.
    result.headerDone = true;
    result.script = sanitizeSpokenText(final ? src.trim() : src.replace(/^\s+/, ''));
    if (final) result.gist = firstSentenceGist(result.script);
    return result;
  }

  result.protocol = true;
  for (let i = firstIdx; i < lines.length; i++) {
    const line = lines[i];
    const isLastLine = i === lines.length - 1;
    const complete = !isLastLine || endsWithNewline || final;

    if (SEPARATOR.test(line) && (complete || /^\s*-{3,}\s*$/.test(line))) {
      result.headerDone = true;
      result.script = lines.slice(i + 1).join('\n');
      break;
    }
    const m = line.match(HEADER_LINE);
    if (m) {
      const key = m[1].toUpperCase().replace(/[\s-]/g, '_');
      const value = m[2].replace(/[*_`]+$/, '').trim();
      if (key === 'TYPE' || key === 'CARD_TYPE') result.cardType = parseCardType(value);
      else if (key === 'GIST') result.gist = sanitizeSpokenText(stripDecor(value)) || undefined;
      else if (key === 'REPLYING_TO') result.replyingTo = parseReplyingTo(value);
      else if (key === 'MODE') result.mode = parseMode(value);
      else result.grounding = parseGrounding(value);
      continue;
    }
    if (!line.trim()) continue;
    if (!complete && couldBecomeHeader(line)) break; // wait for more tokens
    // Model skipped the separator: the script starts here.
    result.headerDone = true;
    result.script = lines.slice(i).join('\n');
    break;
  }

  result.script = sanitizeSpokenText(final ? result.script.trim() : result.script.replace(/^\s+/, ''));
  if (final) {
    result.headerDone = true;
    if (!result.gist) result.gist = firstSentenceGist(result.script);
  }
  if (result.gist) result.gist = truncateWords(sanitizeSpokenText(result.gist), GIST_MAX_WORDS + 4);
  return result;
}
