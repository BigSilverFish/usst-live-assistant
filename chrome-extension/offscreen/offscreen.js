import { downsampleFloat32ToInt16 } from '../vendor/usst-live-core/audio/pcm-vad.js';
import {
  clearOfflineModelCache,
  createAsrEngine,
  getOfflineModelCacheStatus,
  preloadOfflineAsrModel,
} from './asr-engines.js';

let activeAsrSession = null;
let activeRecorderSession = null;
const activeBlobUrls = new Set();

function sendAsrEvent(payload) {
  chrome.runtime
    .sendMessage({
      type: 'OFFSCREEN_ASR_EVENT',
      ...payload,
    })
    .catch(() => {});
}

function sendModelProgress(payload) {
  chrome.runtime
    .sendMessage({
      type: 'OFFSCREEN_MODEL_PROGRESS',
      ...payload,
    })
    .catch(() => {});
}

async function stopAsrSession() {
  const session = activeAsrSession;
  activeAsrSession = null;
  if (!session) return;

  try {
    session.workletNode?.disconnect();
  } catch {}
  try {
    session.scriptNode?.disconnect();
  } catch {}
  try {
    session.sourceNode?.disconnect();
  } catch {}
  try {
    if (session.audioCtx && session.audioCtx.state !== 'closed') {
      await session.audioCtx.close();
    }
  } catch {}
  try {
    session.mediaStream?.getTracks().forEach((t) => t.stop());
  } catch {}
  try {
    await session.engine?.stop();
  } catch {}
}

function base64ToInt16(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return new Int16Array(bytes.buffer);
}

function createAsrCallbacks(tabId) {
  let latestFinalText = '';
  return {
    onProgress(info) {
      sendModelProgress({ tabId, ...info });
    },
    onStatus(status) {
      sendAsrEvent({
        tabId,
        kind: 'status',
        status,
        overlayFinalText: latestFinalText,
        interimText: '',
      });
    },
    onInterim({ text, startMs }) {
      sendAsrEvent({
        tabId,
        kind: 'interim',
        interimText: text,
        startMs,
        overlayFinalText: latestFinalText,
        status: '',
      });
    },
    onFinal({ text, startMs, endMs, source }) {
      latestFinalText = text;
      sendAsrEvent({
        tabId,
        kind: 'final',
        text,
        startMs,
        endMs,
        source,
        overlayFinalText: latestFinalText,
        interimText: '',
        status: '',
      });
    },
    onError(error) {
      sendAsrEvent({
        tabId,
        kind: 'error',
        error,
        overlayFinalText: latestFinalText,
        interimText: '',
        status: `识别异常: ${error}`,
      });
    },
  };
}

async function acquireCapturedMediaStream({ streamId, audioOnly = false }) {
  // Chromium tabCapture requires mandatory constraints on both audio and video
  // when exchanging a tab capture streamId inside an offscreen document;
  // passing `video: false` triggers `AbortError: Error starting tab capture`.
  const videoConstraint = {
    mandatory: {
      chromeMediaSource: 'tab',
      chromeMediaSourceId: streamId,
    },
  };
  if (audioOnly) {
    videoConstraint.mandatory.maxWidth = 1;
    videoConstraint.mandatory.maxHeight = 1;
  }
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      mandatory: {
        chromeMediaSource: 'tab',
        chromeMediaSourceId: streamId,
      },
    },
    video: videoConstraint,
  });
  if (audioOnly) {
    stream.getVideoTracks().forEach((track) => {
      try { track.stop(); } catch {}
      try { stream.removeTrack(track); } catch {}
    });
    if (stream.getAudioTracks().length === 0) {
      stream.getTracks().forEach((track) => {
        try { track.stop(); } catch {}
      });
      throw new Error('标签页捕获未包含音频轨');
    }
  }
  return stream;
}

async function startExternalAsrSession({ tabId, config }) {
  await stopAsrSession();
  const engine = createAsrEngine(config, createAsrCallbacks(tabId));
  await engine.start();
  activeAsrSession = {
    tabId,
    engine,
    external: true,
  };
}

