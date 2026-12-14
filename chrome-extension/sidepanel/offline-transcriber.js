import {
  downsampleFloat32ToInt16,
  encodeWavFromInt16,
  segmentOfflinePcm16,
} from '../vendor/usst-live-core/audio/pcm-vad.js';
import {
  extractAudioM4aFromFile,
  extractAudioM4aFromUrl,
} from '../vendor/usst-live-core/media/mp4-audio-extractor.js';
import {
  getTargetAddressSpace,
  isLocalOrLanUrl,
  isLoopbackUrl,
} from '../vendor/usst-live-core/protocol/live-constants.js';
import {
  buildAsrPrompt,
  cleanAsrText,
} from '../vendor/usst-live-core/subtitle/transcript-sanitizer.js';

const MAX_MEDIA_BYTES = 1.2 * 1024 * 1024 * 1024; // 1.2 GB

function getAlternateLoopbackEndpoint(endpoint) {
  if (/^http:\/\/localhost(?=[:/]|$)/i.test(endpoint)) {
    return endpoint.replace(/^http:\/\/localhost/i, 'http://127.0.0.1');
  }
  if (/^http:\/\/127\.0\.0\.1(?=[:/]|$)/i.test(endpoint)) {
    return endpoint.replace(/^http:\/\/127\.0\.0\.1/i, 'http://localhost');
  }
  return null;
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

function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw new DOMException('已取消生成对齐字幕', 'AbortError');
  }
}

async function fetchMediaBufferWithProgress({ url, signal, onProgress }) {
  const resp = await fetch(url, { credentials: 'include', signal });
  if (!resp.ok) {
    throw new Error(`拉取媒体失败 (HTTP ${resp.status})`);
  }

  const total = Number(resp.headers.get('content-length') || 0);
  if (total > MAX_MEDIA_BYTES) {
    throw new Error('媒体文件超过 1.2 GB 浏览器内存解码上限，请改用分段视频或本机切音轨');
  }

  if (!resp.body || typeof resp.body.getReader !== 'function') {
    const buf = await resp.arrayBuffer();
    if (buf.byteLength > MAX_MEDIA_BYTES) {
      throw new Error('媒体文件超过 1.2 GB 浏览器内存解码上限');
    }
    return buf;
  }

  const reader = resp.body.getReader();
  const chunks = [];
  let loaded = 0;
  while (true) {
    throwIfAborted(signal);
    const { value, done } = await reader.read();
    if (done) break;
    if (value && value.byteLength > 0) {
      loaded += value.byteLength;
      if (loaded > MAX_MEDIA_BYTES) {
        try { await reader.cancel(); } catch {}
        throw new Error('媒体文件超过 1.2 GB 浏览器内存解码上限');
      }
      chunks.push(value);
      const percent = total > 0 ? Math.min(99, Math.round((loaded / total) * 100)) : null;
      onProgress?.({
        stage: 'download',
        loaded,
        total,
        percent,
        message: total > 0 ? `正在下载媒体流 (${percent}%)...` : `正在下载媒体流 (${(loaded / (1024 * 1024)).toFixed(1)} MB)...`,
      });
    }
  }

  return concatUint8Arrays(chunks, loaded).buffer;
}

async function decodeTo16kMonoInt16(rawBuffer) {
  let audioCtx = null;
  let audioBuf = null;
  try {
    audioCtx = new AudioContext({ sampleRate: 16000 });
    audioBuf = await audioCtx.decodeAudioData(rawBuffer);
  } catch (err) {
    throw new Error(
      `无法解码视频音轨（可能该机位无音频或编码不受支持）: ${err?.message || String(err)}`,
    );
  } finally {
    if (audioCtx && audioCtx.state !== 'closed') {
      await audioCtx.close().catch(() => {});
    }
  }

  const durationMs = Math.round((audioBuf.duration || 0) * 1000);
  const sampleCount = audioBuf.length;
  const numChannels = audioBuf.numberOfChannels || 1;
  const sampleRate = audioBuf.sampleRate || 16000;

  let monoFloat;
  if (numChannels <= 1) {
    monoFloat = audioBuf.getChannelData(0);
  } else {
    monoFloat = new Float32Array(sampleCount);
    for (let ch = 0; ch < numChannels; ch++) {
      const chData = audioBuf.getChannelData(ch);
      for (let i = 0; i < sampleCount; i++) {
        monoFloat[i] += chData[i];
      }
    }
    const inv = 1 / numChannels;
    for (let i = 0; i < sampleCount; i++) {
      monoFloat[i] *= inv;
    }
  }

  const pcm16 = downsampleFloat32ToInt16(monoFloat, sampleRate, 16000);
  monoFloat = null;
  audioBuf = null;
  return { pcm16, durationMs };
}

