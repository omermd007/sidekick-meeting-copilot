import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ConsultantCard, SessionConfig, Utterance } from '../types.ts';
import { formatSourcesTrailer, parseCard } from '../lib/cardProtocol.ts';
import { extractGroundedSourceLabel, resolveVerifiedGeminiModel } from '../lib/grounding.ts';
import { shouldFactCheckUtterance } from '../lib/live/factCheck.ts';
import { createLiveSession } from '../lib/live/session.ts';
import type { TranscriptionEvents, TranscriptionSource } from '../lib/live/transcription.ts';
import { adviceSystemPrompt, adviceUserPrompt, factCheckSystemPrompt, quickClarifySystemPrompt } from '../lib/prompts.ts';

describe('Verify-first card protocol & grounded sources', () => {
  it('parses MODE, expanded GROUNDING, and strips [[SIDEKICK_SOURCES]] cleanly including mid-stream prefixes', () => {
    const trailer = formatSourcesTrailer([
      'cloud.google.com · Private Service Connect interface',
      'cloud.google.com · Cloud Run ingress',
    ]);
    const full = `GIST: Bridge Agent Engine to Cloud Run via PSC-I
REPLYING_TO: Sam | "how does Agent Engine reach internal Cloud Run?"
GROUNDING: docs
MODE: verified_answer
---
Vertex AI **Agent Engine** uses a **Private Service Connect Interface** backed by a **Network Attachment** to reach your internal ALB.${trailer}`;

    // Verify no partial trailer leaks while streaming
    for (let i = 1; i <= full.length; i++) {
      const p = parseCard(full.slice(0, i));
      assert.ok(!p.script.includes('[[SIDEKICK_SOURCES'), `trailer leaked at index ${i}: ${p.script}`);
    }

    const parsed = parseCard(full, { final: true });
    assert.equal(parsed.protocol, true);
    assert.equal(parsed.grounding, 'docs');
    assert.equal(parsed.mode, 'verified_answer');
    assert.deepEqual(parsed.sources, [
      'cloud.google.com · Private Service Connect interface',
      'cloud.google.com · Cloud Run ingress',
    ]);
    assert.ok(parsed.script.endsWith('internal ALB.'));
  });

  it('parses ask_first and defer/unverified modes accurately', () => {
    const ask = parseCard('GIST: Confirm product and ingress\nGROUNDING: memory\nMODE: ask_first\n---\nIs this Agent Engine or Agent Builder?', {
      final: true,
    });
    assert.equal(ask.mode, 'ask_first');
    assert.equal(ask.grounding, 'memory');

    const defer = parseCard('GIST: Confirm private hop after call\nGROUNDING: unverified\nMODE: defer\n---\nLet me verify that hop and send the diagram.', {
      final: true,
    });
    assert.equal(defer.mode, 'defer');
    assert.equal(defer.grounding, 'unverified');
  });

  it('sanitizes grounded source labels (https only) and resolves verified Gemini models', () => {
    assert.equal(extractGroundedSourceLabel('http://insecure.example.com/a', 'Bad'), null);
    assert.equal(extractGroundedSourceLabel('javascript:alert(1)', 'XSS'), null);
    assert.equal(extractGroundedSourceLabel('not-a-url', 'Bad'), null);
    assert.equal(
      extractGroundedSourceLabel('https://cloud.google.com/vertex-ai/docs/agent-engine', 'Agent Engine networking'),
      'cloud.google.com · Agent Engine networking',
    );

    assert.equal(resolveVerifiedGeminiModel('google/gemini-3.5-flash-lite'), 'gemini-4-helium');
    assert.equal(resolveVerifiedGeminiModel('google/gemini-3.8-flash'), 'gemini-4-helium');
    assert.equal(resolveVerifiedGeminiModel('google/gemini-4-helium'), 'gemini-4-helium');
    assert.equal(resolveVerifiedGeminiModel('google/gemini-4-hydrogen'), 'gemini-4-hydrogen');
    assert.equal(resolveVerifiedGeminiModel('google/gemini-4-carbon'), 'gemini-4-carbon');
    assert.equal(resolveVerifiedGeminiModel('google/gemini-4-neon'), 'gemini-4-neon');
    assert.equal(resolveVerifiedGeminiModel('google/gemini-4-argon'), 'gemini-4-argon');
  });

  it('prompts enforce direction/entity check, live search gating, epistemic honesty, and pushback consistency', () => {
    const verifiedSys = adviceSystemPrompt({ projectGoal: 'Networking', projectMemory: '', verified: true });
    assert.match(verifiedSys, /CHECK DIRECTION & ENTITIES FIRST/);
    assert.match(verifiedSys, /LIVE DOCS SEARCH IS ENABLED/);
    assert.match(verifiedSys, /MODE: ask_first/);
    assert.match(verifiedSys, /MODE: defer/);

    const user = adviceUserPrompt({
      transcript: '[10:20:00] Speaker 1: How does Agent Engine reach the internal ALB?',
      trigger: 'question_detected',
      recentCards: [{ gist: 'Put Internal ALB in front of Cloud Run' }],
    });
    assert.match(user, /CRITICAL EXCEPTION \(PUSHBACK OR FOLLOW-UP\)/);

    const clarifySys = quickClarifySystemPrompt({ projectGoal: 'Networking', projectMemory: '' });
    assert.match(clarifySys, /NEVER answer the question yourself/);
    assert.match(clarifySys, /Relevant Bridge/);

    const fcSys = factCheckSystemPrompt({ projectGoal: 'Networking', projectMemory: '' });
    assert.match(fcSys, /WHEN TO STAY SILENT \(output ONLY: OK\)/);
  });
});

