// Deepgram live-transcription parameters for a one- or two-channel meeting.
// Pure; unit-tested. Rebuilt on every (re)connect so channel changes and keyterms apply.
//
// ch0 = your mic ("You"), ch1 = the meeting tab ("Them"). With multichannel=true each
// channel is transcribed independently, so "You vs Them" is deterministic and
// diarization only has to separate the remote speakers. Deepgram bills per channel.

export const DEEPGRAM_LISTEN_URL = 'wss://api.deepgram.com/v1/listen';
export const DEEPGRAM_SAMPLE_RATE = 16_000;

export interface ListenParams {
  channels: 1 | 2;
  keyterms?: readonly string[];
  /** Opt out of Deepgram's Model Improvement Program (off unless you choose it). */
  mipOptOut?: boolean;
  model?: string;
  language?: string;
}

export function buildListenParams(p: ListenParams): URLSearchParams {
  const params = new URLSearchParams({
    model: p.model ?? 'nova-3',
    language: p.language ?? 'en-US',
    encoding: 'linear16',
    sample_rate: String(DEEPGRAM_SAMPLE_RATE),
    channels: String(p.channels),
    punctuate: 'true',
    smart_format: 'true',
    interim_results: 'true',
    diarize: 'true', // separates multiple remote speakers on ch1 (or the room in mic-only mode)
    endpointing: '300', // speech_final after 300 ms of silence (Deepgram default: 10 ms)
    utterance_end_ms: '1000', // UtteranceEnd backstop for noisy rooms
    vad_events: 'true', // SpeechStarted → "someone is talking" cue
    filler_words: 'false',
  });
  if (p.channels === 2) params.set('multichannel', 'true');
  for (const term of p.keyterms ?? []) {
    const t = term.trim();
    if (t) params.append('keyterm', t);
  }
  if (p.mipOptOut) params.set('mip_opt_out', 'true');
  return params;
}

export function buildListenUrl(p: ListenParams): string {
  return `${DEEPGRAM_LISTEN_URL}?${buildListenParams(p).toString()}`;
}
