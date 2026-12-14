import {
  EnergyVadChunker,
  encodeWavFromInt16,
} from '../vendor/usst-live-core/audio/pcm-vad.js';
import {
  buildAsrPrompt,
  cleanAsrText,
} from '../vendor/usst-live-core/subtitle/transcript-sanitizer.js';

export const OFFLINE_MODEL_CACHE_NAMES = [
  'sherpa-onnx-models-v1',
  'transformers-cache',
  'usst-live-asr-models-v1',
];

export async function getOfflineModelCacheStatus() {
  if (typeof caches === 'undefined') {
    return { supported: false, fileCount: 0, totalBytes: 0, entries: [] };
  }
  const entries = [];
  let totalBytes = 0;

  for (const name of OFFLINE_MODEL_CACHE_NAMES) {
    if (!(await caches.has(name))) continue;
    const cache = await caches.open(name);
    const keys = await cache.keys();
    for (const req of keys) {
      let bytes = 0;
      try {
        const resp = await cache.match(req);
        const len = Number(resp?.headers?.get('content-length') || 0);
        if (Number.isFinite(len) && len > 0) bytes = len;
      } catch {}
      totalBytes += bytes;
      entries.push({ cache: name, url: req.url, bytes });
    }
  }

  return {
    supported: true,
    fileCount: entries.length,
    totalBytes,
    entries,
  };
}

export async function clearOfflineModelCache() {
  if (typeof caches === 'undefined') return false;
  const results = await Promise.all(
    OFFLINE_MODEL_CACHE_NAMES.map((name) => caches.delete(name)),
  );
  return results.some(Boolean);
}

export async function preloadOfflineAsrModel(config, callbacks = {}) {
  if (config?.mode === 'sherpa-wasm') {
    const sherpaMod = await import(chrome.runtime.getURL('vendor/sherpa-runtime/sherpa-loader.js'));
    return sherpaMod.preloadSherpaModel(config, callbacks);
  }
  const loaderMod = await import(chrome.runtime.getURL('vendor/asr-runtime/loader.js'));
  return loaderMod.preloadOfflineModel(config, callbacks);
}

/**
 * 1. 本地 WebSocket 流式服务 (Sherpa-ONNX / FunASR 本地桌面引擎，默认免费离线方案)
 */
class LocalWsEngine {
  constructor(config, callbacks) {
    this.url = (config.endpoint || 'ws://127.0.0.1:6006').trim();
    this.callbacks = callbacks;
    this.ws = null;
    this.closed = false;
    this.startTimeMs = Date.now();
  }

  async start() {
    this.callbacks.onStatus?.(`正在连接本地离线服务 ${this.url} ...`);
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url);
      ws.binaryType = 'arraybuffer';
      this.ws = ws;

      const timer = setTimeout(() => {
        if (ws.readyState !== WebSocket.OPEN) {
          ws.close();
          reject(new Error(`连接本地 ASR WebSocket 超时 (${this.url})，请确认本地识别服务已启动`));
        }
      }, 4500);

      ws.onopen = () => {
        clearTimeout(timer);
        this.callbacks.onStatus?.('已连接本地流式离线识别服务');
        resolve();
      };

      ws.onerror = () => {
        clearTimeout(timer);
        reject(new Error(`无法连接 ${this.url}，请启动本地 Sherpa-ONNX / FunASR 服务或切换云端/whisper.cpp 模式`));
      };

      ws.onmessage = (event) => {
        try {
          const raw = typeof event.data === 'string' ? event.data : '';
          if (!raw) return;
          const data = JSON.parse(raw);
          const text = String(data.text || data.result || '').trim();
          if (!text) return;
          const elapsed = Date.now() - this.startTimeMs;
          if (data.is_final === true || data.isFinal === true || data.final === true) {
            this.callbacks.onFinal?.({ text, startMs: elapsed, endMs: elapsed + 1200, source: 'local-ws' });
          } else {
            this.callbacks.onInterim?.({ text, startMs: elapsed });
          }
        } catch {
          // ignore malformed frames
        }
      };