async function startAsrSession({ streamId, tabId, config }) {
  await stopAsrSession();

  const mediaStream = await acquireCapturedMediaStream({
    streamId,
    audioOnly: true,
  });

  let audioCtx = null;
  let sourceNode = null;
  let workletNode = null;
  let scriptNode = null;
  let engine = null;

  try {
    audioCtx = new AudioContext();
    if (audioCtx.state === 'suspended') {
      await audioCtx.resume();
    }

    sourceNode = audioCtx.createMediaStreamSource(mediaStream);
    // tabCapture 会接管标签页音频输出，必须回接到 destination 以免静音
    sourceNode.connect(audioCtx.destination);

    engine = createAsrEngine(config, createAsrCallbacks(tabId));
    await engine.start();

    const inputRate = audioCtx.sampleRate || 48000;
    try {
      await audioCtx.audioWorklet.addModule(chrome.runtime.getURL('offscreen/pcm-worklet.js'));
      workletNode = new AudioWorkletNode(audioCtx, 'pcm-capture-processor');
      workletNode.port.onmessage = (event) => {
        if (!activeAsrSession || activeAsrSession.engine !== engine) return;
        const floatChunk = event.data;
        if (!floatChunk || !floatChunk.length) return;
        const pcm16 = downsampleFloat32ToInt16(floatChunk, inputRate, 16000);
        engine.pushPcm16(pcm16);
      };
      sourceNode.connect(workletNode);
    } catch {
      scriptNode = audioCtx.createScriptProcessor(4096, 1, 1);
      scriptNode.onaudioprocess = (e) => {
        if (!activeAsrSession || activeAsrSession.engine !== engine) return;
        const ch0 = e.inputBuffer.getChannelData(0);
        const pcm16 = downsampleFloat32ToInt16(ch0, inputRate, 16000);
        engine.pushPcm16(pcm16);
      };
      sourceNode.connect(scriptNode);
      scriptNode.connect(audioCtx.destination);
    }

    const currentSession = {
      tabId,
      mediaStream,
      audioCtx,
      sourceNode,
      workletNode,
      scriptNode,
      engine,
    };
    activeAsrSession = currentSession;

    const primaryAudioTrack = mediaStream.getAudioTracks()[0];
    primaryAudioTrack?.addEventListener('ended', () => {
      if (activeAsrSession !== currentSession) return;
      void stopAsrSession();
      chrome.runtime.sendMessage({ type: 'OFFSCREEN_ASR_ENDED', tabId }).catch(() => {});
    }, { once: true });
  } catch (err) {
    try { workletNode?.disconnect(); } catch {}
    try { scriptNode?.disconnect(); } catch {}
    try { sourceNode?.disconnect(); } catch {}
    try { if (audioCtx && audioCtx.state !== 'closed') await audioCtx.close(); } catch {}
    try { mediaStream.getTracks().forEach((t) => t.stop()); } catch {}
    try { await engine?.stop(); } catch {}
    throw err;
  }
}

