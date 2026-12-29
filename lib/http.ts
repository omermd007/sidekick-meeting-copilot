// Route-handler helpers (server only).
import { NextResponse } from 'next/server';
import { UpstreamError } from './openrouter.ts';
import { safeErrorSummary } from './safeError.ts';

const NO_STORE = { 'Cache-Control': 'no-store' };

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function jsonOk(data: unknown): NextResponse {
  return NextResponse.json(data, { headers: NO_STORE });
}

export function jsonError(status: number, message: string): NextResponse {
  return NextResponse.json({ error: message }, { status, headers: NO_STORE });
}

/** Parse a JSON object body with a size cap; throws HttpError(400/413). */
export async function readJsonBody(req: Request, maxBytes: number): Promise<Record<string, unknown>> {
  const declared = Number(req.headers.get('content-length') ?? 0);
  if (declared > maxBytes) throw new HttpError(413, 'Request is too large.');
  const text = await req.text();
  if (text.length > maxBytes) throw new HttpError(413, 'Request is too large.');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HttpError(400, 'Request body must be JSON.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'Request body must be a JSON object.');
  }
  return parsed as Record<string, unknown>;
}

export { safeErrorSummary };

/** Map any thrown error to a generic JSON response; details stay in the server log. */
export function handleRouteError(route: string, err: unknown): NextResponse {
  if (err instanceof HttpError || err instanceof UpstreamError) return jsonError(err.status, err.message);
  if (err instanceof Error && err.name === 'AbortError') return jsonError(499, 'Request cancelled.');
  console.error(`[${route}] unexpected error: ${safeErrorSummary(err)}`);
  return jsonError(500, 'Something went wrong on the server. Try again.');
}