async function postSegmentOpenAiCompatible(segPcm, state, signal) {
  const wavBuf = encodeWavFromInt16(segPcm, 16000);
  const headers = state.apiKey ? { Authorization: `Bearer ${state.apiKey}` } : {};

  const doFetchOnce = async (targetUrl) => {
    const form = new FormData();
    form.append('file', new Blob([wavBuf], { type: 'audio/wav' }), 'segment.wav');
    if (state.model) form.append('model', state.model);
    if (state.language && state.language !== 'auto') {
      form.append('language', state.language.split('-')[0]);
    }
    form.append('temperature', '0');
    if (state.prompt) {
      form.append('prompt', state.prompt);
    }
    form.append('response_format', 'json');

    const addrSpace = getTargetAddressSpace(targetUrl);
    const init = {
      method: 'POST',
      headers,
      body: form,
      signal,
    };
    if (addrSpace) {
      init.targetAddressSpace = addrSpace;
    }

    try {
      return await fetch(targetUrl, init);
    } catch (err) {
      if (
        addrSpace &&
        err instanceof TypeError &&
        /targetAddressSpace|enum/i.test(err.message || '')
      ) {
        delete init.targetAddressSpace;
        return fetch(targetUrl, init);
      }
      throw err;
    }
  };

  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    throwIfAborted(signal);
    try {
      const useLoopback = isLoopbackUrl(state.endpoint);
      let resp;
      try {
        resp = await doFetchOnce(state.endpoint);
      } catch (err) {
        if (signal?.aborted || err?.name === 'AbortError') throw err;
        if (useLoopback && err instanceof TypeError) {
          const alt = getAlternateLoopbackEndpoint(state.endpoint);
          if (alt) {
            resp = await doFetchOnce(alt);
            state.endpoint = alt;
          } else {
            throw err;
          }
        } else {
          throw err;
        }
      }

      if (resp.status === 429 || resp.status >= 500) {
        const body = await resp.text().catch(() => '');
        throw new Error(`ASR HTTP ${resp.status}: ${body.slice(0, 120)}`);
      }
      if (!resp.ok) {
        const body = await resp.text().catch(() => '');
        const fatal = new Error(`ASR HTTP ${resp.status} (${state.endpoint}): ${body.slice(0, 120)}`);
        fatal.noRetry = true;
        throw fatal;
      }

      const data = await resp.json();
      return String(data?.text || '').trim();
    } catch (err) {
      if (signal?.aborted || err?.name === 'AbortError' || err?.noRetry) {
        throw err;
      }
      lastErr = err;
      if (attempt < 2) {
        await new Promise((r) => setTimeout(r, 350 * (attempt + 1)));
      }
    }
  }

  const msg = lastErr?.message || String(lastErr || '未知网络错误');
  if (isLocalOrLanUrl(state.endpoint)) {
    throw new Error(`无法连接本机/局域网接口 ${state.endpoint} (${msg})：请确认 vLLM/ASR 服务已启动且端口已放行`);
  }
  throw new Error(`请求识别接口失败 ${state.endpoint} (${msg})`);
}