function pickRecorderMimeType(audioOnly) {
  const candidates = audioOnly
    ? ['audio/webm;codecs=opus', 'audio/webm']
    : ['video/mp4;codecs=avc1,mp4a.40.2', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'];
  for (const mime of candidates) {
    if (MediaRecorder.isTypeSupported(mime)) return mime;
  }
  return '';
}

async function stopRecordingSession() {
  const session = activeRecorderSession;
  if (!session) return;
  activeRecorderSession = null;

  await new Promise((resolve) => {
    const rec = session.recorder;
    if (!rec || rec.state === 'inactive') {
      resolve();
      return;
    }
    rec.addEventListener('stop', () => resolve(), { once: true });
    rec.stop();
  });

  try {
    if (session.audioCtx && session.audioCtx.state !== 'closed') {
      await session.audioCtx.close();
    }
  } catch {}
  try {
    session.mediaStream?.getTracks().forEach((t) => t.stop());
  } catch {}
}

async function startRecordingSession({ streamId, audioOnly, filenameBase }) {
  await stopRecordingSession();

  const mediaStream = await acquireCapturedMediaStream({
    streamId,
    audioOnly: Boolean(audioOnly),
  });

  let audioCtx = null;
  let sourceNode = null;
  try {
    audioCtx = new AudioContext();
    if (audioCtx.state === 'suspended') await audioCtx.resume();
    sourceNode = audioCtx.createMediaStreamSource(mediaStream);
    sourceNode.connect(audioCtx.destination);

    const mimeType = pickRecorderMimeType(audioOnly);
    const recorder = mimeType ? new MediaRecorder(mediaStream, { mimeType }) : new MediaRecorder(mediaStream);
    const chunks = [];

    recorder.ondataavailable = (event) => {
      if (event.data && event.data.size > 0) {
        chunks.push(event.data);
      }
    };

    recorder.onstop = async () => {
      const type = recorder.mimeType || (audioOnly ? 'audio/webm' : 'video/webm');
      const ext = type.includes('mp4') ? 'mp4' : 'webm';
      const blob = new Blob(chunks, { type });
      const url = URL.createObjectURL(blob);
      activeBlobUrls.add(url);

      await chrome.runtime.sendMessage({
        type: 'OFFSCREEN_SAVE_BLOB',
        url,
        filename: `${filenameBase || 'usst_recording'}.${ext}`,
        saveAs: true,
      });
    };

    recorder.start(1000);
    activeRecorderSession = {
      mediaStream,
      audioCtx,
      sourceNode,
      recorder,
    };
  } catch (err) {
    try { sourceNode?.disconnect(); } catch {}
    try { if (audioCtx && audioCtx.state !== 'closed') await audioCtx.close(); } catch {}
    try { mediaStream.getTracks().forEach((t) => t.stop()); } catch {}
    throw err;
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    try {
      const type = message?.type;
      if (type === 'OFFSCREEN_START_ASR') {
        await startAsrSession(message);
        sendResponse({ ok: true });
        return;
      }
      if (type === 'OFFSCREEN_START_EXTERNAL_ASR') {
        await startExternalAsrSession(message);
        sendResponse({ ok: true });
        return;
      }
      if (type === 'OFFSCREEN_PUSH_PCM') {
        if (activeAsrSession?.engine && message.pcmBase64) {
          activeAsrSession.engine.pushPcm16(base64ToInt16(message.pcmBase64));
        }
        sendResponse({ ok: true });
        return;
      }
      if (type === 'OFFSCREEN_STOP_ASR') {
        await stopAsrSession();
        sendResponse({ ok: true });
        return;
      }
      if (type === 'OFFSCREEN_START_RECORDING') {
        await startRecordingSession(message);
        sendResponse({ ok: true });
        return;
      }
      if (type === 'OFFSCREEN_STOP_RECORDING') {
        await stopRecordingSession();
        sendResponse({ ok: true });
        return;
      }
      if (type === 'OFFSCREEN_REVOKE_BLOB') {
        if (message.url && activeBlobUrls.has(message.url)) {
          URL.revokeObjectURL(message.url);
          activeBlobUrls.delete(message.url);
        }
        sendResponse({ ok: true });
        return;
      }
      if (type === 'OFFSCREEN_PRELOAD_MODEL') {
        const loaded = await preloadOfflineAsrModel(message.config || {}, {
          onProgress(info) {
            sendModelProgress({ ...info });
          },
          onStatus(status) {
            sendModelProgress({ status: 'status', message: status });
          },
        });
        sendResponse({ ok: true, model: loaded.model, device: loaded.device });
        return;
      }
      if (type === 'OFFSCREEN_GET_CACHE_STATUS') {
        const status = await getOfflineModelCacheStatus();
        sendResponse({ ok: true, status });
        return;
      }
      if (type === 'OFFSCREEN_CLEAR_CACHE') {
        const cleared = await clearOfflineModelCache();
        sendResponse({ ok: true, cleared });
        return;
      }
    } catch (err) {
      sendResponse({ ok: false, error: err?.message || String(err) });
    }
  })();
  return true;
});
