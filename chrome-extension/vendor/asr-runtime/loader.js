import { env, pipeline } from './transformers.web.js';
import { EnergyVadChunker } from '../usst-live-core/audio/pcm-vad.js';

export const OFFLINE_MODELS = [
  {
    id: 'onnx-community/whisper-base',
    label: 'Whisper Base (中英均衡 · 推荐 ~75MB)',
    approxMb: 75,
  },
  {
    id: 'onnx-community/whisper-tiny',
    label: 'Whisper Tiny (极速轻量 ~45MB)',
    approxMb: 45,
  },
  {
    id: 'onnx-community/whisper-small',
    label: 'Whisper Small (高精度 · 建议 WebGPU ~250MB)',
    approxMb: 250,
  },
];

let cachedPipelineEntry = null;
let loadingPromise = null;

function normalizeMirrorHost(mirrorHost) {
  const raw = String(mirrorHost || 'https://hf-mirror.com/').trim();
  if (!raw) return 'https://hf-mirror.com/';
  return raw.endsWith('/') ? raw : `${raw}/`;
}

export function configureTransformersEnv(mirrorHost) {
  env.allowLocalModels = false;
  env.allowRemoteModels = true;
  env.useBrowserCache = true;
  env.remoteHost = normalizeMirrorHost(mirrorHost);

  env.backends = env.backends || {};
  env.backends.onnx = env.backends.onnx || {};
  env.backends.onnx.wasm = env.backends.onnx.wasm || {};

  if (typeof chrome !== 'undefined' && chrome.runtime?.getURL) {
    env.backends.onnx.wasm.wasmPaths = chrome.runtime.getURL('vendor/asr-runtime/');
  }
  env.backends.onnx.wasm.numThreads = 1;
  env.backends.onnx.wasm.proxy = false;
}

export async function detectPreferredDevice(requestedDevice = 'auto') {
  if (requestedDevice === 'wasm') return 'wasm';
  if (requestedDevice === 'webgpu' || requestedDevice === 'auto') {
    try {
      if (typeof navigator !== 'undefined' && navigator.gpu) {
        const adapter = await navigator.gpu.requestAdapter();
        if (adapter) return 'webgpu';
      }
    } catch {
      // ignore WebGPU probe error and fall back to wasm
    }
  }
  return 'wasm';
}

function buildDtypeForDevice(device) {
  if (device === 'webgpu') {
    return {
      encoder_model: 'fp32',
      decoder_model_merged: 'q4',
    };
  }
  return {
    encoder_model: 'q8',
    decoder_model_merged: 'q8',
  };
}

function mapWhisperLanguage(language) {
  const clean = String(language || '').trim().toLowerCase();
  if (!clean || clean === 'auto') return undefined;
  if (clean.startsWith('zh')) return 'chinese';
  if (clean.startsWith('en')) return 'english';
  return clean.split('-')[0];
}

function isBoilerplateHallucination(text) {
  const t = String(text || '').trim();
  if (!t) return true;
  const lowered = t.toLowerCase();
  if (/^[\[\(（【]?(音乐|掌声|笑声|沉默|music|applause|silence)[\]\)）】]?$/i.test(t)) {
    return true;
  }
  if (
    lowered === 'thank you.' ||
    lowered === 'thank you for watching.' ||
    lowered === 'thanks for watching!' ||
    /^字幕(由|制作|提供)/.test(t) ||
    /^请不吝点赞/.test(t)
  ) {
    return true;
  }
  return false;
}

