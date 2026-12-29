// Sidekick PCM encoder: runs on the real-time audio thread (AudioWorkletGlobalScope).
//
// Input: the ChannelMerger output. ch0 = your microphone ("You"), ch1 = the shared
// meeting tab ("Them"). Output: 50 ms Int16 frames posted to the main thread as
// transferable buffers (no copy), plus per-channel RMS for the level meters.
//
// Stereo frames are interleaved [you, them, you, them, …]. In mono mode (no meeting
// tab shared) only ch0 is encoded, so Deepgram doesn't bill a silent second channel.
// The main thread switches modes with port.postMessage({ channels: 1 | 2 }).
//
// This replaces v3's ScriptProcessorNode, which encoded on the main thread, so React
// work could drop audio.
const FRAME = 800; // 50 ms @ 16 kHz

class PcmEncoder extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const initial = options && options.processorOptions && options.processorOptions.channels;
    this.channels = initial === 1 ? 1 : 2;
    this.index = 0; // monotonically increasing frame counter → sample-accurate timing on the main thread
    this.reset();
    this.port.onmessage = (event) => {
      const next = event.data && event.data.channels;
      if ((next === 1 || next === 2) && next !== this.channels) {
        this.channels = next;
        this.reset(); // drop the partial frame; its layout would be wrong
      }
    };
  }

  reset() {
    this.out = new Int16Array(FRAME * this.channels);
    this.n = 0;
    this.e0 = 0;
    this.e1 = 0;
  }

  process(inputs) {
    const input = inputs[0];
    const you = input && input[0];
    if (!you) return true; // nothing connected yet; keep the node alive
    const them = input[1];
    const stereo = this.channels === 2;
    for (let i = 0; i < you.length; i++) {
      let a = you[i];
      a = a > 1 ? 1 : a < -1 ? -1 : a;
      let b = them ? them[i] : 0;
      b = b > 1 ? 1 : b < -1 ? -1 : b;
      if (stereo) {
        this.out[this.n * 2] = a * 0x7fff;
        this.out[this.n * 2 + 1] = b * 0x7fff;
      } else {
        this.out[this.n] = a * 0x7fff;
      }
      this.e0 += a * a;
      this.e1 += b * b;
      if (++this.n === FRAME) this.flush();
    }
    return true;
  }

  flush() {
    const pcm = this.out.buffer;
    this.port.postMessage(
      {
        pcm,
        channels: this.channels,
        index: this.index++,
        rms0: Math.sqrt(this.e0 / FRAME),
        rms1: Math.sqrt(this.e1 / FRAME),
      },
      [pcm], // transfer, don't copy
    );
    this.reset();
  }
}

registerProcessor('pcm-encoder', PcmEncoder);
