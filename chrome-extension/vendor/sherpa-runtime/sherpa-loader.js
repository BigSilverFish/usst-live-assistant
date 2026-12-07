export const SHERPA_CACHE_NAME = 'sherpa-onnx-models-v1';

export const SHERPA_MODELS = [
  {
    id: 'sherpa-zh-14m',
    label: 'Zipformer 中文极速 (~24MB · ~300ms 逐字流式推荐)',
    repo: 'csukuangfj/sherpa-onnx-streaming-zipformer-zh-14M-2023-02-23',
    type: 'transducer',
    files: [
      { remote: 'encoder-epoch-99-avg-1.int8.onnx', local: 'encoder.onnx' },
      { remote: 'decoder-epoch-99-avg-1.int8.onnx', local: 'decoder.onnx' },
      { remote: 'joiner-epoch-99-avg-1.int8.onnx', local: 'joiner.onnx' },
      { remote: 'tokens.txt', local: 'tokens.txt' },
    ],
  },
  {
    id: 'sherpa-zh-en-bilingual',
    label: 'Zipformer 中英双语 (~189MB · 中英混讲课堂)',
    repo: 'csukuangfj/sherpa-onnx-streaming-zipformer-bilingual-zh-en-2023-02-20',
    type: 'transducer',
    files: [
      { remote: 'encoder-epoch-99-avg-1.int8.onnx', local: 'encoder.onnx' },
      { remote: 'decoder-epoch-99-avg-1.int8.onnx', local: 'decoder.onnx' },
      { remote: 'joiner-epoch-99-avg-1.int8.onnx', local: 'joiner.onnx' },
      { remote: 'tokens.txt', local: 'tokens.txt' },
    ],
  },
  {
    id: 'sherpa-zh-ctc-small',
    label: 'Zipformer CTC 中文轻量 (~25MB · 单模型)',
    repo: 'csukuangfj/sherpa-onnx-streaming-zipformer-small-ctc-zh-int8-2025-04-01',
    type: 'zipformer2Ctc',
    files: [
      { remote: 'model.int8.onnx', local: 'model.onnx' },
      { remote: 'tokens.txt', local: 'tokens.txt' },
    ],
  },
];

let runtimeInitPromise = null;
let cachedRecognizerEntry = null;
let loadRecognizerPromise = null;

function normalizeMirrorHost(mirrorHost) {
  const raw = String(mirrorHost || 'https://hf-mirror.com/').trim();
  if (!raw) return 'https://hf-mirror.com/';
  return raw.endsWith('/') ? raw : `${raw}/`;
}

function getModelSpec(modelId) {
  return SHERPA_MODELS.find((m) => m.id === modelId) || SHERPA_MODELS[0];
}

function loadClassicScript(url) {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = url;
    script.async = false;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error(`加载本地脚本失败: ${url}`));
    document.head.appendChild(script);
  });
}

async function ensureSherpaRuntimeLoaded() {
  if (runtimeInitPromise) {
    return runtimeInitPromise;
  }

  runtimeInitPromise = (async () => {
    const asrUrl = chrome.runtime.getURL('vendor/sherpa-runtime/sherpa-onnx-asr.js');
    const wasmJsUrl = chrome.runtime.getURL('vendor/sherpa-runtime/sherpa-onnx-wasm-main-asr.js');

    if (typeof globalThis.createOnlineRecognizer !== 'function') {
      await loadClassicScript(asrUrl);
    }

    const Module = await new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error('Sherpa-ONNX WASM 运行时初始化超时'));
        }
      }, 20_000);

      globalThis.Module = {
        locateFile(file) {
          return chrome.runtime.getURL(`vendor/sherpa-runtime/${file}`);
        },
        onRuntimeInitialized() {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve(globalThis.Module);
          }
        },
        onAbort(reason) {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(new Error(`Sherpa-ONNX WASM 中止: ${reason}`));
          }
        },
      };

      loadClassicScript(wasmJsUrl).catch((err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      });
    });

    return Module;
  })();

  try {
    return await runtimeInitPromise;
  } catch (err) {
    runtimeInitPromise = null;
    throw err;
  }
}