      ws.onclose = () => {
        if (!this.closed) {
          this.callbacks.onError?.('本地 ASR WebSocket 连接已断开');
        }
      };
    });
  }

  pushPcm16(int16Samples) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN && int16Samples.length > 0) {
      this.ws.send(int16Samples.buffer.slice(int16Samples.byteOffset, int16Samples.byteOffset + int16Samples.byteLength));
    }
  }

  async stop() {
    this.closed = true;
    if (this.ws) {
      try {
        if (this.ws.readyState === WebSocket.OPEN) {
          this.ws.send('Done');
        }
        this.ws.close();
      } catch {}
      this.ws = null;
    }
  }
}

/**
 * 2. Deepgram 实时流式 WebSocket（约 300ms 延迟）
 */
class DeepgramWsEngine {
  constructor(config, callbacks) {
    this.apiKey = (config.apiKey || '').trim();
    this.model = (config.model || 'nova-2').trim();
    this.language = (config.language || 'zh-CN').trim();
    this.callbacks = callbacks;
    this.ws = null;
    this.closed = false;
  }

  async start() {
    if (!this.apiKey) {
      throw new Error('Deepgram 模式需要填写 API Key');
    }
    const langParam = this.language === 'auto' ? 'multi' : this.language;
    const url =
      `wss://api.deepgram.com/v1/listen?model=${encodeURIComponent(this.model)}` +
      `&language=${encodeURIComponent(langParam)}&encoding=linear16&sample_rate=16000&channels=1&interim_results=true&punctuate=true`;

    this.callbacks.onStatus?.('正在连接 Deepgram 实时流...');
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(url, ['token', this.apiKey]);
      this.ws = ws;

      const timer = setTimeout(() => {
        if (ws.readyState !== WebSocket.OPEN) {
          ws.close();
          reject(new Error('Deepgram WebSocket 连接超时'));
        }
      }, 6000);

      ws.onopen = () => {
        clearTimeout(timer);
        this.callbacks.onStatus?.('Deepgram 实时字幕已就绪');
        resolve();
      };

      ws.onerror = () => {
        clearTimeout(timer);
        reject(new Error('Deepgram 连接失败，请检查 API Key 与网络'));
      };

      ws.onmessage = (event) => {
        try {
          const data = JSON.parse(event.data);
          const alt = data?.channel?.alternatives?.[0];
          const text = String(alt?.transcript || '').trim();
          if (!text) return;
          const startMs = Math.round((Number(data.start) || 0) * 1000);
          const endMs = Math.round(((Number(data.start) || 0) + (Number(data.duration) || 1.2)) * 1000);
          if (data.is_final) {
            this.callbacks.onFinal?.({ text, startMs, endMs, source: 'deepgram' });
          } else {
            this.callbacks.onInterim?.({ text, startMs });
          }
        } catch {}
      };

      ws.onclose = () => {
        if (!this.closed) {
          this.callbacks.onError?.('Deepgram 连接已关闭');
        }
      };
    });
  }

  pushPcm16(int16Samples) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN && int16Samples.length > 0) {
      this.ws.send(int16Samples.buffer.slice(int16Samples.byteOffset, int16Samples.byteOffset + int16Samples.byteLength));
    }
  }

  async stop() {
    this.closed = true;
    if (this.ws) {
      try {
        if (this.ws.readyState === WebSocket.OPEN) {
          this.ws.send(JSON.stringify({ type: 'CloseStream' }));
        }
        this.ws.close();
      } catch {}
      this.ws = null;
    }
  }
}

