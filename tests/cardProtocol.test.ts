import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCard } from '../lib/cardProtocol.ts';

const FULL = `GIST: Tokenize PII at ingestion with Sensitive Data Protection
REPLYING_TO: Speaker 2 | "how do we keep PII out of the analytics layer?"
GROUNDING: memory
---
That's the right place to draw the line. I'd tokenize at ingestion with **Sensitive Data Protection** inside the Dataflow pipeline, so raw identifiers never land in **BigQuery**.
How are you classifying PII today, at the source or after it lands?`;

test('complete protocol card', () => {
  const c = parseCard(FULL, { final: true });
  assert.equal(c.protocol, true);
  assert.equal(c.headerDone, true);
  assert.equal(c.gist, 'Tokenize PII at ingestion with Sensitive Data Protection');
  assert.deepEqual(c.replyingTo, { speaker: 'Speaker 2', quote: 'how do we keep PII out of the analytics layer?' });
  assert.equal(c.grounding, 'memory');
  assert.ok(c.script.startsWith("That's the right place"));
  assert.ok(c.script.endsWith('after it lands?'));
});

test('streaming prefixes: header held back, gist renders progressively, script never regresses', () => {
  const final = parseCard(FULL, { final: true });
  assert.equal(parseCard('').headerDone, false);
  const gi = parseCard('GI');
  assert.equal(gi.headerDone, false);
  assert.equal(gi.script, '');

  const partialGist = parseCard('GIST: Tokenize PII at');
  assert.equal(partialGist.gist, 'Tokenize PII at');
  assert.equal(partialGist.headerDone, false);
  assert.equal(partialGist.script, '');

  for (let i = 1; i <= FULL.length; i++) {
    const p = parseCard(FULL.slice(0, i));
    if (p.gist) assert.ok(!/REPLYING|GROUNDING/.test(p.gist), `gist leaked header at ${i}`);
    if (p.headerDone && p.script.trim()) {
      assert.ok(final.script.startsWith(p.script.trim()), `script diverged at ${i}: ${JSON.stringify(p.script)}`);
    }
  }
});

test('markdown-decorated headers', () => {
  const c = parseCard(
    '**GIST:** Cap slot spend with editions\n**REPLYING TO:** **Priya** | “can we cap spend?”\n**GROUNDING:** general\n---\nI would set a **max slots** cap.',
    { final: true },
  );
  assert.equal(c.gist, 'Cap slot spend with editions');
  assert.deepEqual(c.replyingTo, { speaker: 'Priya', quote: 'can we cap spend?' });
  assert.equal(c.grounding, 'general');
  assert.equal(c.script, 'I would set a **max slots** cap.');
});

test('missing separator: first non-header line starts the script', () => {
  const c = parseCard('GIST: Move on to cutover\nGROUNDING: memory\nThat covers ingestion, so let us talk cutover.', {
    final: true,
  });
  assert.equal(c.headerDone, true);
  assert.equal(c.script, 'That covers ingestion, so let us talk cutover.');
  assert.equal(c.replyingTo, undefined);
});

test('no protocol: whole text is the script, gist is the first sentence', () => {
  const text = 'That makes total sense. I would suggest we look at **Dataplex** for lineage.';
  const streaming = parseCard(text);
  assert.equal(streaming.protocol, false);
  assert.equal(streaming.headerDone, true);
  assert.equal(streaming.script, text);
  const c = parseCard(text, { final: true });
  assert.equal(c.gist, 'That makes total sense');
});

test('REPLYING_TO none and unknown grounding', () => {
  const c = parseCard('GIST: Opening line\nREPLYING_TO: none\nGROUNDING: vibes\n---\nHi all.', { final: true });
  assert.equal(c.replyingTo, undefined);
  assert.equal(c.grounding, 'unknown');
});

test('long gist is capped', () => {
  const c = parseCard(`GIST: ${'word '.repeat(30)}\n---\nScript.`, { final: true });
  assert.ok((c.gist ?? '').split(/\s+/).length <= 17);
});

test('code fence wrapper is ignored', () => {
  const c = parseCard('```text\nGIST: Fenced\n---\nBody here.\n```', { final: true });
  assert.equal(c.gist, 'Fenced');
  assert.equal(c.script, 'Body here.');
});
