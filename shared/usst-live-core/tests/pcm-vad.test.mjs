import test from 'node:test';
import assert from 'node:assert/strict';
import {
  downsampleFloat32ToInt16,
  encodeWavFromInt16,
  EnergyVadChunker,
  segmentOfflinePcm16,
} from '../src/audio/pcm-vad.js';

test('downsampleFloat32ToInt16 and encodeWavFromInt16 produce valid 16kHz PCM WAV', () => {
  const input48k = new Float32Array(4800).fill(0.5); // 100ms at 48kHz
  const out16k = downsampleFloat32ToInt16(input48k, 48000, 16000);
  assert.equal(out16k.length, 1600);
  assert.ok(out16k[0] > 16000 && out16k[0] < 17000);

  const wav = encodeWavFromInt16(out16k, 16000);
  assert.equal(wav.byteLength, 44 + 1600 * 2);
  const view = new DataView(wav);
  assert.equal(String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3)), 'RIFF');
  assert.equal(view.getUint32(24, true), 16000);
  assert.equal(view.getUint16(34, true), 16);
});

test('EnergyVadChunker ignores silence and emits voiced segments cleanly', () => {
  const vad = new EnergyVadChunker({
    sampleRate: 16000,
    rmsThreshold: 0.02,
    minSpeechMs: 250,
    silenceHangoverMs: 300,
    maxChunkMs: 2000,
  });

  const silence = new Int16Array(1600); // 100ms silence
  const voiced = new Int16Array(1600).fill(5000); // ~0.15 RMS, 100ms

  assert.equal(vad.push(silence, 100).length, 0);
  assert.equal(vad.push(voiced, 200).length, 0);
  assert.equal(vad.push(voiced, 300).length, 0);
  assert.equal(vad.push(voiced, 400).length, 0);

  // Hangover silence triggers emission once silence >= 300ms
  assert.equal(vad.push(silence, 500).length, 0);
  const emitted = vad.push(silence, 600);
  assert.equal(emitted.length, 1);
  assert.ok(emitted[0].pcm.length >= 4800);
});

test('EnergyVadChunker adaptiveNoiseFloor & getActivePcmSnapshot work cleanly', () => {
  const vad = new EnergyVadChunker({
    sampleRate: 16000,
    rmsThreshold: 0.01,
    adaptiveNoiseFloor: true,
    minSpeechMs: 250,
    silenceHangoverMs: 300,
    maxChunkMs: 4000,
  });

  // Steady background hum (~0.025 RMS > base 0.01, should calibrate as noise floor)
  const bgNoise = new Int16Array(1600).fill(820);
  const speech = new Int16Array(1600).fill(5000); // ~0.15 RMS

  assert.equal(vad.push(bgNoise, 100).length, 0);
  assert.equal(vad.push(bgNoise, 200).length, 0);
  assert.equal(vad.getActivePcmSnapshot(), null);

  assert.equal(vad.push(speech, 300).length, 0);
  assert.equal(vad.push(speech, 400).length, 0);
  const snap = vad.getActivePcmSnapshot();
  assert.ok(snap && snap.pcm.length >= 3200);
  assert.ok(snap.durationMs >= 200);

  assert.equal(vad.push(speech, 500).length, 0);
  assert.equal(vad.push(bgNoise, 600).length, 0);
  const emitted = vad.push(bgNoise, 800);
  assert.equal(emitted.length, 1);
  assert.equal(vad.getActivePcmSnapshot(), null);
});

test('segmentOfflinePcm16 produces sample-accurate timestamps without cumulative drift', () => {
  const sampleRate = 16000;
  const totalSamples = 12 * sampleRate; // 12s
  const pcm = new Int16Array(totalSamples).fill(450); // ~0.0137 steady background noise

  // Speech burst 1: 2.0s .. 3.5s
  for (let i = 2 * sampleRate; i < 3.5 * sampleRate; i++) pcm[i] = 6500;
  // Speech burst 2: 8.0s .. 9.6s
  for (let i = Math.floor(8 * sampleRate); i < Math.floor(9.6 * sampleRate); i++) pcm[i] = 6500;

  const segs = segmentOfflinePcm16(pcm, { sampleRate });
  assert.equal(segs.length, 2);

  assert.equal(segs[0].startMs, Math.round((segs[0].startSample / sampleRate) * 1000));
  assert.equal(segs[0].endMs, Math.round((segs[0].endSample / sampleRate) * 1000));
  assert.ok(segs[0].startMs >= 1700 && segs[0].startMs <= 2050);
  assert.ok(segs[0].endMs >= 3500 && segs[0].endMs <= 4100);

  assert.equal(segs[1].startMs, Math.round((segs[1].startSample / sampleRate) * 1000));
  assert.equal(segs[1].endMs, Math.round((segs[1].endSample / sampleRate) * 1000));
  assert.ok(segs[1].startMs >= 7700 && segs[1].startMs <= 8050);
  assert.ok(segs[1].endMs >= 9600 && segs[1].endMs <= 10200);
});

test('segmentOfflinePcm16 splits long continuous speech cleanly at quiet dips', () => {
  const sampleRate = 16000;
  const totalSamples = 16 * sampleRate; // 16s continuous speech
  const pcm = new Int16Array(totalSamples).fill(5500);

  // Brief quiet dip at 8.8s .. 9.0s inside split search window before maxSegmentMs=10s
  for (let i = Math.floor(8.8 * sampleRate); i < Math.floor(9.0 * sampleRate); i++) {
    pcm[i] = 300;
  }

  const segs = segmentOfflinePcm16(pcm, {
    sampleRate,
    maxSegmentMs: 10000,
    splitSearchWindowMs: 3000,
  });

  assert.ok(segs.length >= 2);
  for (let i = 0; i < segs.length; i++) {
    assert.ok(segs[i].endMs > segs[i].startMs);
    if (i > 0) {
      assert.ok(segs[i].startSample >= segs[i - 1].endSample);
      assert.ok(segs[i].startMs >= segs[i - 1].endMs);
    }
  }
  assert.ok(segs[0].endMs >= 8700 && segs[0].endMs <= 9100);
});

test('segmentOfflinePcm16 rejects 60ms impulse knock and merges adjacent short fragments', () => {
  const sampleRate = 16000;
  const pcm = new Int16Array(10 * sampleRate).fill(300);

  // Brief 60ms knock around 1.0s (< 5 strongly voiced frames -> rejected)
  for (let i = sampleRate; i < sampleRate + 960; i++) pcm[i] = 6000;

  // Two short ~1.0s fragments separated by 900ms pause (splits on hangover, then Pass 3 merges!)
  for (let i = 3 * sampleRate; i < 4 * sampleRate; i++) pcm[i] = 6500;
  for (let i = Math.floor(4.9 * sampleRate); i < Math.floor(5.8 * sampleRate); i++) pcm[i] = 6500;

  const segs = segmentOfflinePcm16(pcm, { sampleRate });
  assert.equal(segs.length, 1);
  assert.ok(segs[0].startMs >= 2700 && segs[0].startMs <= 3050);
  assert.ok(segs[0].endMs >= 5800 && segs[0].endMs <= 6200);
});