function int16ToBase64(int16Array) {
  const bytes = new Uint8Array(
    int16Array.buffer,
    int16Array.byteOffset,
    int16Array.byteLength,
  );
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/**
 * 3. OpenAI 兼容 /audio/transcriptions 自适应 VAD 分段识别
 *    支持：本机 GPU vLLM (Qwen3-ASR-1.7B/0.6B，含 1.4s 实时预览)、whisper.cpp、SiliconFlow、Groq、OpenAI
 */
function getAlternateLoopbackEndpoint(endpoint) {
  if (/^http:\/\/localhost(?=[:/]|$)/i.test(endpoint)) {
    return endpoint.replace(/^http:\/\/localhost/i, 'http://127.0.0.1');
  }
  if (/^http:\/\/127\.0\.0\.1(?=[:/]|$)/i.test(endpoint)) {
    return endpoint.replace(/^http:\/\/127\.0\.0\.1/i, 'http://localhost');
  }
  return null;
}

class OpenAiCompatibleVadEngine {
  constructor(config, callbacks) {
    this.endpoint = (config.endpoint || 'https://api.siliconflow.cn/v1/audio/transcriptions').trim();
    this.apiKey = (config.apiKey || '').trim();
    this.model = (config.model || 'FunAudioLLM/SenseVoiceSmall').trim();
    this.language = (config.language || 'zh').trim();
    this.prompt = buildAsrPrompt('', config.hotwords || '');
    this.callbacks = callbacks;
    this.isLocal =
      /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(?=[:/]|$)/i.test(this.endpoint);
    this.vad = new EnergyVadChunker({
      sampleRate: 16000,
      rmsThreshold: 0.01,
      adaptiveNoiseFloor: true,
      minSpeechMs: 350,
      silenceHangoverMs: 450,
      maxChunkMs: 6500,
      preRollMs: 250,
    });
    this.startTimeMs = Date.now();
    this.lastPreviewAt = 0;
    this.inFlightPreview = false;
    this.previewAbort = null;
    this.queue = Promise.resolve();
    this.closed = false;
  }

  async start() {
    if (!this.isLocal && !this.apiKey) {
      throw new Error('当前云端转录模式需要填写 API Key');
    }
    this.startTimeMs = Date.now();
    const hint = this.isLocal ? '本机 GPU 流式预览 + 自适应 VAD' : 'VAD 实时分段识别';
    this.callbacks.onStatus?.(`${hint}已开启 (${this.model})`);
  }

  pushPcm16(int16Samples) {
    if (this.closed) return;
    const elapsed = Date.now() - this.startTimeMs;
    const chunks = this.vad.push(int16Samples, elapsed);
    for (const chunk of chunks) {
      this.enqueueChunk(chunk);
    }
    if (this.isLocal && !this.inFlightPreview && elapsed - this.lastPreviewAt >= 1400) {
      const snap = this.vad.getActivePcmSnapshot();
      if (snap && snap.durationMs >= 700) {
        this.lastPreviewAt = elapsed;
        void this.runInterimPreview(snap);
      }
    }
  }

  enqueueChunk(chunk) {
    this.queue = this.queue.then(() => this.transcribeChunk(chunk)).catch((err) => {
      if (!this.closed) {
        this.callbacks.onError?.(err?.message || String(err));
      }
    });
  }

  async postTranscriptionRequest(pcm, signal) {
    const wavBuf = encodeWavFromInt16(pcm, 16000);
    const headers = {};
    if (this.apiKey) {
      headers.Authorization = `Bearer ${this.apiKey}`;
    }

    const doFetch = async (targetUrl, useLoopbackSpace = this.isLocal) => {
      const form = new FormData();
      form.append('file', new Blob([wavBuf], { type: 'audio/wav' }), 'segment.wav');
      if (this.model) form.append('model', this.model);
      if (this.language && this.language !== 'auto') form.append('language', this.language.split('-')[0]);
      form.append('temperature', '0');
      if (this.prompt) form.append('prompt', this.prompt);
      form.append('response_format', 'json');
      const init = {
        method: 'POST',
        headers,
        body: form,
        signal,
      };
      if (useLoopbackSpace) {
        init.targetAddressSpace = 'loopback';
      }
      try {
        return await fetch(targetUrl, init);
      } catch (err) {
        if (
          useLoopbackSpace &&
          err instanceof TypeError &&
          /targetAddressSpace|enum/i.test(err.message || '')
        ) {
          delete init.targetAddressSpace;
          return fetch(targetUrl, init);
        }
        throw err;
      }
    };

    let resp;
    try {
      resp = await doFetch(this.endpoint);
    } catch (err) {
      if (signal?.aborted || err?.name === 'AbortError') {
        throw err;
      }
      if (this.isLocal) {
        const altEndpoint = getAlternateLoopbackEndpoint(this.endpoint);
        try {
          if (altEndpoint) {
            resp = await doFetch(altEndpoint);
            this.endpoint = altEndpoint;
          } else {
            await new Promise((r) => setTimeout(r, 250));
            resp = await doFetch(this.endpoint);
          }
        } catch (retryErr) {
          if (signal?.aborted || retryErr?.name === 'AbortError') {
            throw retryErr;
          }
          const errMsg = retryErr?.message || String(retryErr);
          throw new Error(
            `无法连接本机接口 ${this.endpoint} (${errMsg})：请确认 vLLM/本机服务已启动、端口一致且未被系统代理拦截`,
          );
        }
      } else {
        const errMsg = err?.message || String(err);
        throw new Error(
          `无法连接接口 ${this.endpoint} (${errMsg})：请检查网络/代理、或在「设置与诊断」点击「测试连接」授予域名权限`,
        );
      }
    }

    if (!resp.ok) {
      const errBody = await resp.text().catch(() => '');
      throw new Error(`ASR HTTP ${resp.status} (${this.endpoint}): ${errBody.slice(0, 120)}`);
    }

    const data = await resp.json();
    return String(data?.text || '').trim();
  }

  async runInterimPreview(snap) {
    if (this.closed || this.inFlightPreview) return;
    this.inFlightPreview = true;
    const controller = new AbortController();
    this.previewAbort = controller;
    try {
      const text = await this.postTranscriptionRequest(snap.pcm, controller.signal);
      if (!this.closed && text && this.vad.inSpeech) {
        this.callbacks.onInterim?.({ text, startMs: snap.startMs });
      }
    } catch {
      // ignore transient preview errors or aborts
    } finally {
      if (this.previewAbort === controller) {
        this.previewAbort = null;
      }
      this.inFlightPreview = false;
    }
  }

  async transcribeChunk(chunk) {
    if (this.closed) return;
    this.previewAbort?.abort();
    if (!this.isLocal) {
      this.callbacks.onInterim?.({ text: '识别中...', startMs: chunk.startMs });
    }
    const rawText = await this.postTranscriptionRequest(chunk.pcm);
    const text = cleanAsrText(rawText, chunk.endMs - chunk.startMs, this.prompt);
    if (text) {
      this.callbacks.onFinal?.({
        text,
        startMs: chunk.startMs,
        endMs: chunk.endMs,
        source: 'vad-http',
      });
    } else {
      this.callbacks.onInterim?.({ text: '', startMs: chunk.endMs });
    }
  }

  async stop() {
    this.previewAbort?.abort();
    const flushed = this.vad.flush(Date.now() - this.startTimeMs);
    if (flushed) {
      this.enqueueChunk(flushed);
    }
    this.closed = true;
    await this.queue.catch(() => {});
  }
}

/**
 * 4. 阿里云百炼 Qwen3-ASR Realtime (300ms 真流式 WebSocket)
 */
class DashScopeQwenRealtimeEngine {
  constructor(config, callbacks) {
    this.model = (config.model || 'qwen3-asr-flash-realtime').trim();
    this.endpoint = this.buildWsUrl(config.endpoint, this.model);
    this.language = (config.language || 'zh-CN').trim();
    this.callbacks = callbacks;
    this.ws = null;
    this.closed = false;
    this.startTimeMs = Date.now();
    this.segmentStartMs = 0;
    this.lastPreview = '';
    this.pcmBuffer = [];
    this.pcmBufferLen = 0;
    this.eventSeq = 1;
  }

  buildWsUrl(rawEndpoint, model) {
    const fallback = 'wss://dashscope.aliyuncs.com/api-ws/v1/realtime';
    const base = (rawEndpoint && rawEndpoint.startsWith('ws')) ? rawEndpoint.trim() : fallback;
    try {
      const u = new URL(base);
      u.searchParams.set('model', model || 'qwen3-asr-flash-realtime');
      return u.toString();
    } catch {
      return `${fallback}?model=${encodeURIComponent(model || 'qwen3-asr-flash-realtime')}`;
    }
  }

  nextEventId() {
    return `evt_${Date.now()}_${this.eventSeq++}`;
  }

  sendSessionUpdate() {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const langCode =
      this.language && this.language !== 'auto'
        ? this.language.split('-')[0].toLowerCase()
        : '';
    this.ws.send(JSON.stringify({
      event_id: this.nextEventId(),
      type: 'session.update',
      session: {
        input_audio_format: 'pcm',
        sample_rate: 16000,
        input_audio_transcription: langCode ? { language: langCode } : {},
        turn_detection: {
          type: 'server_vad',
          threshold: 0.2,
          silence_duration_ms: 400,
        },
      },
    }));
  }

  async start() {
    this.startTimeMs = Date.now();
    this.segmentStartMs = 0;
    this.callbacks.onStatus?.(`正在连接阿里云百炼 ${this.model} 实时流...`);

    await new Promise((resolve, reject) => {
      const ws = new WebSocket(this.endpoint);
      this.ws = ws;

      const timer = setTimeout(() => {
        if (ws.readyState !== WebSocket.OPEN) {
          ws.close();
          reject(new Error('连接阿里云百炼 Realtime WebSocket 超时'));
        }
      }, 6500);

      ws.onopen = () => {
        clearTimeout(timer);
        this.sendSessionUpdate();
        this.callbacks.onStatus?.(`Qwen3-ASR Realtime 实时字幕已就绪 (${this.model})`);
        resolve();
      };

      ws.onerror = () => {
        clearTimeout(timer);
        reject(new Error('阿里云百炼 WebSocket 连接失败，请检查 API Key 与网络'));
      };

      ws.onmessage = (event) => {
        try {
          const data = JSON.parse(event.data);
          const evType = data?.type || '';
          if (evType === 'error') {
            const msg = data?.error?.message || data?.message || '服务端返回错误';
            this.callbacks.onError?.(msg);
            return;
          }
          if (
            evType === 'conversation.item.input_audio_transcription.text' ||
            evType === 'conversation.item.input_audio_transcription.delta'
          ) {
            const combined = `${data.text || ''}${data.stash || ''}` || data.delta || '';
            const preview = String(combined).trim();
            if (preview) {
              this.lastPreview = preview;
              this.callbacks.onInterim?.({ text: preview, startMs: this.segmentStartMs });
            }
          } else if (evType === 'conversation.item.input_audio_transcription.completed') {
            const nowMs = Date.now() - this.startTimeMs;
            const text = String(data.transcript || this.lastPreview || '').trim();
            if (text) {
              this.callbacks.onFinal?.({
                text,
                startMs: this.segmentStartMs,
                endMs: Math.max(this.segmentStartMs, nowMs),
                source: 'qwen3-asr-realtime',
              });
            }
            this.lastPreview = '';
            this.segmentStartMs = nowMs;
          }
        } catch {}
      };

      ws.onclose = () => {
        if (!this.closed) {
          this.callbacks.onError?.('阿里云百炼实时连接已断开');
        }
      };
    });
  }

  flushPcmBuffer(force = false) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    if (this.pcmBufferLen === 0) return;
    if (!force && this.pcmBufferLen < 1600) return;

    const merged = new Int16Array(this.pcmBufferLen);
    let offset = 0;
    for (const part of this.pcmBuffer) {
      merged.set(part, offset);
      offset += part.length;
    }
    this.pcmBuffer = [];
    this.pcmBufferLen = 0;

    this.ws.send(JSON.stringify({
      event_id: this.nextEventId(),
      type: 'input_audio_buffer.append',
      audio: int16ToBase64(merged),
    }));
  }

  pushPcm16(int16Samples) {
    if (this.closed || !int16Samples || int16Samples.length === 0) return;
    this.pcmBuffer.push(int16Samples);
    this.pcmBufferLen += int16Samples.length;
    if (this.pcmBufferLen >= 1600) {
      this.flushPcmBuffer(false);
    }
  }

  async stop() {
    this.closed = true;
    try {
      this.flushPcmBuffer(true);
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify({ event_id: this.nextEventId(), type: 'session.finish' }));
      }
      this.ws?.close();
    } catch {}
    this.ws = null;
  }
}

