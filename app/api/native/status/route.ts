// Check macOS native helper availability & Microphone / System Audio / Accessibility permissions.
// TODO(security): authenticate + rate-limit before any non-localhost use.
import { handleRouteError, jsonOk } from '@/lib/http';
import { getNativePermissions } from '@/lib/native/runner';

export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    const permissions = await getNativePermissions();
    return jsonOk(permissions);
  } catch (err) {
    return handleRouteError('native:status', err);
  }
}