function concatUint8Arrays(chunks, totalBytes) {
  const out = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function fetchModelFileWithCache(url, fileLabel, onProgress) {
  const cache = typeof caches !== 'undefined' ? await caches.open(SHERPA_CACHE_NAME) : null;
  if (cache) {
    const cachedResp = await cache.match(url);
    if (cachedResp) {
      const buf = await cachedResp.arrayBuffer();
      if (buf.byteLength > 0) {
        return new Uint8Array(buf);
      }
    }
  }

  const resp = await fetch(url);
  if (!resp.ok) {
    throw new Error(`下载模型文件失败 (${resp.status}): ${fileLabel}`);
  }

  const total = Number(resp.headers.get('content-length') || 0);
  let bytes;
  if (resp.body && typeof resp.body.getReader === 'function') {
    const reader = resp.body.getReader();
    const chunks = [];
    let loaded = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        chunks.push(value);
        loaded += value.byteLength;
        const progress = total > 0 ? Math.min(99, Math.round((loaded / total) * 100)) : null;
        onProgress?.({
          status: 'progress',
          file: fileLabel,
          progress,
          loaded,
          total,
        });
      }
    }
    bytes = concatUint8Arrays(chunks, loaded);
  } else {
    bytes = new Uint8Array(await resp.arrayBuffer());
  }

  // 检查是否误拉取到 Git LFS 文本指针
  if (fileLabel.endsWith('.onnx') && bytes.byteLength < 1024) {
    const preview = new TextDecoder().decode(bytes);
    if (preview.includes('git-lfs.github.com/spec')) {
      throw new Error(`模型文件 ${fileLabel} 返回了 Git LFS 指针而非二进制权重`);
    }
  }

  if (cache) {
    const storeResp = new Response(bytes, {
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(bytes.byteLength),
      },
    });
    await cache.put(url, storeResp).catch(() => {});
  }

  return bytes;
}

function writeMemfsFile(Module, dirPath, filename, bytes) {
  try {
    Module.FS_createPath('/', dirPath.replace(/^\/+/, ''), true, true);
  } catch {}
  const fullPath = `${dirPath}/${filename}`;
  try {
    Module.FS_unlink(fullPath);
  } catch {}
  Module.FS_createDataFile(dirPath, filename, bytes, true, true, true);
  return fullPath;
}

function buildRecognizerConfig(spec, memfsDir) {
  const transducer = { encoder: '', decoder: '', joiner: '' };
  const zipformer2Ctc = { model: '' };

  if (spec.type === 'zipformer2Ctc') {
    zipformer2Ctc.model = `${memfsDir}/model.onnx`;
  } else {
    transducer.encoder = `${memfsDir}/encoder.onnx`;
    transducer.decoder = `${memfsDir}/decoder.onnx`;
    transducer.joiner = `${memfsDir}/joiner.onnx`;
  }

  return {
    featConfig: {
      sampleRate: 16000,
      featureDim: 80,
    },
    modelConfig: {
      transducer,
      paraformer: { encoder: '', decoder: '' },
      zipformer2Ctc,
      nemoCtc: { model: '' },
      toneCtc: { model: '' },
      tokens: `${memfsDir}/tokens.txt`,
      numThreads: 1,
      provider: 'cpu',
      debug: 0,
      modelType: '',
      modelingUnit: 'cjkchar',
      bpeVocab: '',
    },
    decodingMethod: 'greedy_search',
    maxActivePaths: 4,
    enableEndpoint: 1,
    rule1MinTrailingSilence: 1.6,
    rule2MinTrailingSilence: 0.8,
    rule3MinUtteranceLength: 14,
    hotwordsFile: '',
    hotwordsScore: 1.5,
    ctcFstDecoderConfig: {
      graph: '',
      maxActive: 3000,
    },
    ruleFsts: '',
    ruleFars: '',
  };
}

