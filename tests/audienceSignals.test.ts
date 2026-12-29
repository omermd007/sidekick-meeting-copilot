import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { detectAudienceSignal, SIGNAL_DEDUPE_SEC, signalDedupeKey } from '../lib/audienceSignals.ts';

// Verbatim lines from the Oct 26 Globex working session (Deepgram output, warts
// and all). Each one passed in silence under the question-only trigger policy.
const OCT26 = {
  taylorIntro:
    "Yeah. I... I'm Tiburon. I've been kind of I just kind of back... Was brought in. I'm just, like, DevOps manager here for the corp and just getting some exposure to you know, the AI initiative here. Just getting caught up So I'm kind of interested to learn and understand where we're at and what we're doing.",
  taylorContext:
    "agenda or whatever, I don't think I got anything. From Jason. So just... If you have anything you could send or share, that'd be great. Give some context.",
  taylorExpected:
    "So that's gonna be kind of my focus is to help my team understand what that looks like, get them the training, help them you know, to manage that component. And I and I think I'm learning more as I go. So just trying to understand. More and more about what's kind of expected here on our side too. Right?",
  alexFirstCall:
    "This is the first call that I have joined. Just trying to gather the more information as possible. So I'll be calling on... Coordinating a lot with Himanshi and our rest of the team as well.",
  taylorIgnorance: "Know, like I said, I'm coming in this kinda new, pardon my pardon my ignorance",
  jaysonLikeWhat: "Most of the people here are just, new to this. So they're like, what? Well... Yeah.",
  taylorRoster:
    "And, Omar, if you could, like, maybe just kinda give a good high level overview of everybody on this call, like, from your side. And kinda, like, like, what their you know, role or responsibility is. So that way, if you know, we have a particular question, you know, we know who to go to.",
  omerBrief:
    'Let me give you a thirty second brief. To get you grounded on our cloud SQL setup. And, you know, in this new greenfield, project that we\'re building.',
};

describe('audience signals', () => {
  it('hears the Oct 26 room moments the question detector missed', () => {
    assert.equal(detectAudienceSignal(OCT26.taylorIntro, 'them')?.kind, 'newcomer');
    assert.equal(detectAudienceSignal(OCT26.taylorContext, 'them')?.kind, 'context_request');
    assert.equal(detectAudienceSignal(OCT26.taylorExpected, 'them')?.kind, 'context_request');
    assert.equal(detectAudienceSignal(OCT26.alexFirstCall, 'them')?.kind, 'newcomer');
    assert.equal(detectAudienceSignal(OCT26.taylorIgnorance, 'them')?.kind, 'lost');
    assert.equal(detectAudienceSignal(OCT26.jaysonLikeWhat, 'them')?.kind, 'lost');
    assert.equal(detectAudienceSignal(OCT26.taylorRoster, 'them')?.kind, 'roster_request');
  });

  it('quotes the most recent sentence that matched, not the whole turn', () => {
    const s = detectAudienceSignal(OCT26.taylorContext, 'them');
    assert.equal(s?.quote, 'Give some context.');
    const r = detectAudienceSignal(OCT26.taylorRoster, 'them');
    assert.match(r?.quote ?? '', /we know who to go to/);
    assert.ok((r?.quote.length ?? 999) < OCT26.taylorRoster.length);
  });

  it("Omer announcing a brief is self_framing; the room's cues never come from the You channel", () => {
    assert.equal(detectAudienceSignal(OCT26.omerBrief, 'you')?.kind, 'self_framing');
    assert.equal(detectAudienceSignal('For those who are new, quick recap of where we are.', 'you')?.kind, 'self_framing');
    assert.equal(detectAudienceSignal(OCT26.taylorIntro, 'you'), null, 'Omer saying "brought in" about someone else is not a newcomer cue');
    assert.equal(detectAudienceSignal(OCT26.omerBrief, 'them'), null, 'a guest saying "let me give you a brief" is not Omer framing');
  });

  it('mic-only mode hears everyone on one channel, so room cues come from anyone', () => {
    assert.equal(detectAudienceSignal(OCT26.alexFirstCall, 'them', true)?.kind, 'newcomer');
    assert.equal(detectAudienceSignal(OCT26.omerBrief, 'you', true), null);
  });

  it('priority: a roster ask phrased as an overview is roster, not context', () => {
    assert.equal(detectAudienceSignal('Can you give us a quick overview of the team and who does what?', 'them')?.kind, 'roster_request');
    assert.equal(detectAudienceSignal('Can you give us a quick overview of the architecture?', 'them')?.kind, 'context_request');
  });

  it('phrases split across STT sentence boundaries still match', () => {
    assert.equal(detectAudienceSignal('Bring me. Up to speed on this one.', 'them')?.kind, 'context_request');
  });

  it('stays quiet on ordinary talk, status updates and technical questions', () => {
    const quiet = [
      'We are still in contact with network team and still that is not done.',
      'The new project is created under the 1AG folder; I am looking into the Terraform structure.',
      'Is there a way to cap slot spend in BigQuery?',
      'Who owns all these databases on GCP? Are we moving from GCP to GCP?',
      'We created a new Cloud Run service and the new subnet last week.',
      'I was lost in the parking garage this morning, took me ten minutes.',
      "Thanks for creating that, Jason. One question is, do we have a chat channel in this?",
      'The context window of the model is one million tokens.',
      'Let me share my screen really quick.',
      "I'll introduce the ticket to the backlog tomorrow.",
    ];
    for (const line of quiet) {
      assert.equal(detectAudienceSignal(line, 'them'), null, `false positive: "${line}"`);
      assert.equal(detectAudienceSignal(line, 'you'), null, `false positive (you): "${line}"`);
    }
  });

  it('dedupe keys: newcomer is per person, the rest per kind; windows are long enough to swallow rephrasings', () => {
    assert.equal(signalDedupeKey('newcomer', 'them:0'), 'newcomer:them:0');
    assert.equal(signalDedupeKey('lost', 'them:0'), 'lost');
    assert.ok(SIGNAL_DEDUPE_SEC.newcomer >= 180);
    assert.ok(SIGNAL_DEDUPE_SEC.context_request >= 60);
  });
});
