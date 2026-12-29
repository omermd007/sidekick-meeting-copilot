import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import {
  buildSafeFtsQuery,
  closeColdBrainHandles,
  extractSearchTerms,
  resolveAllowedAccounts,
  searchColdBrain,
} from '../lib/brain/coldSearch.ts';
import { loadHotPack, resolveHotPackSlug } from '../lib/brain/hotPack.ts';
import { getLocalBrainStatus, loadLocalBrainManifest } from '../lib/brain/manifest.ts';
import {
  hotContextFileToSlug,
  safeBrainChildPath,
  sanitizeBrainSlug,
  sanitizeHotContextFile,
} from '../lib/brain/paths.ts';
import { adviceSystemPrompt, adviceUserPrompt } from '../lib/prompts.ts';
import { coachSystemPrompt, coachUserPrompt } from '../lib/coachPrompt.ts';
import { listCompletedMeetings, normalizeMeetingBrief, saveCompletedMeeting } from '../lib/meetingsStore.ts';
import { buildBrainTelemetry, buildCardTelemetry } from '../lib/telemetry.ts';

function sha256(buf: Buffer | string): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function createSampleBrainDb(dbPath: string, chunks: Array<{
  chunk_id: string;
  account: string;
  tier: string;
  source_type: string;
  title: string;
  doc_path: string;
  updated_at: string;
  content: string;
}>): void {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE chunks (
      chunk_id TEXT PRIMARY KEY,
      account TEXT NOT NULL,
      tier TEXT NOT NULL,
      source_type TEXT NOT NULL,
      title TEXT NOT NULL,
      doc_path TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      content TEXT NOT NULL
    );
    CREATE INDEX idx_chunks_account ON chunks(account);
    CREATE INDEX idx_chunks_tier ON chunks(tier);
    CREATE VIRTUAL TABLE chunks_fts USING fts5(
      chunk_id UNINDEXED,
      account UNINDEXED,
      tier UNINDEXED,
      source_type UNINDEXED,
      title,
      doc_path UNINDEXED,
      updated_at UNINDEXED,
      content,
      content='chunks',
      content_rowid='rowid',
      tokenize='porter unicode61'
    );
  `);
  const insert = db.prepare(
    'INSERT INTO chunks (chunk_id, account, tier, source_type, title, doc_path, updated_at, content) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  );
  for (const c of chunks) {
    insert.run(c.chunk_id, c.account, c.tier, c.source_type, c.title, c.doc_path, c.updated_at, c.content);
  }
  db.exec("INSERT INTO chunks_fts(chunks_fts) VALUES ('rebuild');");
  db.close();
}

describe('lib/brain/paths', () => {
  it('validates slugs and accepts both bare and hot/-prefixed hotContextFile names', () => {
    assert.equal(sanitizeBrainSlug('acme-ai'), 'acme-ai');
    assert.equal(sanitizeBrainSlug('  GLOBEX-DATA '), 'globex-data');
    assert.equal(sanitizeBrainSlug('../evil'), undefined);
    assert.equal(sanitizeBrainSlug('acme/sub'), undefined);

    assert.equal(sanitizeHotContextFile('acme-ai.md'), 'acme-ai.md');
    assert.equal(sanitizeHotContextFile('hot/acme-ai.md'), 'acme-ai.md');
    assert.equal(hotContextFileToSlug('hot/globex-data.md'), 'globex-data');
    assert.equal(sanitizeHotContextFile('../secret.md'), undefined);
    assert.equal(sanitizeHotContextFile('hot/../secret.md'), undefined);
    assert.equal(sanitizeHotContextFile('/etc/passwd'), undefined);
    assert.equal(sanitizeHotContextFile('acme.txt'), undefined);
    assert.throws(() => safeBrainChildPath('/tmp/brain', '../escape'));
  });
});

describe('lib/brain/manifest (user-filled local ~/.sidekick-brain folder)', () => {
  it('reports unavailable without throwing when the folder does not exist, and reads a user-filled folder', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sidekick-brain-local-'));
    const missing = path.join(tmpRoot, 'does-not-exist');
    const brainDir = path.join(tmpRoot, 'brain');
    try {
      const empty = getLocalBrainStatus(missing);
      assert.equal(empty.available, false);
      assert.equal(empty.sqliteReady, false);
      assert.deepEqual(empty.hotPacks, []);
      assert.equal(loadLocalBrainManifest(missing), null);
      assert.equal(loadHotPack({ hotContextFile: 'acme-ai.md', brainDir: missing }), null);
      assert.equal(searchColdBrain({ projectSlug: 'acme-ai', transcript: 'Northstar routing', brainDir: missing }).chunks.length, 0);

      fs.mkdirSync(path.join(brainDir, 'hot'), { recursive: true });
      const hot = '# Acme Hot Pack\nNorthstar PSC-I peering & Agent Engine.';
      fs.writeFileSync(path.join(brainDir, 'hot', 'acme-ai.md'), hot);
      const sqliteBuf = Buffer.from('SQLite-v1-test-payload-0001');
      fs.writeFileSync(path.join(brainDir, 'sidekick-brain.sqlite'), sqliteBuf);
      fs.writeFileSync(
        path.join(brainDir, 'brain-manifest.json'),
        JSON.stringify({
          schema_version: 1,
          built_at: '2026-12-11T22:00:00Z',
          sqlite_sha256: sha256(sqliteBuf),
          sqlite_bytes: sqliteBuf.length,
          chunk_count: 100,
          account_counts: { 'acme-ai': 100 },
          account_query_scopes: { 'acme-ai': ['acme-ai'] },
          hot_packs: { 'acme-ai': sha256(hot) },
          hot_pack_bytes: { 'acme-ai': Buffer.byteLength(hot) },
        }),
      );
      const st = getLocalBrainStatus(brainDir);
      assert.equal(st.available, true);
      assert.equal(st.sqliteReady, true);
      assert.deepEqual(st.hotPacks, ['acme-ai']);
      assert.equal(st.builtAt, '2026-12-11T22:00:00.000Z');
      assert.ok(st.syncedAt);
      assert.equal(loadHotPack({ hotContextFile: 'acme-ai.md', brainDir })?.slug, 'acme-ai');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe('lib/brain/coldSearch (FTS5 latency, strict account isolation & atomic swap)', () => {
  it('enforces strict cross-account isolation, <20ms latency, <=1800 char cap, FTS5 safety, and atomic swap reopen', () => {
    const tmpBrain = fs.mkdtempSync(path.join(os.tmpdir(), 'sidekick-brain-fts-'));
    const hotDir = path.join(tmpBrain, 'hot');
    fs.mkdirSync(hotDir, { recursive: true });

    const dbPath = path.join(tmpBrain, 'sidekick-brain.sqlite');
    const chunks = [
      {
        chunk_id: 'acme-1',
        account: 'acme-ai',
        tier: 'cold',
        source_type: 'meeting_log',
        title: 'Acme Northstar PSC-I Agent-to-Cloud Run Architecture',
        doc_path: 'accounts/acme/arch.md',
        updated_at: '2026-12-11T00:00:00Z',
        content: 'Vertex AI Agent Engine connects to Acme Northstar Cloud Run MCP servers via Private Service Connect Interface (PSC-I) and customer Network Attachment.',
      },
      {
        chunk_id: 'ev-1',
        account: 'globex-data',
        tier: 'cold',
        source_type: 'tdd',
        title: 'Globex Regulatory Affairs Pharmacovigilance Secret Keyword ZEBRA_GLOBEX_99',
        doc_path: 'accounts/globex/tdd.md',
        updated_at: '2026-12-11T00:00:00Z',
        content: 'Globex exclusive regulatory intelligence submission workflow ZEBRA_GLOBEX_99 with FDA eCTD validation.',
      },
      {
        chunk_id: 'gcp-1',
        account: 'gcp-playbook',
        tier: 'hot',
        source_type: 'cheat_sheet',
        title: 'Gemini 4 Model Family & Agent Engine Playbook',
        doc_path: 'brain/cheat-sheet.md',
        updated_at: '2026-12-11T00:00:00Z',
        content: 'Use Gemini 4 Hydrogen for fast execution, Gemini 4 Neon for reasoning, and Vertex AI Agent Engine with Google ADK for managed multi-agent runtimes.',
      },
      {
        chunk_id: 'gen-1',
        account: 'general',
        tier: 'cold',
        source_type: 'notes',
        title: 'Internal PSO Performance Review Notes INTERNAL_GENERAL_77',
        doc_path: 'general/notes.md',
        updated_at: '2026-12-11T00:00:00Z',
        content: 'Personal internal PSO career ladder note INTERNAL_GENERAL_77 unrelated to customer engagements.',
      },
    ];
    createSampleBrainDb(dbPath, chunks);
    fs.writeFileSync(path.join(hotDir, 'acme-ai.md'), '# Acme Hot Pack');
    fs.writeFileSync(path.join(hotDir, 'globex-data.md'), '# Globex Hot Pack');

    const manifest = {
      schema_version: 1,
      built_at: '2026-12-11T22:31:02Z',
      sqlite_sha256: sha256(fs.readFileSync(dbPath)),
      sqlite_bytes: fs.statSync(dbPath).size,
      chunk_count: chunks.length,
      account_counts: { 'acme-ai': 1, 'globex-data': 1, 'gcp-playbook': 1, general: 1 },
      account_query_scopes: {
        'acme-ai': ['acme-ai', 'gcp-playbook'],
        'globex-data': ['globex-data', 'gcp-playbook'],
        'pso-internal': ['gcp-playbook', 'general'],
      },
      hot_packs: {
        'acme-ai': sha256('# Acme Hot Pack'),
        'globex-data': sha256('# Globex Hot Pack'),
      },
      hot_pack_bytes: { 'acme-ai': 14, 'globex-data': 19 },
    };
    fs.writeFileSync(path.join(tmpBrain, 'brain-manifest.json'), JSON.stringify(manifest));

    try {
      // 1. Acme call finds Acme + GCP Playbook chunks in <20ms.
      const adpRes = searchColdBrain({
        projectSlug: 'acme-ai',
        transcript: 'Speaker 2: Can Vertex AI Agent Engine reach our Northstar Cloud Run MCP service over PSC-I?',
        brainDir: tmpBrain,
      });
      assert.equal(adpRes.dbAvailable, true);
      assert.ok(adpRes.latencyMs < 20, `Expected <20ms, got ${adpRes.latencyMs}ms`);
      assert.ok(adpRes.chunks.some((c) => c.chunkId === 'acme-1'));
      assert.ok(adpRes.promptText.length <= 1_800);
      assert.ok(adpRes.chunks.every((c) => c.account === 'acme-ai' || c.account === 'gcp-playbook'));

      // 2. Strict isolation: Acme call searching explicitly for Globex & General keywords returns ZERO leaks!
      const crossLeak = searchColdBrain({
        projectSlug: 'acme-ai',
        transcript: 'Speaker 1: Tell me about ZEBRA_GLOBEX_99 Pharmacovigilance eCTD and INTERNAL_GENERAL_77.',
        brainDir: tmpBrain,
      });
      assert.equal(crossLeak.chunks.length, 0);
      assert.equal(crossLeak.chunks.some((c) => c.account === 'globex-data'), false);
      assert.equal(crossLeak.chunks.some((c) => c.account === 'general'), false);

      // 3. Globex call finds Globex chunk and excludes Acme chunks.
      const evRes = searchColdBrain({
        projectSlug: 'globex-data',
        transcript: 'Speaker 1: How does ZEBRA_GLOBEX_99 handle FDA eCTD and Northstar PSC-I?',
        brainDir: tmpBrain,
      });
      assert.ok(evRes.chunks.some((c) => c.chunkId === 'ev-1'));
      assert.equal(evRes.chunks.some((c) => c.account === 'acme-ai'), false);

      // 4. Unknown project never leaks any client account (only gcp-playbook).
      assert.deepEqual(resolveAllowedAccounts('unknown-customer', loadLocalBrainManifest(tmpBrain)), ['gcp-playbook']);
      const unknownRes = searchColdBrain({
        projectSlug: 'unknown-customer',
        transcript: 'ZEBRA_GLOBEX_99 Northstar PSC-I Gemini Hydrogen',
        brainDir: tmpBrain,
      });
      assert.ok(unknownRes.chunks.every((c) => c.account === 'gcp-playbook'));

      // 5. Adversarial FTS5 operators safely sanitize and never throw.
      const safeQ = buildSafeFtsQuery(extractSearchTerms('Speaker 1: "DROP TABLE chunks; NOT * NEAR() : ^ PSC-I"'));
      assert.ok(!safeQ.includes(';'));
      assert.ok(!safeQ.includes('*'));
      const advRes = searchColdBrain({
        projectSlug: 'acme-ai',
        transcript: 'Speaker 1: "DROP TABLE chunks; NOT * NEAR(a,b) : ^ (PSC-I)"',
        brainDir: tmpBrain,
      });
      assert.equal(advRes.dbAvailable, true);

      // 6. Atomic swap of SQLite DB file while cached handle is open transparently picks up new chunks!
      const dbTmp = path.join(tmpBrain, 'sidekick-brain.sqlite.tmp');
      createSampleBrainDb(dbTmp, [
        ...chunks,
        {
          chunk_id: 'acme-new',
          account: 'acme-ai',
          tier: 'cold',
          source_type: 'decision',
          title: 'Acme Brand New QuantumCutover Milestone',
          doc_path: 'accounts/acme/cutover.md',
          updated_at: '2026-12-11T23:00:00Z',
          content: 'QuantumCutover sign-off scheduled for December 18 on Vertex AI Agent Engine.',
        },
      ]);
      fs.renameSync(dbTmp, dbPath);
      const afterSwap = searchColdBrain({
        projectSlug: 'acme-ai',
        transcript: 'Speaker 2: When is the QuantumCutover milestone?',
        brainDir: tmpBrain,
      });
      assert.ok(afterSwap.chunks.some((c) => c.chunkId === 'acme-new'));

      // 7. Hot-pack name resolution works conservatively.
      assert.equal(resolveHotPackSlug({ projectName: 'Acme - Northstar Weekly', brainDir: tmpBrain }), 'acme-ai');
      assert.equal(resolveHotPackSlug({ projectName: 'Random Unrelated Call', brainDir: tmpBrain }), undefined);
    } finally {
      closeColdBrainHandles();
      fs.rmSync(tmpBrain, { recursive: true, force: true });
    }
  });

  it('degrades cleanly when local ~/.sidekick-brain/ does not exist', () => {
    const missingDir = path.join(os.tmpdir(), `sidekick-missing-${Date.now()}`);
    const res = searchColdBrain({ projectSlug: 'acme-ai', transcript: 'Vertex AI PSC-I', brainDir: missingDir });
    assert.equal(res.dbAvailable, false);
    assert.equal(res.chunks.length, 0);
    assert.equal(res.promptText, '');
  });
});

describe('prompts, meetingsStore, and additive brainTelemetry integration', () => {
  it('places Tier-1 hotContext in static system prompt and Tier-2 coldContext in dynamic user prompt', () => {
    const sys = adviceSystemPrompt({
      projectGoal: 'Lead Acme architecture review',
      projectMemory: 'Standing memory',
      hotContext: 'TIER1_HOT_PACK_MARKER',
    });
    const usr = adviceUserPrompt({
      transcript: 'Speaker 1: What about PSC-I?',
      trigger: 'proactive',
      recentCards: [],
      coldContext: 'TIER2_COLD_CHUNK_MARKER',
    });
    assert.ok(sys.includes('TIER1_HOT_PACK_MARKER'));
    assert.ok(!sys.includes('TIER2_COLD_CHUNK_MARKER'));
    assert.ok(usr.includes('TIER2_COLD_CHUNK_MARKER'));
    assert.ok(!usr.includes('TIER1_HOT_PACK_MARKER'));

    const cSys = coachSystemPrompt({
      projectGoal: 'Lead Acme review',
      projectMemory: 'Memory',
      hotContext: 'TIER1_COACH_HOT',
    });
    const cUsr = coachUserPrompt('Speaker 1: Hi', 'Check PSC-I', 'TIER2_COACH_COLD');
    assert.ok(cSys.includes('TIER1_COACH_HOT'));
    assert.ok(cUsr.includes('TIER2_COACH_COLD'));
  });

  it('preserves hotContextFile on MeetingBrief and persists additive brainTelemetry in ledger.json', () => {
    const brief = normalizeMeetingBrief({
      id: 'evt-brain-1',
      title: 'Acme Weekly',
      projectName: 'acme-ai',
      hotContextFile: 'hot/acme-ai.md',
      meetingFocus: 'Review PSC-I cutover',
    });
    assert.equal(brief?.hotContextFile, 'acme-ai.md');

    const badBrief = normalizeMeetingBrief({
      id: 'evt-brain-2',
      title: 'Bad Path',
      hotContextFile: '../etc/passwd',
      meetingFocus: 'Test',
    });
    assert.equal(badBrief?.hotContextFile, undefined);

    const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'sidekick-ledger-brain-'));
    try {
      const startedAt = Date.now() - 60_000;
      const cardTelemetry = buildCardTelemetry(
        [
          {
            id: 'card-1',
            reason: 'proactive',
            cardType: 'value_pitch',
            gist: 'Use PSC-I with Agent Engine',
            script: 'We connect Agent Engine privately via PSC-I.',
            grounding: 'memory',
            createdAt: startedAt + 10_000,
            retrievalMs: 3.42,
            retrievedChunks: ['Acme Northstar PSC-I Architecture'],
          },
        ],
        startedAt,
      );
      const brainTelemetry = buildBrainTelemetry({
        hotPackSlug: 'acme-ai',
        brainBuiltAt: '2026-12-11T22:31:02.000Z',
        brainSyncedAt: '2026-12-11T22:35:00.000Z',
        cards: [
          {
            id: 'card-1',
            reason: 'proactive',
            gist: 'Use PSC-I',
            script: 'Script',
            grounding: 'memory',
            createdAt: startedAt + 10_000,
            retrievalMs: 3.42,
            retrievedChunks: ['Acme Northstar PSC-I Architecture'],
          },
        ],
        coachAnalyses: [
          {
            id: 'coach-1',
            content: 'Verified.',
            createdAt: startedAt + 20_000,
            focus: 'Verify PSC-I',
            retrievalMs: 4.15,
            retrievedChunks: ['Acme Northstar PSC-I Architecture', 'Gemini 4 Playbook'],
          },
        ],
        startedAt,
      });

      saveCompletedMeeting(
        {
          id: 'evt-brain-1',
          title: 'Acme Weekly',
          projectName: 'acme-ai',
          startedAt,
          endedAt: startedAt + 60_000,
          minutes: '# Notes',
          transcript: '[00:00:10] Speaker 1: Hello',
          cardTelemetry,
          suppressedTriggers: [],
          brainTelemetry,
        },
        tmpData,
      );

      const listed = listCompletedMeetings(tmpData);
      assert.equal(listed.length, 1);
      assert.equal(listed[0]?.cardTelemetry?.[0]?.retrieval_ms, 3.42);
      assert.deepEqual(listed[0]?.cardTelemetry?.[0]?.retrieved_chunks, ['Acme Northstar PSC-I Architecture']);
      assert.equal(listed[0]?.brainTelemetry?.hot_pack_slug, 'acme-ai');
      assert.equal(listed[0]?.brainTelemetry?.total_lookups, 2);
      assert.equal(listed[0]?.brainTelemetry?.coach_lookups.length, 1);
    } finally {
      fs.rmSync(tmpData, { recursive: true, force: true });
    }
  });
});