async function transcribeWithOpenAiPool({ segments, config, courseTitle = '', signal, onProgress, onCue }) {
  const endpoint = String(config.endpoint || 'http://127.0.0.1:8000/v1/audio/transcriptions').trim();
  const apiKey = String(config.apiKey || '').trim();
  const isLocal = isLocalOrLanUrl(endpoint);
  if (!isLocal && !apiKey) {
    throw new Error('当前云端 ASR 模式需要填写 API Key');
  }

  const sharedState = {
    endpoint,
    apiKey,
    model: String(config.model || 'Qwen/Qwen3-ASR-1.7B').trim(),
    language: String(config.language || 'zh-CN').trim(),
    prompt: buildAsrPrompt(courseTitle, config.hotwords || ''),
  };

  const cues = [];
  const total = segments.length;
  const concurrency = Math.min(total, isLocal ? 3 : 2);
  let nextIdx = 0;
  let completed = 0;
  const startedAt = Date.now();
  let fatalError = null;

  async function worker() {
    while (true) {
      if (fatalError || signal?.aborted) return;
      const idx = nextIdx++;
      if (idx >= total) return;

      const seg = segments[idx];
      try {
        const rawText = await postSegmentOpenAiCompatible(seg.pcm, sharedState, signal);
        const text = cleanAsrText(rawText, seg.endMs - seg.startMs, sharedState.prompt);
        completed++;
        if (text) {
          const cue = {
            id: idx + 1,
            startMs: seg.startMs,
            endMs: seg.endMs,
            text,
            isFinal: true,
            source: 'offline-mp4',
          };
          cues.push(cue);
          onCue?.(cue);
        }
        const elapsedSec = Math.max(0.1, (Date.now() - startedAt) / 1000);
        const remaining = total - completed;
        const etaSec = Math.round((elapsedSec / completed) * remaining);
        const percent = Math.round((completed / total) * 100);
        onProgress?.({
          stage: 'transcribe',
          completed,
          total,
          etaSec,
          percent,
          message: `正在识别 (${completed}/${total} 段 · ${percent}% · 预计剩余 ${etaSec}s)...`,
        });
      } catch (err) {
        if (signal?.aborted || err?.name === 'AbortError') return;
        fatalError = err;
        return;
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  if (fatalError && cues.length === 0) {
    throw fatalError;
  }
  return { cues, partialError: fatalError };
}

/**
 * 一键对点播 MP4 URL 或本地媒体文件执行精确采样时间轴对齐的离线字幕生成
 */
export async function transcribeMediaToAlignedCues({
  url,
  file,
  courseTitle = '',
  config = {},
  signal,
  onProgress,
  onCue,
}) {
  const mode = config.mode || 'openai-compatible';
  if (mode !== 'openai-compatible') {
    throw new Error(
      '离线 MP4 对齐字幕需要「OpenAI 兼容 HTTP 接口」模式（本机/局域网 vLLM Qwen3-ASR、whisper.cpp、硅基流动、Groq 或 OpenAI），请先在「设置与诊断」切换',
    );
  }

  throwIfAborted(signal);
  let rawBuffer = null;
  let demuxInfo = null;

  if (file) {
    const looksLikeMp4 =
      /\.(mp4|m4v|mov|m4a)$/i.test(file.name || '') ||
      (file.type && (file.type.includes('mp4') || file.type.includes('quicktime')));
    if (looksLikeMp4 || !/\.(mp3|wav|ogg|webm|flac|aac)$/i.test(file.name || '')) {
      try {
        onProgress?.({ stage: 'demux', percent: null, message: `正在从本地文件分离 MP4 音轨 (${file.name})...` });
        demuxInfo = await extractAudioM4aFromFile(file, { signal, onProgress });
      } catch (err) {
        if (err?.name === 'AbortError' || signal?.aborted) throw err;
        demuxInfo = null;
      }
    }

    if (demuxInfo?.m4aBytes) {
      rawBuffer = demuxInfo.m4aBytes.buffer;
      const audioMb = (demuxInfo.audioBytes / (1024 * 1024)).toFixed(1);
      const srcMb = (demuxInfo.sourceBytes / (1024 * 1024)).toFixed(1);
      const dlMb = ((demuxInfo.downloadedBytes || 0) / (1024 * 1024)).toFixed(1);
      const skippedMb = Math.max(0, (demuxInfo.sourceBytes - demuxInfo.audioBytes) / (1024 * 1024)).toFixed(1);
      const savedMsg =
        demuxInfo.strategy === 'range-multi' || demuxInfo.strategy === 'range-sparse'
          ? `音轨分离完成（纯音频 ${audioMb} MB，仅下载 ${dlMb} MB / 原视频 ${srcMb} MB），正在解码...`
          : `音轨分离完成（${audioMb} MB 纯音频，已跳过 ${skippedMb} MB 视频画面），正在解码...`;
      onProgress?.({
        stage: 'decode',
        percent: null,
        message: savedMsg,
      });
    } else {
      if (file.size > MAX_MEDIA_BYTES) {
        throw new Error('所选本地文件超过 1.2 GB 上限');
      }
      onProgress?.({ stage: 'download', loaded: file.size, total: file.size, percent: 100, message: `正在读取本地文件 ${file.name}...` });
      rawBuffer = await file.arrayBuffer();
    }
  } else if (url) {
    const cleanUrl = String(url || '').split('#')[0].split('?')[0];
    const shouldTryMp4Demux = !/\.(mp3|wav|ogg|webm|flac|aac|m3u8|flv)$/i.test(cleanUrl);
    if (shouldTryMp4Demux) {
      try {
        demuxInfo = await extractAudioM4aFromUrl(url, { signal, onProgress });
      } catch (err) {
        if (err?.name === 'AbortError' || signal?.aborted) throw err;
        demuxInfo = null;
      }
    }

    if (demuxInfo?.m4aBytes) {
      rawBuffer = demuxInfo.m4aBytes.buffer;
      const audioMb = (demuxInfo.audioBytes / (1024 * 1024)).toFixed(1);
      const srcMb = (demuxInfo.sourceBytes / (1024 * 1024)).toFixed(1);
      const dlMb = ((demuxInfo.downloadedBytes || 0) / (1024 * 1024)).toFixed(1);
      const skippedMb = Math.max(0, (demuxInfo.sourceBytes - demuxInfo.audioBytes) / (1024 * 1024)).toFixed(1);
      const savedMsg =
        demuxInfo.strategy === 'range-multi' || demuxInfo.strategy === 'range-sparse'
          ? `音轨分离完成（纯音频 ${audioMb} MB，仅下载 ${dlMb} MB / 原视频 ${srcMb} MB），正在解码...`
          : `音轨分离完成（${audioMb} MB 纯音频，已跳过 ${skippedMb} MB 视频画面），正在解码...`;
      onProgress?.({
        stage: 'decode',
        percent: null,
        message: savedMsg,
      });
    } else {
      onProgress?.({ stage: 'download', loaded: 0, total: 0, percent: null, message: '正在连接并拉取媒体流...' });
      rawBuffer = await fetchMediaBufferWithProgress({ url, signal, onProgress });
    }
  } else {
    throw new Error('缺少视频地址或本地媒体文件');
  }

  throwIfAborted(signal);
  if (!demuxInfo) {
    onProgress?.({ stage: 'decode', message: '正在解码并提取 16kHz 音轨...', percent: null });
  }
  demuxInfo = null;
  const { pcm16, durationMs } = await decodeTo16kMonoInt16(rawBuffer);
  rawBuffer = null; // 立即释放原始视频/音频缓冲

  throwIfAborted(signal);
  const segments = segmentOfflinePcm16(pcm16, { sampleRate: 16000, maxSegmentMs: 12000 });
  if (segments.length === 0) {
    throw new Error('未在音轨中检测到有效语音段落');
  }

  onProgress?.({
    stage: 'segment',
    segmentCount: segments.length,
    durationMs,
    percent: 0,
    message: `已完成智能分句：共 ${segments.length} 个语音段（时长 ${Math.round(durationMs / 1000)} 秒），准备识别...`,
  });

  const { cues, partialError } = await transcribeWithOpenAiPool({
    segments,
    config,
    courseTitle,
    signal,
    onProgress,
    onCue,
  });

  const sortedCues = cues
    .slice()
    .sort((a, b) => a.startMs - b.startMs)
    .map((c, idx) => ({ ...c, id: idx + 1 }));

  if (partialError && sortedCues.length === 0) {
    throw partialError;
  }

  return {
    cues: sortedCues,
    durationMs,
    segmentCount: segments.length,
    partialError,
    aborted: Boolean(signal?.aborted),
  };
}