export async function loadWhisperPipeline({
  model = 'onnx-community/whisper-base',
  mirrorHost = 'https://hf-mirror.com/',
  device = 'auto',
  onProgress,
  onStatus,
} = {}) {
  const cleanModel = String(model || 'onnx-community/whisper-base').trim() || 'onnx-community/whisper-base';
  const cleanMirror = normalizeMirrorHost(mirrorHost);
  const targetDevice = await detectPreferredDevice(device);

  if (
    cachedPipelineEntry &&
    cachedPipelineEntry.model === cleanModel &&
    cachedPipelineEntry.mirrorHost === cleanMirror &&
    (cachedPipelineEntry.requestedDevice === device || cachedPipelineEntry.device === targetDevice)
  ) {
    return {
      transcriber: cachedPipelineEntry.transcriber,
      device: cachedPipelineEntry.device,
      model: cachedPipelineEntry.model,
    };
  }

  if (loadingPromise) {
    return loadingPromise;
  }

  loadingPromise = (async () => {
    configureTransformersEnv(cleanMirror);

    const progressCallback = (info) => {
      if (!info || typeof onProgress !== 'function') return;
      onProgress({
        status: info.status || 'progress',
        file: info.file || '',
        progress: Number.isFinite(Number(info.progress)) ? Number(info.progress) : null,
        loaded: Number(info.loaded) || 0,
        total: Number(info.total) || 0,
      });
    };

    const createWithDevice = async (dev) => {
      onStatus?.(`正在加载 ${cleanModel} (${dev.toUpperCase()})...`);
      return pipeline('automatic-speech-recognition', cleanModel, {
        device: dev,
        dtype: buildDtypeForDevice(dev),
        progress_callback: progressCallback,
      });
    };

    let usedDevice = targetDevice;
    let transcriber;
    try {
      transcriber = await createWithDevice(usedDevice);
    } catch (err) {
      if (usedDevice === 'webgpu') {
        onStatus?.(`WebGPU 初始化回退到 WASM (${err?.message || '不支持'})...`);
        usedDevice = 'wasm';
        transcriber = await createWithDevice('wasm');
      } else {
        throw err;
      }
    }

    cachedPipelineEntry = {
      model: cleanModel,
      mirrorHost: cleanMirror,
      requestedDevice: device,
      device: usedDevice,
      transcriber,
    };

    onProgress?.({ status: 'ready', file: cleanModel, progress: 100, loaded: 1, total: 1 });
    return { transcriber, device: usedDevice, model: cleanModel };
  })();

  try {
    return await loadingPromise;
  } finally {
    loadingPromise = null;
  }
}

export async function preloadOfflineModel(config = {}, callbacks = {}) {
  const loaded = await loadWhisperPipeline({
    model: config.model,
    mirrorHost: config.mirrorHost,
    device: config.device,
    onProgress: callbacks.onProgress,
    onStatus: callbacks.onStatus,
  });
  callbacks.onStatus?.(`离线模型已就绪 (${loaded.model} · ${loaded.device.toUpperCase()})`);
  return loaded;
}

export async function createOfflineRecognizer(config = {}, callbacks = {}) {
  const { transcriber, device, model } = await loadWhisperPipeline({
    model: config.model,
    mirrorHost: config.mirrorHost,
    device: config.device,
    onProgress: callbacks.onProgress,
    onStatus: callbacks.onStatus,
  });

  callbacks.onStatus?.(`浏览器离线字幕已就绪 (${model} · ${device.toUpperCase()})`);

  const vad = new EnergyVadChunker({
    sampleRate: 16000,
    rmsThreshold: 0.011,
    minSpeechMs: 450,
    silenceHangoverMs: 650,
    maxChunkMs: 9000,
    preRollMs: 250,
  });

  const startTimeMs = Date.now();
  const language = mapWhisperLanguage(config.language);
  const pendingChunks = [];
  let workerRunning = false;
  let disposed = false;

  async function runWorkerLoop() {
    if (workerRunning) return;
    workerRunning = true;
    try {
      while (!disposed && pendingChunks.length > 0) {
        const chunk = pendingChunks.shift();
        const float32 = new Float32Array(chunk.pcm.length);
        for (let i = 0; i < chunk.pcm.length; i++) {
          float32[i] = chunk.pcm[i] / 32768;
        }

        callbacks.onInterim?.({ text: '离线识别中...', startMs: chunk.startMs });

        try {
          const out = await transcriber(float32, {
            task: 'transcribe',
            ...(language ? { language } : {}),
            chunk_length_s: 30,
            stride_length_s: 5,
          });
          if (disposed) break;
          const text = String(out?.text || '').replace(/\s+/g, ' ').trim();
          if (text && !isBoilerplateHallucination(text)) {
            callbacks.onFinal?.({
              text,
              startMs: chunk.startMs,
              endMs: chunk.endMs,
              source: 'offline-wasm',
            });
          } else {
            callbacks.onInterim?.({ text: '', startMs: chunk.endMs });
          }
        } catch (err) {
          if (!disposed) {
            callbacks.onError?.(err?.message || String(err));
          }
        }
      }
    } finally {
      workerRunning = false;
    }
  }

  function enqueueChunk(chunk) {
    if (disposed || !chunk) return;
    while (pendingChunks.length >= 3) {
      pendingChunks.shift();
    }
    pendingChunks.push(chunk);
    void runWorkerLoop();
  }

  return {
    pushPcm16(int16Samples) {
      if (disposed || !int16Samples || int16Samples.length === 0) return;
      const elapsed = Date.now() - startTimeMs;
      const chunks = vad.push(int16Samples, elapsed);
      for (const chunk of chunks) {
        enqueueChunk(chunk);
      }
    },
    async dispose() {
      const flushed = vad.flush(Date.now() - startTimeMs);
      if (flushed && !disposed) {
        enqueueChunk(flushed);
      }
      disposed = true;
      pendingChunks.length = 0;
    },
  };
}
