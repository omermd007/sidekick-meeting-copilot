// Meeting minutes: transcript + ledger + briefing → Markdown minutes with a
// METADATA_TITLE line (parsed into the download filename).
// TODO(security): authenticate + rate-limit before any non-localhost use.
import type { NextRequest } from 'next/server';
import { notesSystemPrompt, notesUserPrompt, PROMPT_CAPS } from '@/lib/prompts';
import { GEMINI_MODEL, geminiClient, mapGeminiError } from '@/lib/gemini';
import { HttpError, handleRouteError, jsonOk, readJsonBody } from '@/lib/http';
import { identityFromBody, str, tail } from '@/lib/validate';

export const dynamic = 'force-dynamic';

function parseTitle(responseText: string): { notes: string; title: string } {
  let notes = responseText;
  let title = 'Meeting_Minutes';
  const titleMatch = responseText.match(/^METADATA_TITLE:\s*([^\n\r]+)/im);
  if (titleMatch) {
    title = titleMatch[1].trim().replace(/[^a-zA-Z0-9_\- ]/g, '').replace(/\s+/g, '_');
    notes = responseText.replace(/^METADATA_TITLE:\s*[^\n\r]+\n*/im, '').trim();
  } else {
    // Fallback: extract the first # Heading if available
    const headingMatch = responseText.match(/^#\s+([^\n\r]+)/m);
    if (headingMatch) {
      title = headingMatch[1].trim().replace(/[^a-zA-Z0-9_\- ]/g, '').replace(/\s+/g, '_');
    }
  }
  return { notes, title: title || 'Meeting_Minutes' };
}

export async function POST(req: NextRequest) {
  try {
    const body = await readJsonBody(req, 3_000_000);
    const transcript = tail(body.transcript, 1_500_000);
    const identity = identityFromBody(body);
    if (!transcript.trim()) throw new HttpError(400, 'No transcript to summarize yet.');

    let text = '';
    try {
      const response = await geminiClient().models.generateContent({
        model: GEMINI_MODEL,
        contents: notesUserPrompt({
          transcript,
          projectGoal: str(body.projectGoal, PROMPT_CAPS.goal),
          projectMemory: str(body.projectMemory, PROMPT_CAPS.memory),
          briefing: str(body.briefing, PROMPT_CAPS.briefing),
          ledger: str(body.ledger, 8_000),
          scratchpadNotes: str(body.scratchpadNotes, 40_000),
          spelling: str(body.spelling, 4_000),
          identity,
        }),
        config: {
          systemInstruction: notesSystemPrompt(identity),
          temperature: 0.2, // Lower temperature for more analytical/factual notes
          // 2.5-series thinking shares the output budget: 8192 total with a bounded thinking slice.
          maxOutputTokens: 8192,
          thinkingConfig: { thinkingBudget: 2048 },
        },
      });
      text = response.text ?? '';
    } catch (err) {
      throw mapGeminiError('notes', err);
    }
    if (!text.trim()) throw new HttpError(502, 'Gemini returned empty minutes. Try again.');

    return jsonOk(parseTitle(text));
  } catch (err) {
    return handleRouteError('notes', err);
  }
}
