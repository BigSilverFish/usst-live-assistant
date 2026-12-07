class PcmCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.bufferSize = 4096;
    this.buffer = new Float32Array(this.bufferSize);
    this.offset = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0) return true;

    const channel0 = input[0];
    const channel1 = input[1];
    if (!channel0) return true;

    for (let i = 0; i < channel0.length; i++) {
      const sample = channel1 ? (channel0[i] + channel1[i]) * 0.5 : channel0[i];
      this.buffer[this.offset++] = sample;
      if (this.offset >= this.bufferSize) {
        const out = this.buffer;
        this.port.postMessage(out, [out.buffer]);
        this.buffer = new Float32Array(this.bufferSize);
        this.offset = 0;
      }
    }
    return true;
  }
}

registerProcessor('pcm-capture-processor', PcmCaptureProcessor);
