import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { getDayTimeZone, localDayKey } from '../lib/dayKey.ts';
import {
  deleteCompletedMeeting,
  deleteMeetingBrief,
  ensureDataDirs,
  listCompletedMeetings,
  listUpcomingMeetings,
  normalizeMeetingBrief,
  parseMarkdownBrief,
  purgeStaleMeetings,
  safeChildPath,
  sanitizeMeetingId,
  sanitizeMeetingUrl,
  saveCompletedMeeting,
  upsertMeetingBrief,
} from '../lib/meetingsStore.ts';

// Fixture timestamps below are written for America/New_York day boundaries.
process.env.SIDEKICK_TZ = 'America/New_York';

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sidekick-test-'));
}

describe('meetingsStore (local today-only queue + archive + security)', () => {
  it('writes briefs to bridge/inbox/YYYY-MM-DD/<eventId>.json and merges later focus updates onto scheduled placeholders', () => {
    const dir = tmpDir();
    try {
      const now = Date.parse('2026-11-18T18:45:00Z'); // 1:45 PM ET on 2026-11-18
      const first = upsertMeetingBrief(
        {
          id: 'gcal_evt_123',
          iCalUID: 'uid-123@example.com',
          title: 'Acme Agentic AI Sync',
          startTime: '2026-11-18T14:00:00-05:00',
          endTime: '2026-11-18T14:45:00-05:00',
          projectName: 'acme-ai',
          meetingUrl: 'https://teams.microsoft.com/l/meetup-join/example',
          attendees: [{ name: 'Priya Sharma', email: 'priya@acme.com', responseStatus: 'accepted', organizer: false, isGoogle: false }],
        },
        dir,
        now,
      );
      assert.equal(first.schemaVersion, 1);
      assert.equal(first.status, 'scheduled');
      assert.equal(first.date, '2026-11-18');
      assert.equal(first.meetingFocus, '');
      assert.ok(fs.existsSync(path.join(dir, 'bridge', 'inbox', '2026-11-18', 'gcal_evt_123.json')));

      // Focus added later
      const updated = upsertMeetingBrief(
        {
          id: 'gcal_evt_123',
          meetingFocus: 'Walk through Northstar routing and [INTERNAL] renewal timing.',
          keyterms: ['Northstar', 'GETS', 'WFN'],
        },
        dir,
        now + 60_000,
      );
      assert.equal(updated.status, 'ready');
      assert.equal(updated.title, 'Acme Agentic AI Sync');
      assert.equal(updated.iCalUID, 'uid-123@example.com');
      assert.equal(updated.projectName, 'acme-ai');
      assert.ok(updated.keyterms?.includes('Priya Sharma'));
      assert.ok(updated.keyterms?.includes('Northstar'));

      const list = listUpcomingMeetings(dir, now + 60_000);
      assert.equal(list.length, 1);
      assert.equal(list[0]!.id, 'gcal_evt_123');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('partitions by the requested timezone even after midnight UTC', () => {
    // 2026-11-19T02:30:00Z is still 2026-11-18 9:30 PM ET!
    assert.equal(localDayKey('2026-11-19T02:30:00Z', 'America/New_York'), '2026-11-18');
    // 2026-11-19T05:30:00Z is 2026-11-19 12:30 AM ET!
    assert.equal(localDayKey('2026-11-19T05:30:00Z', 'America/New_York'), '2026-11-19');
  });

  it('defaults the day timezone to the system timezone unless SIDEKICK_TZ is set', () => {
    const prev = process.env.SIDEKICK_TZ;
    try {
      delete process.env.SIDEKICK_TZ;
      assert.equal(getDayTimeZone(), Intl.DateTimeFormat().resolvedOptions().timeZone);
      process.env.SIDEKICK_TZ = 'Asia/Tokyo';
      assert.equal(getDayTimeZone(), 'Asia/Tokyo');
    } finally {
      if (prev === undefined) delete process.env.SIDEKICK_TZ;
      else process.env.SIDEKICK_TZ = prev;
    }
  });

  it('saves a manual "Add meeting" brief (title, optional time, focus, notes) to today\'s queue', () => {
    const dir = tmpDir();
    try {
      const now = Date.parse('2026-11-18T15:00:00Z'); // 10:00 AM ET
      const noFocus = upsertMeetingBrief({ kind: 'brief', source: 'manual', title: 'Quick chat', meetingFocus: '' }, dir, now);
      assert.match(noFocus.id, /^mtg-/);
      assert.equal(noFocus.status, 'scheduled');
      assert.equal(noFocus.source, 'manual');
      assert.equal(noFocus.startTime, undefined);

      const full = upsertMeetingBrief(
        {
          kind: 'brief',
          source: 'manual',
          title: 'Vendor review',
          startTime: '2026-11-18T16:30:00Z',
          meetingFocus: 'Decide on vendor shortlist.',
          projectMemory: 'Budget capped at 50k.',
        },
        dir,
        now + 1,
      );
      assert.equal(full.status, 'ready');
      assert.equal(full.projectMemory, 'Budget capped at 50k.');
      const list = listUpcomingMeetings(dir, now + 2);
      assert.deepEqual(list.map((m) => m.title), ['Vendor review', 'Quick chat']);

      // Legacy source values on disk are normalized to 'manual'.
      assert.equal(normalizeMeetingBrief({ id: 'old', title: 'Old', source: 'legacy-sync' }, undefined, now)?.source, 'manual');
      // Briefs for another day are rejected.
      assert.throws(() => upsertMeetingBrief({ title: 'Tomorrow', startTime: '2026-11-19T16:00:00Z' }, dir, now));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces "new day, fresh tab" by purging prior-day briefs and completed bundles', () => {
    const dir = tmpDir();
    try {
      const day1 = Date.parse('2026-11-18T21:00:00Z'); // 4:00 PM ET Nov 18
      const day2 = Date.parse('2026-11-19T13:30:00Z'); // 8:30 AM ET Nov 19

      upsertMeetingBrief({ id: 'yesterday-call', title: 'Yesterday Call', meetingFocus: 'Old focus' }, dir, day1);
      saveCompletedMeeting(
        {
          id: 'yesterday-done',
          title: 'Yesterday Done',
          projectName: 'globex-data',
          minutes: '# Summary',
          transcript: '[00:01] You: Hello',
          startedAt: day1,
          endedAt: day1 + 600_000,
        },
        dir,
        day1,
      );

      assert.ok(fs.existsSync(path.join(dir, 'bridge', 'completed', '2026-11-18_yesterday-done')));
      assert.equal(listCompletedMeetings(dir, day1).length, 1);

      // Next morning: purge removes yesterday's inbox folder and completed bundle right away.
      assert.ok(purgeStaleMeetings(dir, day2) >= 2);
      assert.equal(fs.existsSync(path.join(dir, 'bridge', 'inbox', '2026-11-18')), false);
      assert.equal(fs.existsSync(path.join(dir, 'bridge', 'completed', '2026-11-18_yesterday-done')), false);

      // UI is a fresh tab (0 upcoming, 0 completed shown)
      assert.equal(listUpcomingMeetings(dir, day2).length, 0);
      assert.equal(listCompletedMeetings(dir, day2).length, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('writes the locked 4-file completed/YYYY-MM-DD_<eventId>/ bundle without mutating inbox/', () => {
    const dir = tmpDir();
    try {
      const now = Date.parse('2026-11-18T20:00:00Z'); // 3:00 PM ET
      upsertMeetingBrief({ id: 'sync-1', title: 'Daily Sync', meetingFocus: 'Cover rollout' }, dir, now);
      const inboxFile = path.join(dir, 'bridge', 'inbox', '2026-11-18', 'sync-1.json');
      const inboxBefore = fs.readFileSync(inboxFile, 'utf8');

      const saved = saveCompletedMeeting(
        {
          id: 'sync-1',
          title: 'Daily Sync',
          projectName: 'acme-ai',
          minutes: '# Daily Sync\n- Decided on Phase 1.',
          transcript: '[00:05] You: Let us ship Phase 1.',
          segments: [{ id: 's1', speaker: 'You', channel: 'you', text: 'Let us ship Phase 1.', startMs: 5000, endMs: 7000 }],
          ledger: {
            summary: 'Agreed on Phase 1.',
            currentTopic: 'Rollout',
            closedTopics: [],
            decisions: [{ text: 'Ship Phase 1', by: 'Priya' }],
            actionItems: [{ owner: 'Omer', task: 'Share TDD', due: 'Friday' }],
            openQuestions: [],
          },
          scratchpadNotes: '- Confirm SLA with Priya',
          startedAt: now - 900_000,
          endedAt: now,
        },
        dir,
        now,
      );
      assert.equal(saved.dayKey, '2026-11-18');
      // Inbox file untouched on disk, while listUpcomingMeetings reflects completed status dynamically.
      assert.equal(fs.readFileSync(inboxFile, 'utf8'), inboxBefore);
      assert.equal(listUpcomingMeetings(dir, now)[0]!.status, 'completed');

      const bundleDir = path.join(dir, 'bridge', 'completed', '2026-11-18_sync-1');
      assert.ok(fs.existsSync(path.join(bundleDir, 'notes.md')));
      assert.ok(fs.existsSync(path.join(bundleDir, 'ledger.json')));
      assert.ok(fs.existsSync(path.join(bundleDir, 'transcript.txt')));
      assert.ok(fs.existsSync(path.join(bundleDir, 'transcript.json')));

      const notesMd = fs.readFileSync(path.join(bundleDir, 'notes.md'), 'utf8');
      assert.ok(notesMd.includes('eventId: "sync-1"'));
      assert.ok(notesMd.includes('Confirm SLA with Priya'));

      const ledgerJson = JSON.parse(fs.readFileSync(path.join(bundleDir, 'ledger.json'), 'utf8')) as {
        decisions: unknown[];
        nextSteps: string[];
        myNotes: string;
      };
      assert.equal(ledgerJson.decisions.length, 1);
      assert.equal(ledgerJson.nextSteps.length, 1);
      assert.equal(ledgerJson.myNotes, '- Confirm SLA with Priya');

      const txJson = JSON.parse(fs.readFileSync(path.join(bundleDir, 'transcript.json'), 'utf8')) as { segments: unknown[] };
      assert.equal(txJson.segments.length, 1);

      assert.ok(deleteCompletedMeeting('sync-1', dir, now));
      assert.equal(listCompletedMeetings(dir, now).length, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('parses Markdown briefs with YAML frontmatter and rejects traversal/unsafe URLs', () => {
    const dir = tmpDir();
    try {
      const now = Date.parse('2026-11-18T15:00:00Z');
      const { inboxToday } = ensureDataDirs(dir, now);
      const md = `---
title: Vertex AI Security Review
startTime: 2026-11-18T11:00:00-05:00
projectName: globex-data
attendees: Priya Sharma <priya@contoso.example.com>, Marcus Chen
keyterms: CMEK, VPC-SC
meetingUrl: https://meet.google.com/xyz-uvwx-yz
---
Focus on CMEK key rotation.

## Project Memory
Zero public IPs.`;
      fs.writeFileSync(path.join(inboxToday, 'vertex-sec.md'), md, 'utf8');
      const parsed = parseMarkdownBrief(md, 'vertex-sec', now);
      assert.equal(parsed?.title, 'Vertex AI Security Review');
      assert.equal(parsed?.projectMemory, 'Zero public IPs.');
      assert.equal(listUpcomingMeetings(dir, now).length, 1);
      assert.ok(deleteMeetingBrief('vertex-sec', dir, now));

      assert.equal(sanitizeMeetingId('../../../etc/passwd'), 'etc-passwd');
      assert.throws(() => safeChildPath(dir, '../evil'));
      assert.equal(sanitizeMeetingUrl('javascript:alert(1)'), undefined);
      assert.equal(sanitizeMeetingUrl('https://meet.google.com/abc-defg-hij'), 'https://meet.google.com/abc-defg-hij');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
