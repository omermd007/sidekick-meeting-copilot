// Trigger macOS permission prompts for Microphone, System Audio Recording, or Accessibility.
// TODO(security): authenticate + rate-limit before any non-localhost use.
import type { NextRequest } from 'next/server';
import { HttpError, handleRouteError, jsonOk, readJsonBody } from '@/lib/http';
import { requestNativePermission } from '@/lib/native/runner';

export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  try {
    const body = await readJsonBody(req, 4096);
    const kind = body.kind;
    if (kind !== 'mic' && kind !== 'systemAudio' && kind !== 'accessibility') {
      throw new HttpError(400, 'kind must be "mic", "systemAudio", or "accessibility".');
    }
    const permissions = await requestNativePermission(kind);
    return jsonOk(permissions);
  } catch (err) {
    return handleRouteError('native:auth', err);
  }
}