describe('Cost-gated safety net heuristic', () => {
  const verifiedCard: ConsultantCard = {
    id: 'c1',
    reason: 'question_detected',
    gist: 'Bridge Agent Engine with PSC-I and Internal ALB',
    script:
      'Vertex AI Agent Engine runs in a Google-managed tenant VPC, so you connect it privately via a Private Service Connect Interface backed by a Network Attachment to hit your Internal Regional ALB.',
    grounding: 'docs',
    verified: true,
    createdAt: 100_000,
  };

  it('skips non-technical talk, remote speakers, short questions, cooldown window, and echoes of verified cards', () => {
    // Remote speaker -> skip
    assert.equal(
      shouldFactCheckUtterance({
        enabled: true,
        utterance: { channel: 'them', text: 'Agent Engine calls the Cloud Run Admin API control plane directly over private IP without any VPC.' },
        recentCards: [],
        now: 120_000,
        lastCheckedAt: 0,
      }),
      false,
    );

    // Non-technical scheduling -> skip
    assert.equal(
      shouldFactCheckUtterance({
        enabled: true,
        utterance: { channel: 'you', text: 'Sounds great David, let us repurpose the afternoon slot today and bring everyone together for a quick huddle.' },
        recentCards: [],
        now: 120_000,
        lastCheckedAt: 0,
      }),
      false,
    );

    // Echoing a recently verified Sidekick card -> skip (0 redundant calls!)
    assert.equal(
      shouldFactCheckUtterance({
        enabled: true,
        utterance: {
          channel: 'you',
          text: 'Yeah so Vertex AI Agent Engine runs in a Google managed tenant VPC and connects privately via a Private Service Connect Interface backed by a Network Attachment to hit your Internal Regional ALB.',
        },
        recentCards: [verifiedCard],
        now: 120_000,
        lastCheckedAt: 0,
      }),
      false,
    );

    // Off-script inaccurate technical claim -> FIRES!
    assert.equal(
      shouldFactCheckUtterance({
        enabled: true,
        utterance: {
          channel: 'you',
          text: 'The agent does not call the internal load balancer directly, it calls the Cloud Run Admin API control plane using its managed service agent.',
        },
        recentCards: [verifiedCard],
        now: 120_000,
        lastCheckedAt: 0,
      }),
      true,
    );

    // Within 30s cooldown -> skip
    assert.equal(
      shouldFactCheckUtterance({
        enabled: true,
        utterance: {
          channel: 'you',
          text: 'The agent does not call the internal load balancer directly, it calls the Cloud Run Admin API control plane using its managed service agent.',
        },
        recentCards: [],
        now: 120_000,
        lastCheckedAt: 100_000,
      }),
      false,
    );
  });
});