/**
 * 4. 浏览器内纯离线 WASM / WebGPU 运行时 (Transformers.js + Whisper)
 */
class OfflineWasmEngine {
  constructor(config, callbacks) {
    this.config = config;
    this.callbacks = callbacks;
    this.runtime = null;
  }

  async start() {
    let loaderMod;
    try {
      loaderMod = await import(chrome.runtime.getURL('vendor/asr-runtime/loader.js'));
    } catch (err) {
      throw new Error(
        `尚未部署浏览器端离线运行时 (vendor/asr-runtime/loader.js): ${err?.message || '加载失败'}`,
      );
    }
    this.callbacks.onStatus?.('正在准备浏览器离线语音模型...');
    this.runtime = await loaderMod.createOfflineRecognizer(this.config, this.callbacks);
  }

  pushPcm16(int16Samples) {
    this.runtime?.pushPcm16(int16Samples);
  }

  async stop() {
    if (this.runtime?.dispose) {
      await this.runtime.dispose();
    }
    this.runtime = null;
  }
}

/**
 * 5. 浏览器真·流式离线 WASM 运行时 (Sherpa-ONNX OnlineRecognizer, ~300ms 逐字上屏)
 */
class SherpaWasmStreamingEngine {
  constructor(config, callbacks) {
    this.config = config;
    this.callbacks = callbacks;
    this.runtime = null;
  }

