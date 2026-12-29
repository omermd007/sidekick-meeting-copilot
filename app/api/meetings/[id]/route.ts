// Single meeting endpoint: GET a brief/completed meeting by id, or DELETE it.
// TODO(security): authenticate + rate-limit before any non-localhost use.
import type { NextRequest } from 'next/server';
import { HttpError, handleRouteError, jsonOk } from '@/lib/http';
import {
  deleteCompletedMeeting,
  deleteMeetingBrief,
  getCompletedMeeting,
  getMeetingBrief,
  sanitizeMeetingId,
} from '@/lib/meetingsStore';

export const dynamic = 'force-dynamic';

export async function GET(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  try {
    const { id: rawId } = await ctx.params;
    const id = sanitizeMeetingId(rawId);
    if (!id) throw new HttpError(400, 'Invalid meeting id.');
    const completed = getCompletedMeeting(id);
    if (completed) return jsonOk({ kind: 'completed', meeting: completed });
    const brief = getMeetingBrief(id);
    if (brief) return jsonOk({ kind: 'brief', meeting: brief });
    throw new HttpError(404, 'Meeting not found for today.');
  } catch (err) {
    return handleRouteError('meetings:id:get', err);
  }
}

export async function DELETE(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  try {
    const { id: rawId } = await ctx.params;
    const id = sanitizeMeetingId(rawId);
    if (!id) throw new HttpError(400, 'Invalid meeting id.');
    const scope = req.nextUrl.searchParams.get('kind');
    const deletedBrief = scope === 'completed' ? false : deleteMeetingBrief(id);
    const deletedCompleted = scope === 'brief' ? false : deleteCompletedMeeting(id);
    if (!deletedBrief && !deletedCompleted) throw new HttpError(404, 'Meeting not found.');
    return jsonOk({ deleted: true, id });
  } catch (err) {
    return handleRouteError('meetings:id:delete', err);
  }
}