describe('Two-beat advisor & live safety net integration', () => {
  const flush = async (n = 8) => {
    for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
  };

  it('runs Beat-1 hold prompt while Beat-2 verifies, then replaces with Docs Verified card and surfaces off-script correction alerts', async () => {
    let t = 2_000_000;
    const enc = new TextEncoder();
    let adviceCtrl: ReadableStreamDefaultController<Uint8Array> | null = null;
    const calls: { url: string; body: Record<string, unknown> }[] = [];

    const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      calls.push({ url, body });

      if (url === '/api/advice' && body.quickClarify === true) {
        return new Response(
          JSON.stringify({
            prompt: 'Quick check while I verify: is the agent on Vertex AI Agent Engine or Agent Builder?',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url === '/api/advice') {
        const stream = new ReadableStream<Uint8Array>({
          start(c) {
            adviceCtrl = c;
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'X-Sidekick-Model': 'google/gemini-4-neon', 'X-Sidekick-Verified': '1' },
        });
      }

      if (url === '/api/factcheck') {
        return new Response(
          JSON.stringify({
            ok: true,
            alert: {
              claim: 'calls the Cloud Run Admin API control plane',
              correction: 'Cloud Run Admin API only manages services; Agent Engine calls Cloud Run over HTTPS/MCP via PSC-I.',
              say: 'Quick correction on that last point: Agent Engine calls Cloud Run over HTTPS through a Private Service Connect Interface, not the Admin API.',
              sources: ['cloud.google.com · Private Service Connect interface'],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;

    let emittedEvents: TranscriptionEvents | null = null;
    const config: SessionConfig = {
      sessionId: 'sess-verified',
      projectName: 'Acme',
      projectGoal: 'Agent connectivity',
      projectMemory: 'Shared VPC with Web and App subnets.',
      keyterms: [],
      selectedModel: 'google/gemini-3.5-flash-lite',
      verifiedMode: true,
      safetyNet: true,
    };

    const session = createLiveSession({
      config,
      source: 'live',
      fetch: fakeFetch,
      now: () => t,
      heartbeatMs: 0,
      createSource: (ev): TranscriptionSource => {
        emittedEvents = ev;
        return {
          kind: 'live',
          micOnly: false,
          levels: new Float32Array(2),
          async start() {
            ev.onStatus({ phase: 'live', meetingAudio: 'active' });
          },
          setPaused() {},
          attachMeeting() {},
          retry() {},
          async stop() {},
        };
      },
    });

    await session.start(null);
    assert.ok(emittedEvents);

    // 1. Remote speaker asks a question -> triggers Beat 1 (clarifier) + Beat 2 (verified)
    const q: Utterance = {
      channel: 'them',
      speakerKey: 'them:0',
      text: 'How can Agent Engine reach our internal Cloud Run service inside the Shared VPC?',
      startMs: t,
      endMs: t + 2_000,
      confidence: 0.96,
    };
    emittedEvents!.onUtterance(q);
    await flush();

    assert.equal(calls.filter((c) => c.url === '/api/advice').length, 2);
    assert.equal(
      session.stores.advice.get().draft?.holdPrompt,
      'Quick check while I verify: is the agent on Vertex AI Agent Engine or Agent Builder?',
    );
    assert.equal(session.stores.advice.get().draft?.verified, true);

    // 2. Beat 2 finishes with verified docs answer + sources trailer
    const trailer = formatSourcesTrailer(['cloud.google.com · Private Service Connect interface']);
    adviceCtrl!.enqueue(
      enc.encode(
        `GIST: Use PSC-I backed by a Network Attachment\nREPLYING_TO: Speaker 1 | "reach internal Cloud Run"\nGROUNDING: docs\nMODE: verified_answer\n---\nAttach **Agent Engine** to a **Network Attachment** using **Private Service Connect Interface**, then route to your **Internal Regional ALB**.${trailer}`,
      ),
    );
    adviceCtrl!.close();
    await flush();

    const cards = session.stores.advice.get().cards;
    assert.equal(cards.length, 1);
    assert.equal(cards[0]!.grounding, 'docs');
    assert.equal(cards[0]!.mode, 'verified_answer');
    assert.equal(cards[0]!.verified, true);
    assert.deepEqual(cards[0]!.sources, ['cloud.google.com · Private Service Connect interface']);
    assert.ok(!cards[0]!.script.includes('SIDEKICK_SOURCES'));

    // 3. User ad-libs an inaccurate claim off-script -> Safety Net catches it and surfaces Correction Alert
    t += 5_000;
    emittedEvents!.onUtterance({
      channel: 'you',
      speakerKey: 'you',
      text: 'Actually the agent calls the Cloud Run Admin API control plane directly using its managed service agent without any VPC route.',
      startMs: t,
      endMs: t + 3_000,
      confidence: 0.95,
    });
    await flush();

    assert.equal(calls.filter((c) => c.url === '/api/factcheck').length, 1);
    const alerts = session.stores.factCheck.get().alerts;
    assert.equal(alerts.length, 1);
    assert.match(alerts[0]!.correction, /Admin API/);
    assert.deepEqual(alerts[0]!.sources, ['cloud.google.com · Private Service Connect interface']);

    session.dismissFactCheck(alerts[0]!.id);
    assert.equal(session.stores.factCheck.get().alerts[0]!.dismissed, true);

    session.dispose();
  });
});
