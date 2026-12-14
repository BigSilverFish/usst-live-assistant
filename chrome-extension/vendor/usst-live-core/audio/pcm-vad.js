/**
 * 16kHz PCM 重采样、WAV 封装与能量 VAD 分段器
 */

export function downsampleFloat32ToInt16(input, inputRate, targetRate = 16000) {
  if (!input || input.length === 0) return new Int16Array(0);
  const inRate = Number(inputRate) || 48000;
  const outRate = Number(targetRate) || 16000;

  if (inRate === outRate) {
    const out = new Int16Array(input.length);
    for (let i = 0; i < input.length; i++) {
      const s = Math.max(-1, Math.min(1, input[i]));
      out[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
    }
    return out;
  }

  const ratio = inRate / outRate;
  const outLength = Math.max(1, Math.floor(input.length / ratio));
  const out = new Int16Array(outLength);

  let offsetResult = 0;
  let offsetBuffer = 0;
  while (offsetResult < outLength) {
    const nextOffsetBuffer = Math.min(
      input.length,
      Math.round((offsetResult + 1) * ratio),
    );
    let accum = 0;
    let count = 0;
    for (let i = offsetBuffer; i < nextOffsetBuffer; i++) {
      accum += input[i];
      count++;
    }
    const avg = count > 0 ? accum / count : input[Math.min(offsetBuffer, input.length - 1)];
    const clamped = Math.max(-1, Math.min(1, avg));
    out[offsetResult] = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
    offsetResult++;
    offsetBuffer = nextOffsetBuffer;
  }
  return out;
}

export function computeRms(int16Samples) {
  if (!int16Samples || int16Samples.length === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < int16Samples.length; i++) {
    const norm = int16Samples[i] / 32768;
    sumSq += norm * norm;
  }
  return Math.sqrt(sumSq / int16Samples.length);
}

export function encodeWavFromInt16(int16Samples, sampleRate = 16000) {
  const numSamples = int16Samples ? int16Samples.length : 0;
  const dataByteLength = numSamples * 2;
  const buffer = new ArrayBuffer(44 + dataByteLength);
  const view = new DataView(buffer);

  function writeAscii(offset, text) {
    for (let i = 0; i < text.length; i++) {
      view.setUint8(offset + i, text.charCodeAt(i));
    }
  }

  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataByteLength, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeAscii(36, 'data');
  view.setUint32(40, dataByteLength, true);

  const outView = new Int16Array(buffer, 44);
  if (numSamples > 0) {
    outView.set(int16Samples);
  }
  return buffer;
}

function concatInt16Arrays(chunks) {
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Int16Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

function computeRmsRange(int16Samples, start, end) {
  const len = end - start;
  if (len <= 0) return 0;
  let sumSq = 0;
  for (let i = start; i < end; i++) {
    const norm = int16Samples[i] / 32768;
    sumSq += norm * norm;
  }
  return Math.sqrt(sumSq / len);
}

/**
 * 离线两遍自适应 VAD 切分：严格按 16kHz 采样点索引计算起止毫秒，零时间轴漂移。
 */
export function segmentOfflinePcm16(pcm16, options = {}) {
  if (!pcm16 || pcm16.length === 0) return [];

  const sampleRate = options.sampleRate ?? 16000;
  const frameMs = options.frameMs ?? 30;
  const minRmsThreshold = options.minRmsThreshold ?? 0.011;
  const noiseMultiplier = options.noiseMultiplier ?? 2.8;
  const maxAdaptiveThreshold = options.maxAdaptiveThreshold ?? 0.06;
  const preRollMs = options.preRollMs ?? 200;
  const silenceHangoverMs = options.silenceHangoverMs ?? 750;
  const trailingPadMs = options.trailingPadMs ?? 240;
  const minSpeechMs = options.minSpeechMs ?? 450;
  const maxSegmentMs = options.maxSegmentMs ?? 15000;
  const splitSearchWindowMs = options.splitSearchWindowMs ?? 3500;
  const mergeGapMs = options.mergeGapMs ?? 500;

  const totalSamples = pcm16.length;
  const frameSamples = Math.max(1, Math.round((sampleRate * frameMs) / 1000));
  const frameCount = Math.ceil(totalSamples / frameSamples);
  const frameRms = new Float32Array(frameCount);

  for (let f = 0; f < frameCount; f++) {
    const start = f * frameSamples;
    const end = Math.min(totalSamples, start + frameSamples);
    frameRms[f] = computeRmsRange(pcm16, start, end);
  }

  // Pass 1: 第 15 百分位 RMS 估算全局教室底噪
  const sortedRms = Float32Array.from(frameRms).sort();
  const p15Index = Math.min(sortedRms.length - 1, Math.floor(sortedRms.length * 0.15));
  const noiseFloor = sortedRms[p15Index] || 0;
  const threshold = Math.min(
    maxAdaptiveThreshold,
    Math.max(minRmsThreshold, noiseFloor * noiseMultiplier),
  );

  const preRollFrames = Math.max(0, Math.round(preRollMs / frameMs));
  const hangoverFrames = Math.max(1, Math.round(silenceHangoverMs / frameMs));
  const trailingPadFrames = Math.max(1, Math.round(trailingPadMs / frameMs));
  const maxFrames = Math.max(1, Math.round(maxSegmentMs / frameMs));
  const splitWindowFrames = Math.max(
    1,
    Math.min(Math.max(1, maxFrames - 1), Math.round(splitSearchWindowMs / frameMs)),
  );

  const rawBounds = [];
  let prevEndFrame = 0;

  function emitSegment(startFrame, endFrame) {
    const clampedStartFrame = Math.max(prevEndFrame, startFrame);
    const clampedEndFrame = Math.min(frameCount, endFrame);
    if (clampedEndFrame <= clampedStartFrame) return;

    // 过滤极短瞬间敲击/脉冲噪音（强活跃语音帧不足 5 帧 ≈ 150ms）
    let strongFrames = 0;
    for (let k = clampedStartFrame; k < clampedEndFrame; k++) {
      if (frameRms[k] >= threshold * 1.15) strongFrames++;
    }
    if (strongFrames < 5) return;

    const startSample = clampedStartFrame * frameSamples;
    const endSample = Math.min(totalSamples, clampedEndFrame * frameSamples);
    const durationMs = ((endSample - startSample) / sampleRate) * 1000;
    if (durationMs < minSpeechMs) return;

    rawBounds.push({
      startSample,
      endSample,
      startMs: Math.round((startSample / sampleRate) * 1000),
      endMs: Math.round((endSample / sampleRate) * 1000),
    });
    prevEndFrame = clampedEndFrame;
  }

  // Pass 2: 按静音尾迹与能量低谷切分语音段，并裁剪尾部多余空白
  let inSpeech = false;
  let segStartFrame = 0;
  let lastVoicedFrame = 0;

  for (let f = 0; f < frameCount; f++) {
    const isVoiced = frameRms[f] >= threshold;
    if (!inSpeech) {
      if (isVoiced) {
        inSpeech = true;
        segStartFrame = Math.max(prevEndFrame, f - preRollFrames);
        lastVoicedFrame = f;
      }
      continue;
    }

    if (isVoiced) {
      lastVoicedFrame = f;
    }

    if (!isVoiced && f - lastVoicedFrame >= hangoverFrames) {
      emitSegment(segStartFrame, Math.min(frameCount, lastVoicedFrame + trailingPadFrames + 1));
      inSpeech = false;
      continue;
    }

    if (f - segStartFrame + 1 >= maxFrames) {
      const searchStart = Math.max(segStartFrame + 1, f - splitWindowFrames + 1);
      let minFrame = f;
      let minRms = Infinity;
      for (let k = searchStart; k <= f; k++) {
        if (frameRms[k] < minRms) {
          minRms = frameRms[k];
          minFrame = k;
        }
      }
      const splitFrame = minFrame > segStartFrame ? minFrame : Math.min(f, segStartFrame + Math.floor(maxFrames / 2));
      emitSegment(segStartFrame, splitFrame);
      segStartFrame = splitFrame;
      lastVoicedFrame = Math.max(segStartFrame, lastVoicedFrame);
    }
  }

  if (inSpeech) {
    emitSegment(segStartFrame, Math.min(frameCount, lastVoicedFrame + trailingPadFrames + 1));
  }

  // Pass 3: 合并相邻短碎片段，提升语义完整度与推理效率
  const merged = [];
  for (const seg of rawBounds) {
    if (merged.length === 0) {
      merged.push({ ...seg });
      continue;
    }
    const prev = merged[merged.length - 1];
    const gapMs = seg.startMs - prev.endMs;
    const prevDurMs = prev.endMs - prev.startMs;
    const curDurMs = seg.endMs - seg.startMs;
    const totalDurMs = seg.endMs - prev.startMs;
    if (gapMs <= mergeGapMs && totalDurMs <= maxSegmentMs && (prevDurMs < 1800 || curDurMs < 1800)) {
      prev.endSample = seg.endSample;
      prev.endMs = seg.endMs;
    } else {
      merged.push({ ...seg });
    }
  }

  return merged.map((seg, index) => ({
    index,
    startSample: seg.startSample,
    endSample: seg.endSample,
    startMs: seg.startMs,
    endMs: seg.endMs,
    pcm: pcm16.subarray(seg.startSample, seg.endSample),
  }));
}

export class EnergyVadChunker {
  constructor(options = {}) {
    this.sampleRate = options.sampleRate ?? 16000;
    this.rmsThreshold = options.rmsThreshold ?? 0.012;
    this.adaptiveNoiseFloor = Boolean(options.adaptiveNoiseFloor);
    this.noiseFloor = null;
    this.minSpeechMs = options.minSpeechMs ?? 400;
    this.silenceHangoverMs = options.silenceHangoverMs ?? 750;
    this.maxChunkMs = options.maxChunkMs ?? 12000;
    this.preRollMs = options.preRollMs ?? 250;

    this.inSpeech = false;
    this.speechStartMs = 0;
    this.lastVoicedMs = 0;
    this.activeChunks = [];
    this.activeSampleCount = 0;
    this.preRollChunks = [];
    this.preRollSamples = 0;
  }

  getEffectiveThreshold(rms) {
    if (!this.adaptiveNoiseFloor) return this.rmsThreshold;
    if (this.noiseFloor === null && !this.inSpeech && rms <= this.rmsThreshold * 4) {
      this.noiseFloor = rms;
    }
    if (this.noiseFloor === null) return this.rmsThreshold;
    return Math.max(this.rmsThreshold, this.noiseFloor * 2.4);
  }

  push(int16Chunk, nowMs = Date.now()) {
    if (!int16Chunk || int16Chunk.length === 0) return [];
    const emitted = [];
    const rms = computeRms(int16Chunk);
    const threshold = this.getEffectiveThreshold(rms);
    const isVoiced = rms >= threshold;
    const chunkMs = (int16Chunk.length / this.sampleRate) * 1000;

    if (!this.inSpeech) {
      if (isVoiced) {
        this.inSpeech = true;
        this.speechStartMs = Math.max(0, nowMs - (this.preRollSamples / this.sampleRate) * 1000);
        this.lastVoicedMs = nowMs;
        this.activeChunks = [...this.preRollChunks, int16Chunk];
        this.activeSampleCount = this.preRollSamples + int16Chunk.length;
        this.preRollChunks = [];
        this.preRollSamples = 0;
      } else {
        if (this.adaptiveNoiseFloor) {
          this.noiseFloor = this.noiseFloor === null ? rms : (this.noiseFloor * 0.9 + rms * 0.1);
        }
        this.pushPreRoll(int16Chunk);
      }
      return emitted;
    }

    this.activeChunks.push(int16Chunk);
    this.activeSampleCount += int16Chunk.length;
    if (isVoiced) {
      this.lastVoicedMs = nowMs;
    }

    const activeDurationMs = (this.activeSampleCount / this.sampleRate) * 1000;
    const silenceMs = nowMs - this.lastVoicedMs + (isVoiced ? 0 : chunkMs);

    if (activeDurationMs >= this.maxChunkMs || (!isVoiced && silenceMs >= this.silenceHangoverMs)) {
      const done = this.finalizeActive(nowMs);
      if (done) emitted.push(done);
    }

    return emitted;
  }

  getActivePcmSnapshot() {
    if (!this.inSpeech || this.activeSampleCount === 0) return null;
    const pcm = concatInt16Arrays(this.activeChunks);
    const durationMs = (pcm.length / this.sampleRate) * 1000;
    return { pcm, startMs: this.speechStartMs, durationMs };
  }

  flush(nowMs = Date.now()) {
    if (!this.inSpeech) return null;
    return this.finalizeActive(nowMs);
  }

  pushPreRoll(chunk) {
    const maxSamples = Math.round((this.preRollMs / 1000) * this.sampleRate);
    this.preRollChunks.push(chunk);
    this.preRollSamples += chunk.length;
    while (this.preRollSamples > maxSamples && this.preRollChunks.length > 1) {
      const dropped = this.preRollChunks.shift();
      this.preRollSamples -= dropped.length;
    }
  }

  finalizeActive(nowMs) {
    const pcm = concatInt16Arrays(this.activeChunks);
    const durationMs = (pcm.length / this.sampleRate) * 1000;
    const startMs = this.speechStartMs;
    const endMs = Math.max(startMs, nowMs);

    this.inSpeech = false;
    this.activeChunks = [];
    this.activeSampleCount = 0;

    if (durationMs < this.minSpeechMs) {
      return null;
    }
    return { pcm, startMs, endMs };
  }
}
