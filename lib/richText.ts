// Markdown-lite for model text (card scripts, chat answers): paragraphs, bullet and
// numbered lists, headings, **bold**, *italic* and `code`. It produces a tree that
// React renders as elements, so model output never reaches innerHTML.
// Streaming-safe: an unterminated ** is closed for display instead of flashing "**".

export type RichInline = { t: 'text' | 'strong' | 'em' | 'code'; v: string };

export type RichBlock =
  | { t: 'p'; lines: RichInline[][] }
  | { t: 'h'; inl: RichInline[] }
  | { t: 'hr' }
  | { t: 'ul' | 'ol'; items: RichInline[][] };

const INLINE = /\*\*([^*]+?)\*\*|(?<![\w*])\*([^*\s](?:[^*]*?[^*\s])?)\*(?![\w*])|`([^`]+)`/g;
const HEADING = /^\s*#{1,6}\s+(.*)$/;
const HR = /^\s*[-*_]{3,}\s*$/;
const BULLET = /^\s*[-*•]\s+(.*)$/;
const NUMBERED = /^\s*\d{1,3}[.)]\s+(.*)$/;

export function parseInline(text: string): RichInline[] {
  let src = text;
  const markers = src.match(/\*\*/g)?.length ?? 0;
  if (markers % 2 === 1) src = src.endsWith('**') ? src.slice(0, -2) : `${src}**`;
  const out: RichInline[] = [];
  let last = 0;
  for (const m of src.matchAll(INLINE)) {
    const at = m.index ?? 0;
    if (at > last) out.push({ t: 'text', v: src.slice(last, at) });
    if (m[1] !== undefined) out.push({ t: 'strong', v: m[1] });
    else if (m[2] !== undefined) out.push({ t: 'em', v: m[2] });
    else out.push({ t: 'code', v: m[3] });
    last = at + m[0].length;
  }
  if (last < src.length) out.push({ t: 'text', v: src.slice(last) });
  return out;
}

function listKind(line: string): 'ul' | 'ol' | null {
  if (BULLET.test(line)) return 'ul';
  if (NUMBERED.test(line)) return 'ol';
  return null;
}

function listText(line: string): string {
  return (line.match(BULLET) ?? line.match(NUMBERED))?.[1]?.trim() ?? line.trim();
}

export function parseRich(text: string): RichBlock[] {
  const blocks: RichBlock[] = [];
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }
    const kind = listKind(line);
    if (kind) {
      const items: RichInline[][] = [];
      while (i < lines.length && listKind(lines[i]) === kind) {
        items.push(parseInline(listText(lines[i])));
        i++;
      }
      blocks.push({ t: kind, items });
      continue;
    }
    const heading = line.match(HEADING);
    if (heading) {
      blocks.push({ t: 'h', inl: parseInline(heading[1].trim()) });
      i++;
      continue;
    }
    if (HR.test(line)) {
      blocks.push({ t: 'hr' });
      i++;
      continue;
    }
    const para: RichInline[][] = [];
    while (i < lines.length && lines[i].trim() && !listKind(lines[i]) && !HEADING.test(lines[i]) && !HR.test(lines[i])) {
      para.push(parseInline(lines[i].trim()));
      i++;
    }
    blocks.push({ t: 'p', lines: para });
  }
  return blocks;
}

/** Plain text for the clipboard: markers removed, structure kept. */
export function toPlainText(text: string): string {
  return text
    .replace(/\*\*([^*]+?)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