  async start() {
    let sherpaMod;
    try {
      sherpaMod = await import(chrome.runtime.getURL('vendor/sherpa-runtime/sherpa-loader.js'));
    } catch (err) {
      throw new Error(
        `尚未部署 Sherpa-ONNX 流式运行时 (vendor/sherpa-runtime/sherpa-loader.js): ${err?.message || '加载失败'}`,
      );
    }
    this.callbacks.onStatus?.('正在准备 Sherpa-ONNX 流式离线模型...');
    this.runtime = await sherpaMod.createSherpaStreamingRecognizer(this.config, this.callbacks);
  }

  pushPcm16(int16Samples) {
    this.runtime?.pushPcm16(int16Samples);
  }

  async stop() {
    if (this.runtime?.dispose) {
      await this.runtime.dispose();
    }
    this.runtime = null;
  }
}

export function createAsrEngine(config, callbacks) {
  const mode = config?.mode || 'sherpa-wasm';
  switch (mode) {
    case 'sherpa-wasm':
      return new SherpaWasmStreamingEngine(config, callbacks);
    case 'dashscope-qwen-realtime':
      return new DashScopeQwenRealtimeEngine(config, callbacks);
    case 'local-ws':
      return new LocalWsEngine(config, callbacks);
    case 'deepgram-ws':
      return new DeepgramWsEngine(config, callbacks);
    case 'openai-compatible':
      return new OpenAiCompatibleVadEngine(config, callbacks);
    case 'offline-wasm':
      return new OfflineWasmEngine(config, callbacks);
    default:
      throw new Error(`未知 ASR 引擎模式: ${mode}`);
  }
}
