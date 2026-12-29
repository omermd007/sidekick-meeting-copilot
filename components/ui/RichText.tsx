'use client';
// Renders lib/richText's tree as React elements (model text never touches innerHTML).
import { Fragment, memo } from 'react';
import type { RichInline } from '../../lib/richText';
import { parseRich } from '../../lib/richText';

function Inlines({ parts }: { parts: RichInline[] }) {
  return (
    <>
      {parts.map((p, i) => {
        if (p.t === 'strong') return <strong key={i}>{p.v}</strong>;
        if (p.t === 'em') return <em key={i}>{p.v}</em>;
        if (p.t === 'code')
          return (
            <code key={i} className="rounded bg-surface-2 px-1 py-0.5 text-[0.88em]">
              {p.v}
            </code>
          );
        return <Fragment key={i}>{p.v}</Fragment>;
      })}
    </>
  );
}

interface RichTextProps {
  text: string;
  className?: string;
  /** Blinking caret after the last paragraph while streaming. */
  caret?: boolean;
}

export const RichText = memo(function RichText({ text, className = '', caret = false }: RichTextProps) {
  const blocks = parseRich(text);
  return (
    <div className={`rich space-y-[0.6em] ${className}`}>
      {blocks.map((b, i) => {
        const caretHere = caret && i === blocks.length - 1;
        if (b.t === 'p') {
          return (
            <p key={i} className={caretHere ? 'caret' : undefined}>
              {b.lines.map((line, j) => (
                <Fragment key={j}>
                  {j > 0 && <br />}
                  <Inlines parts={line} />
                </Fragment>
              ))}
            </p>
          );
        }
        if (b.t === 'h') {
          return (
            <p key={i} className="font-semibold">
              <Inlines parts={b.inl} />
            </p>
          );
        }
        if (b.t === 'hr') {
          return <hr key={i} className="my-2 border-line" />;
        }
        const items = b.items.map((item, j) => (
          <li key={j} className={caretHere && j === b.items.length - 1 ? 'caret' : undefined}>
            <Inlines parts={item} />
          </li>
        ));
        return b.t === 'ul' ? (
          <ul key={i} className="list-disc space-y-1 pl-5 marker:text-muted">
            {items}
          </ul>
        ) : (
          <ol key={i} className="list-decimal space-y-1 pl-5 marker:text-muted">
            {items}
          </ol>
        );
      })}
      {caret && blocks.length === 0 && <span className="caret" />}
    </div>
  );
});
