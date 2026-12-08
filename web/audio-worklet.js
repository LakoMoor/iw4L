// Stereo ring-buffer AudioWorkletProcessor for IW4L Web Audio output.
// Receives interleaved Float32Array stereo chunks from the main thread via
// MessagePort and streams them smoothly without blocking the main thread.

class Iw4lAudioOut extends AudioWorkletProcessor {
  constructor() {
    super();
    // 16384 stereo frames (~340 ms at 48 kHz) — plenty of headroom for shader hitches.
    this.cap = 16384;
    this.bufL = new Float32Array(this.cap);
    this.bufR = new Float32Array(this.cap);
    this.readPos = 0;
    this.writePos = 0;
    this.avail = 0;
    this.port.onmessage = (e) => {
      const pcm = e.data;
      if (!(pcm instanceof Float32Array)) return;
      const frames = pcm.length >> 1;
      for (let i = 0; i < frames; i++) {
        if (this.avail === this.cap) {
          // Drop oldest frame if producer gets too far ahead.
          this.readPos = (this.readPos + 1) & (this.cap - 1);
          this.avail--;
        }
        this.bufL[this.writePos] = pcm[i * 2];
        this.bufR[this.writePos] = pcm[i * 2 + 1];
        this.writePos = (this.writePos + 1) & (this.cap - 1);
        this.avail++;
      }
    };
  }

  process(_inputs, outputs) {
    const out = outputs[0];
    if (!out || out.length < 2) return true;
    const l = out[0], r = out[1];
    const n = l.length;
    for (let i = 0; i < n; i++) {
      if (this.avail > 0) {
        l[i] = this.bufL[this.readPos];
        r[i] = this.bufR[this.readPos];
        this.readPos = (this.readPos + 1) & (this.cap - 1);
        this.avail--;
      } else {
        l[i] = 0;
        r[i] = 0;
      }
    }
    return true;
  }
}

registerProcessor("iw4l-audio-out", Iw4lAudioOut);
