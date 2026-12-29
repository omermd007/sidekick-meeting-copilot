// Meetings Hub API: list today's queued meeting briefs & completed meetings,
// upsert a meeting brief (POST kind='brief' or default, e.g. from the "Add meeting" dialog),
// or archive a completed meeting (POST kind='completed').
// TODO(security): authenticate + rate-limit before any non-localhost use.
import type { NextRequest } from 'next/server';
import { getLocalBrainStatus } from '@/lib/brain/manifest';
import { localDayKey } from '@/lib/dayKey';
import { HttpError, handleRouteError, jsonOk, readJsonBody } from '@/lib/http';
import {
  getDataDir,
  listCompletedMeetings,
  listUpcomingMeetings,
  saveCompletedMeeting,
  upsertMeetingBrief,
} from '@/lib/meetingsStore';

export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    const upcoming = listUpcomingMeetings();
    const completed = listCompletedMeetings();
    return jsonOk({
      dayKey: localDayKey(),
      dataDir: getDataDir(),
      upcoming,
      completed,
      brainStatus: getLocalBrainStatus(),
    });
  } catch (err) {
    return handleRouteError('meetings:get', err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const body = await readJsonBody(req, 3_000_000);
    if (body.kind === 'completed') {
      const saved = saveCompletedMeeting(body);
      return jsonOk({ kind: 'completed', meeting: saved });
    }
    const brief = upsertMeetingBrief(body);
    return jsonOk({ kind: 'brief', meeting: brief });
  } catch (err) {
    if (err instanceof Error && !(err instanceof HttpError)) {
      return handleRouteError('meetings:post', new HttpError(400, err.message));
    }
    return handleRouteError('meetings:post', err);
  }
}