export async function loadSherpaRecognizer({
  model = 'sherpa-zh-14m',
  mirrorHost = 'https://hf-mirror.com/',
  onProgress,
  onStatus,
} = {}) {
  const spec = getModelSpec(model);
  const cleanMirror = normalizeMirrorHost(mirrorHost);

  if (
    cachedRecognizerEntry &&
    cachedRecognizerEntry.model === spec.id &&
    cachedRecognizerEntry.mirrorHost === cleanMirror
  ) {
    return cachedRecognizerEntry;
  }

  if (loadRecognizerPromise) {
    return loadRecognizerPromise;
  }

  loadRecognizerPromise = (async () => {
    onStatus?.('正在初始化 Sherpa-ONNX 流式 WASM 引擎...');
    const Module = await ensureSherpaRuntimeLoaded();

    const memfsDir = `/models/${spec.id}`;
    for (const fileSpec of spec.files) {
      const url = `${cleanMirror}${spec.repo}/resolve/main/${fileSpec.remote}`;
      onStatus?.(`正在准备 ${fileSpec.remote}...`);
      const bytes = await fetchModelFileWithCache(url, fileSpec.remote, onProgress);
      writeMemfsFile(Module, memfsDir, fileSpec.local, bytes);
    }

    if (cachedRecognizerEntry?.recognizer) {
      try {
        cachedRecognizerEntry.recognizer.free();
      } catch {}
      cachedRecognizerEntry = null;
    }

    onStatus?.('正在构建流式声学解码器...');
    const recognizerConfig = buildRecognizerConfig(spec, memfsDir);
    const recognizer = globalThis.createOnlineRecognizer(Module, recognizerConfig);
    if (!recognizer || !recognizer.handle) {
      throw new Error('Sherpa-ONNX OnlineRecognizer 初始化失败');
    }

    cachedRecognizerEntry = {
      model: spec.id,
      mirrorHost: cleanMirror,
      Module,
      recognizer,
    };

    onProgress?.({ status: 'ready', file: spec.id, progress: 100, loaded: 1, total: 1 });
    return cachedRecognizerEntry;
  })();

  try {
    return await loadRecognizerPromise;
  } finally {
    loadRecognizerPromise = null;
  }
}

export async function preloadSherpaModel(config = {}, callbacks = {}) {
  const entry = await loadSherpaRecognizer({
    model: config.sherpaModel || config.model || 'sherpa-zh-14m',
    mirrorHost: config.mirrorHost,
    onProgress: callbacks.onProgress,
    onStatus: callbacks.onStatus,
  });
  callbacks.onStatus?.(`流式离线模型已就绪 (${entry.model})`);
  return { model: entry.model, device: 'wasm-streaming' };
}

export async function createSherpaStreamingRecognizer(config = {}, callbacks = {}) {
  const entry = await loadSherpaRecognizer({
    model: config.sherpaModel || config.model || 'sherpa-zh-14m',
    mirrorHost: config.mirrorHost,
    onProgress: callbacks.onProgress,
    onStatus: callbacks.onStatus,
  });

  const { recognizer } = entry;
  const stream = recognizer.createStream();
  const startTimeMs = Date.now();
  let segmentStartMs = 0;
  let lastText = '';
  let disposed = false;

  callbacks.onStatus?.(`Sherpa-ONNX 流式字幕已就绪 (${entry.model})`);

  function commitCurrent(text, nowMs) {
    const clean = String(text || '').trim();
    if (clean) {
      callbacks.onFinal?.({
        text: clean,
        startMs: segmentStartMs,
        endMs: Math.max(segmentStartMs, nowMs),
        source: 'sherpa-wasm',
      });
    }
    recognizer.reset(stream);
    lastText = '';
    segmentStartMs = nowMs;
  }

  return {
    pushPcm16(int16Samples) {
      if (disposed || !int16Samples || int16Samples.length === 0) return;
      try {
        const float32 = new Float32Array(int16Samples.length);
        for (let i = 0; i < int16Samples.length; i++) {
          float32[i] = int16Samples[i] / 32768;
        }
        stream.acceptWaveform(16000, float32);
        while (recognizer.isReady(stream)) {
          recognizer.decode(stream);
        }

        const nowMs = Date.now() - startTimeMs;
        const result = recognizer.getResult(stream);
        const text = String(result?.text || '').trim();

        if (text && text !== lastText) {
          lastText = text;
          callbacks.onInterim?.({ text, startMs: segmentStartMs });
        }

        if (recognizer.isEndpoint(stream)) {
          commitCurrent(text || lastText, nowMs);
        } else if (text && nowMs - segmentStartMs >= 18_000) {
          commitCurrent(text, nowMs);
        }
      } catch (err) {
        if (!disposed) {
          callbacks.onError?.(err?.message || String(err));
        }
      }
    },

    async dispose() {
      if (disposed) return;
      disposed = true;
      try {
        if (lastText) {
          const nowMs = Date.now() - startTimeMs;
          callbacks.onFinal?.({
            text: lastText,
            startMs: segmentStartMs,
            endMs: Math.max(segmentStartMs, nowMs),
            source: 'sherpa-wasm',
          });
        }
      } catch {}
      try {
        stream.free();
      } catch {}
    },
  };
}
