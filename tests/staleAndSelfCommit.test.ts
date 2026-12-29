// Dec 21 self-eval fixes: drop stale cards once Omer has answered, catch two
// general missed-moment patterns, and keep card paragraphs in saved telemetry.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isSubstantiveOwnSpeech } from '../lib/live/advisor.ts';
import { isSelfCommitmentCue, shouldProbeProactive } from '../lib/proactivePolicy.ts';
import { adviceUserPrompt, proactiveScoreSystemPrompt } from '../lib/prompts.ts';
import { buildCardTelemetry, sanitizeCardTelemetry } from '../lib/telemetry.ts';
import { clampParagraphs } from '../lib/text.ts';
import type { ConsultantCard } from '../types.ts';

describe('Fix 4: stale cards after Omer already answered', () => {
  it('only counts a real reply, never filler', () => {
    assert.equal(isSubstantiveOwnSpeech('Yeah okay sure.'), false);
    assert.equal(isSubstantiveOwnSpeech('Mm-hmm, right, good question.'), false);
    assert.equal(isSubstantiveOwnSpeech('On the team channel after this call.'), true);
    assert.equal(isSubstantiveOwnSpeech('No, the dev date does not depend on that.'), true);
  });
});

describe('Fix 5: general missed-moment patterns', () => {
  it('flags Omer naming a target date for a milestone, in generic terms', () => {
    assert.equal(isSelfCommitmentCue("Probably mid February we're aiming to do the production cutover."), true);
    assert.equal(isSelfCommitmentCue('We should be ready to go live by the end of the quarter.'), true);
    assert.equal(isSelfCommitmentCue("Let's target the release for next sprint if review clears."), true);
    // Time words without a milestone, or a milestone without a date, stay silent.
    assert.equal(isSelfCommitmentCue("I'm out from December 23 through January 4."), false);
    assert.equal(isSelfCommitmentCue('The production network still needs a review.'), false);
    assert.equal(isSelfCommitmentCue('Launch in March.'), false, 'too short to be a real commitment');
  });

  it('probes Omer own mic only for those commitments', () => {
    const base = {
      channel: 'you' as const,
      micOnly: false,
      text: 'Sounds good, let me share my screen and walk through it.',
      wordsSinceLastProbe: 50,
      now: 100_000,
      lastProbeAt: 0,
      lastProactiveCardAt: 0,
      busy: false,
      probeInFlight: false,
    };
    assert.equal(shouldProbeProactive(base), false, 'ordinary own speech is never scored');
    assert.equal(
      shouldProbeProactive({ ...base, text: "We're aiming to finish the migration by the end of the month." }),
      true,
    );
    assert.equal(
      shouldProbeProactive({
        ...base,
        text: "We're aiming to finish the migration by the end of the month.",
        lastProactiveCardAt: 95_000,
      }),
      false,
      'still respects the global proactive cooldown',
    );
  });

  it('scorer rubric is project-agnostic and handles the speaker being the user', () => {
    const s1 = proactiveScoreSystemPrompt();
    assert.match(s1, /UNCOMMITTED PROD \/ LAUNCH DATES/);
    assert.match(s1, /INCLUDING the user \(speaker "You"\)/);
    assert.match(s1, /MANUAL CHANGES OUTSIDE THE AGREED PROCESS/);
    assert.match(s1, /WHEN THE SPEAKER IS "You"/);
    for (const specific of ['Terraform', 'Azure DevOps', 'ADO', 'Jira']) {
      assert.ok(!s1.includes(specific), `scorer rubric must not name ${specific}`);
    }
    assert.ok(!s1.includes('\u2014'), 'no em dash in scorer prompt');

    const self = adviceUserPrompt({
      transcript: 'You: we are aiming for go-live mid February.',
      trigger: 'proactive',
      cardType: 'decision_drift',
      score: 5,
      askedBy: 'You',
      recentCards: [],
    });
    assert.match(self, /triggered by the user's OWN words/);
    const other = adviceUserPrompt({ transcript: 'T', trigger: 'proactive', cardType: 'decision_drift', score: 5, askedBy: 'Speaker 2', recentCards: [] });
    assert.ok(!other.includes("OWN words"));
  });
});

describe('Fix 6: saved cards keep their paragraph breaks', () => {
  it('clampParagraphs keeps blank-line breaks and collapses the rest', () => {
    assert.equal(clampParagraphs('First  line\nwraps here.\n\n\n  Second   para. ', 200), 'First line wraps here.\n\nSecond para.');
    assert.equal(clampParagraphs(42, 10), '');
  });

  it('cardTelemetry round-trips a 2-paragraph script intact', () => {
    const card: ConsultantCard = {
      id: 'card-1',
      reason: 'question_detected',
      gist: 'Keep dev separate from test',
      script: 'No, dev keeps moving on schedule.\n\nWe just schedule the test pass separately so the date holds.',
      grounding: 'memory',
      createdAt: 1_000,
      latencyMs: 900,
    };
    const [rec] = buildCardTelemetry([card], 0);
    assert.equal(rec!.card_text, card.script);
    const [round] = sanitizeCardTelemetry([rec]);
    assert.equal(round!.card_text.split('\n\n').length, 2);
  });
});
