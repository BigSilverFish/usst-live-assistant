import { downsampleFloat32ToInt16 } from '../vendor/usst-live-core/audio/pcm-vad.js';
import { sanitizeFilename } from '../vendor/usst-live-core/protocol/live-constants.js';
import {
  exportToMarkdown,
  exportToSrt,
  exportToTxt,
  exportToVtt,
  formatClockTime,
} from '../vendor/usst-live-core/subtitle/exporters.js';
import { TranscriptStore } from '../vendor/usst-live-core/subtitle/transcript-store.js';
import { generateLectureNotesWithLlm } from '../vendor/usst-live-core/subtitle/lecture-notes-generator.js';
import {
  LLM_PRESETS,
  fetchLlmModels,
  normalizeChatCompletionsEndpoint,
  polishCuesWithLlm,
  testLlmConnection,
} from '../vendor/usst-live-core/subtitle/transcript-polisher.js';
import {
  exportDirectMedia,
  exportHlsStream,
  recordLiveFlvStream,
} from './exporter.js';
import { transcribeMediaToAlignedCues } from './offline-transcriber.js';
import { extractAudioM4aFromUrl } from '../vendor/usst-live-core/media/mp4-audio-extractor.js';

const ASR_SETTINGS_KEY = 'usstAsrSettings';
const LLM_SETTINGS_KEY = 'usst_live_llm_settings_v1';
const OVERLAY_SETTINGS_KEY = 'usstOverlayOptions';
const PAGE_SETTINGS_KEY = 'usstPageOptions';

const PRESETS = {
  'dashscope-qwen-cn': {
    mode: 'dashscope-qwen-realtime',
    endpoint: 'wss://dashscope.aliyuncs.com/api-ws/v1/realtime?model=qwen3-asr-flash-realtime',
    model: 'qwen3-asr-flash-realtime',
    language: 'zh-CN',
  },
  'dashscope-qwen-intl': {
    mode: 'dashscope-qwen-realtime',
    endpoint: 'wss://dashscope-intl.aliyuncs.com/api-ws/v1/realtime?model=qwen3-asr-flash-realtime',
    model: 'qwen3-asr-flash-realtime',
    language: 'zh-CN',
  },
  'local-vllm-qwen3-1.7b': {
    mode: 'openai-compatible',
    endpoint: 'http://127.0.0.1:8000/v1/audio/transcriptions',
    model: 'Qwen/Qwen3-ASR-1.7B',
    language: 'zh-CN',
  },
  'local-vllm-qwen3-0.6b': {
    mode: 'openai-compatible',
    endpoint: 'http://127.0.0.1:8000/v1/audio/transcriptions',
    model: 'Qwen/Qwen3-ASR-0.6B',
    language: 'zh-CN',
  },
  'local-sherpa': {
    mode: 'local-ws',
    endpoint: 'ws://127.0.0.1:6006',
    model: 'sherpa-onnx-streaming-zipformer',
    language: 'zh-CN',
  },
  'local-whispercpp': {
    mode: 'openai-compatible',
    endpoint: 'http://127.0.0.1:8080/inference',
    model: 'whisper-small',
    language: 'zh-CN',
  },
  siliconflow: {
    mode: 'openai-compatible',
    endpoint: 'https://api.siliconflow.cn/v1/audio/transcriptions',
    model: 'FunAudioLLM/SenseVoiceSmall',
    language: 'zh-CN',
  },
  groq: {
    mode: 'openai-compatible',
    endpoint: 'https://api.groq.com/openai/v1/audio/transcriptions',
    model: 'whisper-large-v3-turbo',
    language: 'zh-CN',
  },
  openai: {
    mode: 'openai-compatible',
    endpoint: 'https://api.openai.com/v1/audio/transcriptions',
    model: 'gpt-4o-mini-transcribe',
    language: 'zh-CN',
  },
  deepgram: {
    mode: 'deepgram-ws',
    endpoint: 'wss://api.deepgram.com/v1/listen',
    model: 'nova-2',
    language: 'zh-CN',
  },
};

const SHERPA_MODEL_OPTIONS = [
  { value: 'sherpa-zh-14m', label: 'Zipformer 中文极速 (~24MB · ~300ms 逐字流式推荐)' },
  { value: 'sherpa-zh-en-bilingual', label: 'Zipformer 中英双语 (~189MB · 中英混讲课堂)' },
  { value: 'sherpa-zh-ctc-small', label: 'Zipformer CTC 中文轻量 (~25MB · 单模型)' },
];

const WHISPER_MODEL_OPTIONS = [
  { value: 'onnx-community/whisper-base', label: 'Whisper Base（中英均衡 · ~75MB）' },
  { value: 'onnx-community/whisper-tiny', label: 'Whisper Tiny（极速轻量 · ~45MB）' },
  { value: 'onnx-community/whisper-small', label: 'Whisper Small（高精度 · 建议 WebGPU ~250MB）' },
];

const DEFAULT_ASR_SETTINGS = {
  settingsVersion: 2,
  mode: 'sherpa-wasm',
  sherpaModel: 'sherpa-zh-14m',
  offlineModel: 'onnx-community/whisper-base',
  mirrorHost: 'https://hf-mirror.com/',
  device: 'auto',
  endpoint: 'ws://127.0.0.1:6006',
  model: 'FunAudioLLM/SenseVoiceSmall',
  apiKey: '',
  language: 'zh-CN',
};

const store = new TranscriptStore();
let currentTabId = null;
let currentTabState = null;
let currentCapture = { state: 'idle', tabId: null, mode: null };
let activeExportAbort = null;
let activeOfflineSubAbort = null;
let activePolishAbort = null;
let activeNotesAbort = null;
let prePolishCues = null;
let sidepanelAudioCapture = null;
let sidepanelRecorder = null;

const el = {
  badgeMode: document.getElementById('badgeMode'),
  courseSubtitle: document.getElementById('courseSubtitle'),
  btnRefreshSniff: document.getElementById('btnRefreshSniff'),
  chkChaseFrame: document.getElementById('chkChaseFrame'),
  chkRemoveWatermark: document.getElementById('chkRemoveWatermark'),
  btnSyncLiveNow: document.getElementById('btnSyncLiveNow'),
  tabButtons: Array.from(document.querySelectorAll('.tab-btn')),
  tabSections: {
    export: document.getElementById('tab-export'),
    subtitle: document.getElementById('tab-subtitle'),
    settings: document.getElementById('tab-settings'),
  },
  streamCountBadge: document.getElementById('streamCountBadge'),
  streamsEmpty: document.getElementById('streamsEmpty'),
  streamList: document.getElementById('streamList'),
  exportProgressCard: document.getElementById('exportProgressCard'),
  exportProgressBar: document.getElementById('exportProgressBar'),
  exportProgressText: document.getElementById('exportProgressText'),
  btnCancelExport: document.getElementById('btnCancelExport'),
  btnRecordTabVideo: document.getElementById('btnRecordTabVideo'),
  btnRecordTabAudio: document.getElementById('btnRecordTabAudio'),
  btnStopTabRecording: document.getElementById('btnStopTabRecording'),
  btnToggleSubtitles: document.getElementById('btnToggleSubtitles'),
  btnOfflineFileSub: document.getElementById('btnOfflineFileSub'),
  btnCancelOfflineSub: document.getElementById('btnCancelOfflineSub'),
  inputOfflineMediaFile: document.getElementById('inputOfflineMediaFile'),
  chkOverlayVisible: document.getElementById('chkOverlayVisible'),
  rangeOverlayFont: document.getElementById('rangeOverlayFont'),
  lblOverlayFont: document.getElementById('lblOverlayFont'),
  asrStatusText: document.getElementById('asrStatusText'),
  subtitleModelProgress: document.getElementById('subtitleModelProgress'),
  platformCaptionBanner: document.getElementById('platformCaptionBanner'),
  platformCaptionInfo: document.getElementById('platformCaptionInfo'),
  btnLoadPlatformCaptions: document.getElementById('btnLoadPlatformCaptions'),
  cueCountBadge: document.getElementById('cueCountBadge'),
  inputTranscriptSearch: document.getElementById('inputTranscriptSearch'),
  btnPolishTranscript: document.getElementById('btnPolishTranscript'),
  btnRevertPolish: document.getElementById('btnRevertPolish'),
  btnClearTranscript: document.getElementById('btnClearTranscript'),
  interimBox: document.getElementById('interimBox'),
  transcriptList: document.getElementById('transcriptList'),
  exportSubButtons: Array.from(document.querySelectorAll('[data-export-sub]')),
  btnGenerateNotes: document.getElementById('btnGenerateNotes'),
  selectAsrMode: document.getElementById('selectAsrMode'),
  offlineWasmSection: document.getElementById('offlineWasmSection'),
  remoteAsrFields: document.getElementById('remoteAsrFields'),
  selectOfflineModel: document.getElementById('selectOfflineModel'),
  selectOfflineMirror: document.getElementById('selectOfflineMirror'),
  fieldOfflineDevice: document.getElementById('fieldOfflineDevice'),
  selectOfflineDevice: document.getElementById('selectOfflineDevice'),
  btnPreloadModel: document.getElementById('btnPreloadModel'),
  modelProgressBar: document.getElementById('modelProgressBar'),
  offlineCacheInfo: document.getElementById('offlineCacheInfo'),
  selectAsrPreset: document.getElementById('selectAsrPreset'),
  inputAsrEndpoint: document.getElementById('inputAsrEndpoint'),
  inputAsrModel: document.getElementById('inputAsrModel'),
  inputAsrApiKey: document.getElementById('inputAsrApiKey'),
  selectAsrLanguage: document.getElementById('selectAsrLanguage'),
  inputAsrHotwords: document.getElementById('inputAsrHotwords'),
  btnSaveSettings: document.getElementById('btnSaveSettings'),
  btnTestAsrEndpoint: document.getElementById('btnTestAsrEndpoint'),
  btnClearModelCache: document.getElementById('btnClearModelCache'),
  settingsStatusText: document.getElementById('settingsStatusText'),
  btnOpenUsstAiLogin: document.getElementById('btnOpenUsstAiLogin'),
  btnSyncUsstAiKey: document.getElementById('btnSyncUsstAiKey'),
  selectLlmPreset: document.getElementById('selectLlmPreset'),
  inputLlmEndpoint: document.getElementById('inputLlmEndpoint'),
  inputLlmModel: document.getElementById('inputLlmModel'),
  inputLlmApiKey: document.getElementById('inputLlmApiKey'),
  inputLlmExtraPrompt: document.getElementById('inputLlmExtraPrompt'),
  btnSaveLlmSettings: document.getElementById('btnSaveLlmSettings'),
  btnTestLlmEndpoint: document.getElementById('btnTestLlmEndpoint'),
  llmSettingsStatusText: document.getElementById('llmSettingsStatusText'),
  btnCopyDiag: document.getElementById('btnCopyDiag'),
  diagOutput: document.getElementById('diagOutput'),
};

function formatBytes(bytes) {
  if (!bytes) return '0 B';
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function getCourseBaseName() {
  const title = currentTabState?.meta?.courseTitle || currentTabState?.meta?.documentTitle || 'usst_course';
  return sanitizeFilename(title, 'usst_course');
}

function switchTab(name) {
  el.tabButtons.forEach((btn) => {
    const active = btn.dataset.tab === name;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });
  Object.entries(el.tabSections).forEach(([key, sec]) => {
    sec.classList.toggle('active', key === name);
  });
}

function renderTabState() {
  const state = currentTabState;
  const meta = state?.meta || {};

  const modeLabel =
    meta.mode === 'live' ? '课程直播' : meta.mode === 'vod' ? '课程点播' : '待检测';
  el.badgeMode.textContent = modeLabel;
  el.badgeMode.className = `pill ${meta.mode === 'unknown' ? 'pill-neutral' : 'pill-info'}`;

  const titleParts = [meta.courseTitle || meta.documentTitle || '未检测到 live.usst.edu.cn 课程'];
  if (meta.teacher) titleParts.push(meta.teacher);
  if (meta.classroom) titleParts.push(meta.classroom);
  el.courseSubtitle.textContent = titleParts.join(' · ');

  const isVodMode = meta.mode === 'vod';
  el.chkChaseFrame.disabled = isVodMode;
  el.btnSyncLiveNow.disabled = isVodMode;
  el.chkChaseFrame.checked = isVodMode ? false : state?.chaseEnabled !== false;
  el.chkChaseFrame.title = isVodMode ? '点播回放已自动禁用直播追帧' : '仅对课程直播生效';
  el.btnSyncLiveNow.title = isVodMode ? '仅直播可追平最新画面' : '将直播快进至最新';

  const streams = Array.isArray(state?.streams) ? state.streams : [];
  el.streamCountBadge.textContent = `${streams.length} 个`;
  el.streamsEmpty.classList.toggle('hidden', streams.length > 0);
  el.streamList.textContent = '';

  for (const s of streams) {
    const li = document.createElement('li');
    li.className = 'stream-item';

    const metaDiv = document.createElement('div');
    metaDiv.className = 'stream-meta';

    const titleDiv = document.createElement('div');
    titleDiv.className = 'stream-title';
    titleDiv.textContent = `${s.viewName || '媒体流'} [${String(s.kind || 'media').toUpperCase()}]`;

    const urlDiv = document.createElement('div');
    urlDiv.className = 'stream-url';
    urlDiv.textContent = s.fullUrl;
    urlDiv.title = s.fullUrl;

    metaDiv.appendChild(titleDiv);
    metaDiv.appendChild(urlDiv);

    const actionsDiv = document.createElement('div');
    actionsDiv.className = 'stream-actions';

    if (s.kind === 'mp4' || s.kind === 'audio') {
      const subBtn = document.createElement('button');
      subBtn.type = 'button';
      subBtn.className = 'btn btn-secondary btn-sm';
      subBtn.textContent = '对齐字幕';
      subBtn.title = '解码音轨并生成与视频时间轴严格对齐的 SRT 字幕';
      subBtn.disabled = Boolean(activeOfflineSubAbort);
      subBtn.addEventListener('click', () => void runOfflineAlignedSubtitles({ stream: s }));
      actionsDiv.appendChild(subBtn);
    }

    if (s.kind === 'mp4') {
      const audioOnlyBtn = document.createElement('button');
      audioOnlyBtn.type = 'button';
      audioOnlyBtn.className = 'btn btn-secondary btn-sm';
      audioOnlyBtn.textContent = '仅导音频';
      audioOnlyBtn.title = '纯 JS 分离音轨并导出纯音频 .m4a（跳过视频画面）';
      audioOnlyBtn.addEventListener('click', () => void handleExportAudioOnly(s));
      actionsDiv.appendChild(audioOnlyBtn);
    }

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-primary btn-sm';
    btn.textContent = s.kind === 'flv' ? '录制 FLV' : (s.kind === 'vtt' || s.kind === 'srt') ? '下载字幕' : '导出';
    btn.addEventListener('click', () => handleExportStream(s));
    actionsDiv.appendChild(btn);

    li.appendChild(metaDiv);
    li.appendChild(actionsDiv);
    el.streamList.appendChild(li);
  }

  const platformCues = Array.isArray(state?.platformCues) ? state.platformCues : [];
  el.platformCaptionBanner.classList.toggle('hidden', platformCues.length === 0);
  if (platformCues.length > 0) {
    el.platformCaptionInfo.textContent = `检测到平台已自带 ${platformCues.length} 条字幕，可直接导入导出。`;
  }

  renderDiagnostics();
}

function renderDiagnostics() {
  const asrCfg = readAsrConfigFromForm();
  const report = {
    generatedAt: new Date().toISOString(),
    tabId: currentTabId,
    capture: currentCapture,
    meta: currentTabState?.meta || {},
    asrConfig: {
      mode: asrCfg.mode,
      endpoint: asrCfg.endpoint,
      model: asrCfg.model,
      language: asrCfg.language,
      hasApiKey: Boolean(asrCfg.apiKey),
    },
    streams: (currentTabState?.streams || []).map((s) => ({
      viewNum: s.viewNum,
      viewName: s.viewName,
      kind: s.kind,
      source: s.source,
      urlRedacted: String(s.fullUrl || '').replace(/(account_token|token|auth_key)=[^&]+/gi, '$1=***'),
    })),
    platformCaptionCount: (currentTabState?.platformCues || []).length,
    recentRequests: currentTabState?.diagnostics || [],
  };
  el.diagOutput.textContent = JSON.stringify(report, null, 2);
}

function renderCaptureState() {
  const isAsrActive =
    (currentCapture.state === 'active' && currentCapture.mode === 'asr') ||
    Boolean(sidepanelAudioCapture);
  const isTimedActive = Boolean(currentTabState?.timedSubtitleActive);
  const alignedCount = Array.isArray(currentTabState?.alignedCues)
    ? currentTabState.alignedCues.length
    : 0;
  const isRecActive =
    (currentCapture.state === 'active' &&
      (currentCapture.mode === 'record-video' || currentCapture.mode === 'record-audio')) ||
    Boolean(sidepanelRecorder);

  if (isAsrActive) {
    el.btnToggleSubtitles.textContent = '停止实时字幕';
    el.btnToggleSubtitles.classList.add('btn-danger');
    el.btnToggleSubtitles.classList.remove('btn-primary');
  } else if (isTimedActive) {
    el.btnToggleSubtitles.textContent = '停止对齐字幕显示';
    el.btnToggleSubtitles.classList.add('btn-danger');
    el.btnToggleSubtitles.classList.remove('btn-primary');
  } else if (alignedCount > 0) {
    el.btnToggleSubtitles.textContent = '开启对齐字幕（复用已生成）';
    el.btnToggleSubtitles.classList.remove('btn-danger');
    el.btnToggleSubtitles.classList.add('btn-primary');
  } else {
    el.btnToggleSubtitles.textContent = '开启实时字幕';
    el.btnToggleSubtitles.classList.remove('btn-danger');
    el.btnToggleSubtitles.classList.add('btn-primary');
  }
  el.btnToggleSubtitles.disabled = currentCapture.state === 'starting' || currentCapture.state === 'stopping' || isRecActive;

  el.btnRecordTabVideo.disabled = currentCapture.state !== 'idle';
  el.btnRecordTabAudio.disabled = currentCapture.state !== 'idle';
  el.btnStopTabRecording.classList.toggle('hidden', !isRecActive);
}

function renderTranscript() {
  const query = el.inputTranscriptSearch.value;
  const { cues, interim } = store.getState();
  const filtered = query ? store.search(query) : cues;

  el.cueCountBadge.textContent = `${cues.length} 句`;

  if (interim?.text) {
    el.interimBox.textContent = interim.text;
    el.interimBox.classList.remove('hidden');
  } else {
    el.interimBox.textContent = '';
    el.interimBox.classList.add('hidden');
  }

  el.transcriptList.textContent = '';
  for (const cue of filtered) {
    const li = document.createElement('li');
    li.className = 'cue-item';
    li.title = '点击跳转到视频对应时间点';

    const timeDiv = document.createElement('div');
    timeDiv.className = 'cue-time';
    timeDiv.textContent = formatClockTime(cue.startMs);

    const textDiv = document.createElement('div');
    textDiv.className = 'cue-text';
    textDiv.textContent = cue.text;

    li.appendChild(timeDiv);
    li.appendChild(textDiv);
    li.addEventListener('click', () => {
      if (!currentTabId) return;
      chrome.runtime.sendMessage({
        type: 'RELAY_TO_TAB',
        tabId: currentTabId,
        commandType: 'SEEK_VIDEO',
        payload: { seconds: cue.startMs / 1000, play: true },
      }).catch(() => {});
    });

    el.transcriptList.appendChild(li);
  }
}

async function handleExportStream(stream) {
  // 必须在用户手势同步流中立刻请求可选外链 Host 权限（不能先 await 其他异步）
  let needsOptionalPerm = false;
  let originPattern = '';
  try {
    const u = new URL(stream.fullUrl);
    if (!u.hostname.endsWith('.usst.edu.cn') && u.hostname !== '127.0.0.1' && u.hostname !== 'localhost') {
      needsOptionalPerm = true;
      originPattern = `${u.protocol}//${u.host}/*`;
    }
  } catch {}

  if (needsOptionalPerm && stream.kind !== 'mp4' && stream.kind !== 'audio') {
    const granted = await chrome.permissions.request({ origins: [originPattern] });
    if (!granted) {
      el.exportProgressCard.classList.remove('hidden');
      el.exportProgressText.textContent = `未授予外链域名权限 (${originPattern})，无法分段拉流`;
      return;
    }
  }

  if (activeExportAbort) {
    activeExportAbort.abort();
  }
  activeExportAbort = new AbortController();

  const filenameBase = `${getCourseBaseName()}_${stream.viewName || 'video'}`;
  el.exportProgressCard.classList.remove('hidden');
  el.exportProgressBar.removeAttribute('value'); // indeterminate until progress arrives
  el.exportProgressText.textContent = '准备导出...';

  const onProgress = ({ phase, completed, total, bytes }) => {
    if (total > 0) {
      el.exportProgressBar.max = total;
      el.exportProgressBar.value = completed;
    } else {
      el.exportProgressBar.removeAttribute('value');
    }
    el.exportProgressText.textContent = `${phase} · ${formatBytes(bytes)}`;
  };

  try {
    let res;
    if (stream.kind === 'hls') {
      res = await exportHlsStream({
        url: stream.fullUrl,
        filenameBase,
        onProgress,
        signal: activeExportAbort.signal,
      });
    } else if (stream.kind === 'flv') {
      res = await recordLiveFlvStream({
        url: stream.fullUrl,
        filenameBase,
        onProgress,
        signal: activeExportAbort.signal,
      });
    } else {
      res = await exportDirectMedia({
        url: stream.fullUrl,
        filenameBase,
        kind: stream.kind,
      });
      el.exportProgressBar.max = 100;
      el.exportProgressBar.value = 100;
    }
    el.exportProgressText.textContent = `完成：${res.filename}`;
  } catch (err) {
    if (err?.name === 'AbortError') {
      el.exportProgressText.textContent = '导出已取消';
    } else {
      el.exportProgressText.textContent = `导出失败：${err?.message || String(err)}`;
    }
  } finally {
    activeExportAbort = null;
  }
}

async function handleExportAudioOnly(stream) {
  let needsOptionalPerm = false;
  let originPattern = '';
  try {
    const u = new URL(stream.fullUrl);
    if (!u.hostname.endsWith('.usst.edu.cn') && u.hostname !== '127.0.0.1' && u.hostname !== 'localhost') {
      needsOptionalPerm = true;
      originPattern = `${u.protocol}//${u.host}/*`;
    }
  } catch {}

  if (needsOptionalPerm) {
    const granted = await chrome.permissions.request({ origins: [originPattern] });
    if (!granted) {
      el.exportProgressCard.classList.remove('hidden');
      el.exportProgressText.textContent = `未授予外链域名权限 (${originPattern})，无法拉取音轨`;
      return;
    }
  }

  if (activeExportAbort) {
    activeExportAbort.abort();
  }
  const abortController = new AbortController();
  activeExportAbort = abortController;

  const filenameBase = `${getCourseBaseName()}_${stream.viewName || 'audio'}`;
  const outFilename = `${sanitizeFilename(filenameBase, 'usst_audio')}.m4a`;

  el.exportProgressCard.classList.remove('hidden');
  el.exportProgressBar.removeAttribute('value');
  el.exportProgressText.textContent = '正在分析 MP4 容器并分离音轨...';

  try {
    const res = await extractAudioM4aFromUrl(stream.fullUrl, {
      signal: abortController.signal,
      onProgress(p) {
        if (Number.isFinite(p.percent) && p.percent >= 0) {
          el.exportProgressBar.max = 100;
          el.exportProgressBar.value = p.percent;
        } else {
          el.exportProgressBar.removeAttribute('value');
        }
        if (p.message) {
          el.exportProgressText.textContent = p.message;
        }
      },
    });

    if (!res || !res.m4aBytes) {
      el.exportProgressText.textContent = '无法直接分离该 MP4 音轨（可能无音频、为分段 fMP4 或不支持 Range），请改用完整「导出」或下方「仅录音频」';
      return;
    }

    const blob = new Blob([res.m4aBytes], { type: 'audio/mp4' });
    const blobUrl = URL.createObjectURL(blob);
    await chrome.downloads.download({
      url: blobUrl,
      filename: outFilename,
      saveAs: true,
    }).finally(() => {
      setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000);
    });

    el.exportProgressBar.max = 100;
    el.exportProgressBar.value = 100;
    const audioMb = (res.m4aBytes.byteLength / (1024 * 1024)).toFixed(1);
    const sourceMb = (res.sourceBytes / (1024 * 1024)).toFixed(1);
    const dlMb = ((res.downloadedBytes || 0) / (1024 * 1024)).toFixed(1);
    const modeNote =
      res.strategy === 'range-multi' || res.strategy === 'range-sparse'
        ? `仅下载 ${dlMb} MB`
        : '流式剥离';
    el.exportProgressText.textContent = `完成：${outFilename}（纯音频 ${audioMb} MB，${modeNote}，原视频 ${sourceMb} MB）`;
  } catch (err) {
    if (err?.name === 'AbortError') {
      el.exportProgressText.textContent = '音轨导出已取消';
    } else {
      el.exportProgressText.textContent = `音轨导出失败：${err?.message || String(err)}`;
    }
  } finally {
    if (activeExportAbort === abortController) {
      activeExportAbort = null;
    }
  }
}

function setOfflineSubUiActive(active) {
  el.btnOfflineFileSub.disabled = active;
  el.btnCancelOfflineSub.classList.toggle('hidden', !active);
  el.subtitleModelProgress.classList.toggle('hidden', !active);
  if (active) {
    el.exportProgressCard.classList.remove('hidden');
  }
  renderTabState();
}

function downloadSrtBlob(cues, baseName) {
  const content = exportToSrt(cues);
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const filename = `${sanitizeFilename(baseName, 'usst_course')}.srt`;
  chrome.downloads.download({ url, filename, saveAs: false }).finally(() => {
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  });
  return filename;
}

async function runOfflineAlignedSubtitles({ stream, file } = {}) {
  const config = readAsrConfigFromForm();

  if (config.mode === 'openai-compatible') {
    const okEndpoint = await ensureEndpointHostPermission(config.endpoint);
    if (!okEndpoint) {
      el.asrStatusText.textContent = `未授予接口访问权限 (${config.endpoint})，无法离线生成字幕`;
      return;
    }
  }

  if (stream?.fullUrl) {
    try {
      const u = new URL(stream.fullUrl);
      if (!u.hostname.endsWith('.usst.edu.cn') && u.hostname !== '127.0.0.1' && u.hostname !== 'localhost') {
        const okMedia = await ensureEndpointHostPermission(stream.fullUrl);
        if (!okMedia) {
          el.asrStatusText.textContent = `未授予媒体域名访问权限 (${u.origin})，无法拉取音轨`;
          return;
        }
      }
    } catch {}
  }

  if (activeOfflineSubAbort) {
    activeOfflineSubAbort.abort();
  }
  const abortController = new AbortController();
  activeOfflineSubAbort = abortController;
  setOfflineSubUiActive(true);

  el.exportProgressBar.removeAttribute('value');
  el.subtitleModelProgress.removeAttribute('value');
  const startMsg = file
    ? `准备处理本地文件：${file.name}...`
    : `准备拉取并对齐：${stream?.viewName || '媒体流'}...`;
  el.exportProgressText.textContent = startMsg;
  el.asrStatusText.textContent = startMsg;

  const baseName = file
    ? file.name.replace(/\.[^/.]+$/, '')
    : `${getCourseBaseName()}_${stream?.viewName || 'video'}`;

  try {
    const result = await transcribeMediaToAlignedCues({
      url: stream?.fullUrl,
      file,
      courseTitle: currentTabState?.meta?.courseTitle || '',
      config,
      signal: abortController.signal,
      onProgress(p) {
        const msg = p.message || '处理中...';
        el.exportProgressText.textContent = msg;
        el.asrStatusText.textContent = msg;
        if (Number.isFinite(p.percent) && p.percent >= 0) {
          el.exportProgressBar.max = 100;
          el.exportProgressBar.value = p.percent;
          el.subtitleModelProgress.max = 100;
          el.subtitleModelProgress.value = p.percent;
        } else {
          el.exportProgressBar.removeAttribute('value');
          el.subtitleModelProgress.removeAttribute('value');
        }
      },
    });

    if (result.cues.length > 0) {
      store.loadPlatformCues(result.cues);
      renderTranscript();
      switchTab('subtitle');
      if (currentTabId) {
        const cacheKeys = [];
        if (stream?.fullUrl) {
          cacheKeys.push(`stream:${String(stream.fullUrl).split('?')[0]}`);
        } else if (file?.name) {
          cacheKeys.push(`file:${file.name}:${file.size}`);
        }
        await chrome.runtime.sendMessage({
          type: 'SET_ALIGNED_SUBTITLES',
          tabId: currentTabId,
          cues: result.cues,
          autoPlay: true,
          cacheKey: cacheKeys,
          status: `对齐字幕已就绪（共 ${result.cues.length} 句 · 随视频同步）`,
        }).catch(() => {});
      }
    }

    if (result.aborted) {
      const cancelMsg =
        result.cues.length > 0
          ? `已取消生成：保留已完成的 ${result.cues.length} 句对齐字幕`
          : '已取消生成对齐字幕';
      el.exportProgressText.textContent = cancelMsg;
      el.asrStatusText.textContent = cancelMsg;
      return;
    }

    const srtFilename = downloadSrtBlob(result.cues, baseName);
    const doneMsg = result.partialError
      ? `部分生成完成：共 ${result.cues.length} 句，已同步至视频播放并保存 ${srtFilename}（部分段失败：${result.partialError.message}）`
      : `已完成对齐字幕：共 ${result.cues.length} 句，已自动开启随视频同步播放并保存 ${srtFilename}`;
    el.exportProgressText.textContent = doneMsg;
    el.asrStatusText.textContent = doneMsg;
  } catch (err) {
    const errMsg =
      err?.name === 'AbortError'
        ? '已取消生成对齐字幕'
        : `生成对齐字幕失败：${err?.message || String(err)}`;
    el.exportProgressText.textContent = errMsg;
    el.asrStatusText.textContent = errMsg;
  } finally {
    if (activeOfflineSubAbort === abortController) {
      activeOfflineSubAbort = null;
      setOfflineSubUiActive(false);
    }
  }
}

let selectedSherpaModel = DEFAULT_ASR_SETTINGS.sherpaModel;
let selectedWhisperModel = DEFAULT_ASR_SETTINGS.offlineModel;

function populateOfflineModelSelect(mode) {
  const isSherpa = mode === 'sherpa-wasm';
  const options = isSherpa ? SHERPA_MODEL_OPTIONS : WHISPER_MODEL_OPTIONS;
  const preferred = isSherpa ? selectedSherpaModel : selectedWhisperModel;
  el.selectOfflineModel.textContent = '';
  for (const opt of options) {
    const o = document.createElement('option');
    o.value = opt.value;
    o.textContent = opt.label;
    el.selectOfflineModel.appendChild(o);
  }
  const hasPreferred = options.some((o) => o.value === preferred);
  el.selectOfflineModel.value = hasPreferred ? preferred : options[0].value;
}

function syncModeVisibility() {
  const mode = el.selectAsrMode.value;
  const isSherpa = mode === 'sherpa-wasm';
  const isWhisper = mode === 'offline-wasm';
  const isOfflineLocal = isSherpa || isWhisper;
  el.offlineWasmSection.classList.toggle('hidden', !isOfflineLocal);
  el.remoteAsrFields.classList.toggle('hidden', isOfflineLocal);
  el.fieldOfflineDevice.classList.toggle('hidden', !isWhisper);
  if (isOfflineLocal) {
    populateOfflineModelSelect(mode);
  }
}

async function refreshOfflineCacheStatus() {
  try {
    const resp = await chrome.runtime.sendMessage({ type: 'GET_OFFLINE_CACHE_STATUS' });
    const st = resp?.status;
    if (!st?.supported) {
      el.offlineCacheInfo.textContent = '当前环境不支持 Cache Storage';
      return;
    }
    if (st.fileCount === 0) {
      el.offlineCacheInfo.textContent = '尚未缓存离线模型（首次开启实时字幕时会自动下载并永久缓存）';
    } else {
      el.offlineCacheInfo.textContent = `已缓存 ${st.fileCount} 个模型文件（约 ${formatBytes(st.totalBytes)}）`;
    }
  } catch {
    el.offlineCacheInfo.textContent = '暂无法读取缓存状态';
  }
}

async function loadSettings() {
  const stored = await chrome.storage.local.get([
    ASR_SETTINGS_KEY,
    LLM_SETTINGS_KEY,
    OVERLAY_SETTINGS_KEY,
    PAGE_SETTINGS_KEY,
  ]);
  const rawAsr = stored[ASR_SETTINGS_KEY] || {};
  const asr = { ...DEFAULT_ASR_SETTINGS, ...rawAsr };

  // 若用户此前未配置远程 Key 且仍停留在旧默认 Whisper，自动升级到低延迟流式 Sherpa-ONNX
  if (rawAsr.settingsVersion !== 2 && rawAsr.mode === 'offline-wasm' && !rawAsr.apiKey) {
    asr.mode = 'sherpa-wasm';
    asr.settingsVersion = 2;
    await chrome.storage.local.set({ [ASR_SETTINGS_KEY]: asr }).catch(() => {});
  }

  selectedSherpaModel = asr.sherpaModel || DEFAULT_ASR_SETTINGS.sherpaModel;
  selectedWhisperModel = asr.offlineModel || DEFAULT_ASR_SETTINGS.offlineModel;

  el.selectAsrMode.value = asr.mode;
  el.selectOfflineMirror.value = asr.mirrorHost || DEFAULT_ASR_SETTINGS.mirrorHost;
  el.selectOfflineDevice.value = asr.device || DEFAULT_ASR_SETTINGS.device;
  el.inputAsrEndpoint.value = asr.endpoint;
  el.inputAsrModel.value = asr.model;
  el.inputAsrApiKey.value = asr.apiKey;
  el.selectAsrLanguage.value = asr.language;
  if (el.inputAsrHotwords) el.inputAsrHotwords.value = asr.hotwords || '';
  syncModeVisibility();
  void refreshOfflineCacheStatus();

  const overlay = { visible: true, fontSize: 18, ...(stored[OVERLAY_SETTINGS_KEY] || {}) };
  el.chkOverlayVisible.checked = Boolean(overlay.visible);
  el.rangeOverlayFont.value = String(overlay.fontSize);
  el.lblOverlayFont.textContent = `${overlay.fontSize}px`;

  const pageOpts = { removeWatermark: true, ...(stored[PAGE_SETTINGS_KEY] || {}) };
  el.chkRemoveWatermark.checked = pageOpts.removeWatermark !== false;

  const llm = {
    presetId: 'usst-ai-webui',
    endpoint: 'https://ai.usst.edu.cn/api/chat/completions',
    model: 'DeepSeek-V4-Flash',
    apiKey: '',
    extraPrompt: '',
    ...(stored[LLM_SETTINGS_KEY] || {}),
  };
  if (el.selectLlmPreset) el.selectLlmPreset.value = llm.presetId || 'usst-ai-webui';
  if (el.inputLlmEndpoint) el.inputLlmEndpoint.value = llm.endpoint || '';
  if (el.inputLlmModel) el.inputLlmModel.value = llm.model || '';
  if (el.inputLlmApiKey) el.inputLlmApiKey.value = llm.apiKey || '';
  if (el.inputLlmExtraPrompt) el.inputLlmExtraPrompt.value = llm.extraPrompt || '';
}

function readLlmConfigFromForm() {
  return {
    presetId: el.selectLlmPreset?.value || 'usst-ai-webui',
    endpoint: normalizeChatCompletionsEndpoint(el.inputLlmEndpoint?.value || ''),
    model: String(el.inputLlmModel?.value || '').trim(),
    apiKey: String(el.inputLlmApiKey?.value || '').trim(),
    extraPrompt: String(el.inputLlmExtraPrompt?.value || '').trim(),
  };
}

async function saveLlmSettings({ silent = false } = {}) {
  const cfg = readLlmConfigFromForm();
  await chrome.storage.local.set({ [LLM_SETTINGS_KEY]: cfg });
  if (!silent && el.llmSettingsStatusText) {
    el.llmSettingsStatusText.textContent = 'LLM 配置已保存';
  }
  return cfg;
}

function readAsrConfigFromForm() {
  const mode = el.selectAsrMode.value;
  if (mode === 'sherpa-wasm') {
    selectedSherpaModel = el.selectOfflineModel.value || selectedSherpaModel;
  } else if (mode === 'offline-wasm') {
    selectedWhisperModel = el.selectOfflineModel.value || selectedWhisperModel;
  }
  return {
    settingsVersion: 2,
    mode,
    sherpaModel: selectedSherpaModel,
    offlineModel: selectedWhisperModel,
    mirrorHost: el.selectOfflineMirror.value,
    device: el.selectOfflineDevice.value,
    endpoint: el.inputAsrEndpoint.value.trim(),
    model: mode === 'sherpa-wasm'
      ? selectedSherpaModel
      : mode === 'offline-wasm'
        ? selectedWhisperModel
        : el.inputAsrModel.value.trim(),
    apiKey: el.inputAsrApiKey.value.trim(),
    language: el.selectAsrLanguage.value,
    hotwords: el.inputAsrHotwords ? el.inputAsrHotwords.value.trim() : '',
  };
}

async function saveAsrSettings({ silent = false } = {}) {
  const cfg = readAsrConfigFromForm();
  await chrome.storage.local.set({ [ASR_SETTINGS_KEY]: cfg });
  if (!silent) {
    el.settingsStatusText.textContent = '配置已保存';
  }
  renderDiagnostics();
  return cfg;
}

let autoSaveTimer = null;
function scheduleAutoSaveAsrSettings(immediate = false) {
  if (autoSaveTimer) {
    clearTimeout(autoSaveTimer);
    autoSaveTimer = null;
  }
  if (immediate) {
    void saveAsrSettings({ silent: true });
    return;
  }
  autoSaveTimer = setTimeout(() => {
    autoSaveTimer = null;
    void saveAsrSettings({ silent: true });
  }, 300);
}

async function ensureEndpointHostPermission(endpoint) {
  let originPattern = '';
  try {
    const u = new URL(String(endpoint || '').trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      return true;
    }
    originPattern = `${u.protocol}//${u.host}/*`;
  } catch {
    return false;
  }

  try {
    const already = await chrome.permissions.contains({ origins: [originPattern] });
    if (already) return true;
    return await chrome.permissions.request({ origins: [originPattern] });
  } catch {
    return false;
  }
}

async function pushOverlayOptions() {
  const opts = {
    visible: el.chkOverlayVisible.checked,
    fontSize: Number(el.rangeOverlayFont.value),
  };
  el.lblOverlayFont.textContent = `${opts.fontSize}px`;
  await chrome.storage.local.set({ [OVERLAY_SETTINGS_KEY]: opts });
  if (currentTabId) {
    await chrome.runtime.sendMessage({
      type: 'RELAY_TO_TAB',
      tabId: currentTabId,
      commandType: 'SET_OVERLAY_OPTIONS',
      payload: opts,
    }).catch(() => {});
  }
}

async function pushPageOptions() {
  const opts = {
    removeWatermark: Boolean(el.chkRemoveWatermark.checked),
  };
  await chrome.storage.local.set({ [PAGE_SETTINGS_KEY]: opts });
  if (currentTabId) {
    await chrome.runtime.sendMessage({
      type: 'RELAY_TO_TAB',
      tabId: currentTabId,
      commandType: 'SET_WATERMARK_REMOVAL',
      payload: { enabled: opts.removeWatermark },
    }).catch(() => {});
  }
}

async function refreshActiveTabState() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  currentTabId = tab?.id || null;
  if (!currentTabId) return;

  const resp = await chrome.runtime.sendMessage({
    type: 'GET_TAB_STATE',
    tabId: currentTabId,
  });
  if (resp?.ok) {
    currentTabState = resp.state;
    currentCapture = resp.capture || currentCapture;
    if (Array.isArray(resp.state?.cues) && resp.state.cues.length > store.getState().cues.length) {
      store.loadPlatformCues(resp.state.cues);
      renderTranscript();
    }
    if (currentCapture.state === 'active' && currentCapture.mode === 'asr') {
      el.asrStatusText.textContent =
        currentCapture.captureSource === 'sidepanel-display'
          ? '侧栏共享模式运行中（关闭侧栏会中断；在课程页按 Alt+Shift+S 或右键开启即可关闭侧栏继续运行）'
          : '后台常驻实时字幕运行中（关闭侧边栏字幕仍会继续运行）';
    } else if (currentTabState?.timedSubtitleActive) {
      const count = currentTabState?.alignedCues?.length || 0;
      el.asrStatusText.textContent = `正在复用已生成的对齐字幕（共 ${count} 句 · 随视频进度同步）`;
    } else if (Array.isArray(currentTabState?.alignedCues) && currentTabState.alignedCues.length > 0) {
      el.asrStatusText.textContent = `已缓存 ${currentTabState.alignedCues.length} 句对齐字幕（按 Alt+Shift+S / 右键或下方按钮即可直接复用，无需重新识别）`;
    }
    renderTabState();
    renderCaptureState();

    if (!currentTabState?.alignedCues?.length) {
      const restored = await chrome.runtime.sendMessage({
        type: 'TRY_RESTORE_CACHED_SUBTITLES',
        tabId: currentTabId,
      }).catch(() => null);
      if (restored?.restored) {
        const refreshed = await chrome.runtime.sendMessage({
          type: 'GET_TAB_STATE',
          tabId: currentTabId,
        }).catch(() => null);
        if (refreshed?.ok) {
          currentTabState = refreshed.state;
          if (Array.isArray(refreshed.state?.cues) && refreshed.state.cues.length > store.getState().cues.length) {
            store.loadPlatformCues(refreshed.state.cues);
            renderTranscript();
          }
          el.asrStatusText.textContent = `已自动恢复本课缓存的 ${restored.count} 句对齐字幕（点击开启或右键直接同步显示）`;
          renderTabState();
          renderCaptureState();
        }
      }
    }
  }

  await chrome.runtime.sendMessage({
    type: 'RELAY_TO_TAB',
    tabId: currentTabId,
    commandType: 'QUERY_STATE',
  }).catch(() => {});
}

function exportSubtitles(format) {
  const { cues } = store.getState();
  if (cues.length === 0) {
    el.asrStatusText.textContent = '当前没有可导出的字幕内容';
    return;
  }

  const meta = {
    title: currentTabState?.meta?.courseTitle || currentTabState?.meta?.documentTitle || '课程记录',
    teacher: currentTabState?.meta?.teacher || '',
    classroom: currentTabState?.meta?.classroom || '',
    exportedAt: new Date().toLocaleString(),
  };

  let content = '';
  let ext = format;
  if (format === 'srt') content = exportToSrt(cues);
  else if (format === 'vtt') content = exportToVtt(cues);
  else if (format === 'txt') content = exportToTxt(cues, meta);
  else {
    content = exportToMarkdown(cues, meta);
    ext = 'md';
  }

  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const filename = `${getCourseBaseName()}_字幕.${ext}`;
  chrome.downloads.download({ url, filename, saveAs: true }).finally(() => {
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  });
}

// Event wiring
el.tabButtons.forEach((btn) => {
  btn.addEventListener('click', () => switchTab(btn.dataset.tab));
});

el.btnRefreshSniff.addEventListener('click', () => refreshActiveTabState());

el.chkChaseFrame.addEventListener('change', () => {
  if (!currentTabId) return;
  chrome.runtime.sendMessage({
    type: 'RELAY_TO_TAB',
    tabId: currentTabId,
    commandType: 'SET_CHASE_ENABLED',
    payload: { enabled: el.chkChaseFrame.checked },
  }).catch(() => {});
});

el.chkRemoveWatermark.addEventListener('change', () => {
  void pushPageOptions();
});

el.btnSyncLiveNow.addEventListener('click', () => {
  if (!currentTabId) return;
  chrome.runtime.sendMessage({
    type: 'RELAY_TO_TAB',
    tabId: currentTabId,
    commandType: 'SYNC_LIVE_NOW',
  }).catch(() => {});
});

el.btnCancelExport.addEventListener('click', () => {
  activeExportAbort?.abort();
  activeOfflineSubAbort?.abort();
});

el.btnOfflineFileSub.addEventListener('click', () => {
  el.inputOfflineMediaFile.value = '';
  el.inputOfflineMediaFile.click();
});

el.inputOfflineMediaFile.addEventListener('change', () => {
  const file = el.inputOfflineMediaFile.files?.[0];
  if (file) {
    void runOfflineAlignedSubtitles({ file });
  }
});

el.btnCancelOfflineSub.addEventListener('click', () => {
  activeOfflineSubAbort?.abort();
});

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

async function stopSidepanelAudioCapture() {
  const cap = sidepanelAudioCapture;
  sidepanelAudioCapture = null;
  if (!cap) return;
  try { cap.workletNode?.disconnect(); } catch {}
  try { cap.scriptNode?.disconnect(); } catch {}
  try { cap.sourceNode?.disconnect(); } catch {}
  try {
    if (cap.audioCtx && cap.audioCtx.state !== 'closed') {
      await cap.audioCtx.close();
    }
  } catch {}
  try { cap.mediaStream?.getTracks().forEach((t) => t.stop()); } catch {}
  renderCaptureState();
}

async function startDisplayMediaAsrFallback({ tabId, config }) {
  const mediaStream = await navigator.mediaDevices.getDisplayMedia({
    video: true,
    audio: {
      suppressLocalAudioPlayback: false,
    },
  });

  // 只需要音频轨，立即释放视频轨
  mediaStream.getVideoTracks().forEach((t) => t.stop());
  const audioTracks = mediaStream.getAudioTracks();
  if (audioTracks.length === 0) {
    mediaStream.getTracks().forEach((t) => t.stop());
    throw new Error('未获取到音频：请在共享弹窗底部勾选“同时共享标签页音频”后重试');
  }

  let audioCtx = null;
  let sourceNode = null;
  let workletNode = null;
  let scriptNode = null;

  try {
    const startResp = await chrome.runtime.sendMessage({
      type: 'START_EXTERNAL_ASR',
      tabId,
      config,
    });
    if (startResp && startResp.ok === false) {
      throw new Error(startResp.error || '启动识别引擎失败');
    }

    audioCtx = new AudioContext();
    if (audioCtx.state === 'suspended') await audioCtx.resume();
    sourceNode = audioCtx.createMediaStreamSource(mediaStream);
    const inputRate = audioCtx.sampleRate || 48000;

    const pushFloatFrame = (floatChunk) => {
      if (!sidepanelAudioCapture || !floatChunk || !floatChunk.length) return;
      const pcm16 = downsampleFloat32ToInt16(floatChunk, inputRate, 16000);
      chrome.runtime.sendMessage({
        type: 'OFFSCREEN_PUSH_PCM',
        pcmBase64: int16ToBase64(pcm16),
      }).catch(() => {});
    };

    try {
      await audioCtx.audioWorklet.addModule(chrome.runtime.getURL('offscreen/pcm-worklet.js'));
      workletNode = new AudioWorkletNode(audioCtx, 'pcm-capture-processor');
      workletNode.port.onmessage = (e) => pushFloatFrame(e.data);
      sourceNode.connect(workletNode);
    } catch {
      scriptNode = audioCtx.createScriptProcessor(4096, 1, 1);
      scriptNode.onaudioprocess = (e) => pushFloatFrame(e.inputBuffer.getChannelData(0));
      sourceNode.connect(scriptNode);
      scriptNode.connect(audioCtx.destination);
    }

    sidepanelAudioCapture = {
      mediaStream,
      audioCtx,
      sourceNode,
      workletNode,
      scriptNode,
    };

    audioTracks[0].addEventListener('ended', async () => {
      await stopSidepanelAudioCapture();
      await chrome.runtime.sendMessage({ type: 'STOP_EXTERNAL_ASR' }).catch(() => {});
      el.asrStatusText.textContent = '已停止共享并关闭实时字幕';
    }, { once: true });

    renderCaptureState();
  } catch (err) {
    try { workletNode?.disconnect(); } catch {}
    try { scriptNode?.disconnect(); } catch {}
    try { sourceNode?.disconnect(); } catch {}
    try { if (audioCtx && audioCtx.state !== 'closed') await audioCtx.close(); } catch {}
    try { mediaStream.getTracks().forEach((t) => t.stop()); } catch {}
    await chrome.runtime.sendMessage({ type: 'STOP_EXTERNAL_ASR' }).catch(() => {});
    throw err;
  }
}

async function startDisplayMediaRecordingFallback({ audioOnly, filenameBase }) {
  const mediaStream = await navigator.mediaDevices.getDisplayMedia({
    video: true,
    audio: true,
  });
  if (audioOnly) {
    mediaStream.getVideoTracks().forEach((t) => t.stop());
    if (mediaStream.getAudioTracks().length === 0) {
      mediaStream.getTracks().forEach((t) => t.stop());
      throw new Error('未获取到音频：请在共享弹窗底部勾选“同时共享标签页音频”');
    }
  }

  const candidates = audioOnly
    ? ['audio/webm;codecs=opus', 'audio/webm']
    : ['video/mp4;codecs=avc1,mp4a.40.2', 'video/webm;codecs=vp9,opus', 'video/webm'];
  const mimeType = candidates.find((m) => MediaRecorder.isTypeSupported(m)) || '';
  const recorder = mimeType ? new MediaRecorder(mediaStream, { mimeType }) : new MediaRecorder(mediaStream);
  const chunks = [];

  recorder.ondataavailable = (e) => {
    if (e.data && e.data.size > 0) chunks.push(e.data);
  };

  recorder.onstop = () => {
    const type = recorder.mimeType || (audioOnly ? 'audio/webm' : 'video/webm');
    const ext = type.includes('mp4') ? 'mp4' : 'webm';
    const blob = new Blob(chunks, { type });
    const url = URL.createObjectURL(blob);
    chrome.downloads.download({
      url,
      filename: `${sanitizeFilename(filenameBase)}.${ext}`,
      saveAs: true,
    }).finally(() => {
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    });
    mediaStream.getTracks().forEach((t) => t.stop());
    sidepanelRecorder = null;
    renderCaptureState();
  };

  const trackToWatch = audioOnly ? mediaStream.getAudioTracks()[0] : mediaStream.getVideoTracks()[0];
  trackToWatch?.addEventListener('ended', () => {
    if (recorder.state !== 'inactive') recorder.stop();
  }, { once: true });

  recorder.start(1000);
  sidepanelRecorder = recorder;
  renderCaptureState();
}

async function resolveCurrentTabId() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab?.id) currentTabId = tab.id;
  return currentTabId;
}

el.btnRecordTabVideo.addEventListener('click', async () => {
  const filenameBase = `${getCourseBaseName()}_录制`;
  const tabId = currentTabId || (await resolveCurrentTabId());
  if (!tabId) return;
  const resp = await chrome.runtime.sendMessage({
    type: 'START_TAB_RECORDING',
    tabId,
    audioOnly: false,
    filenameBase,
  });
  if (resp?.needsDisplayMediaFallback) {
    try {
      await startDisplayMediaRecordingFallback({ audioOnly: false, filenameBase });
    } catch (err) {
      el.exportProgressCard.classList.remove('hidden');
      el.exportProgressText.textContent = err?.message || '启动录制失败';
    }
    return;
  }
  if (resp && !resp.ok) {
    el.exportProgressCard.classList.remove('hidden');
    el.exportProgressText.textContent = resp.error || '启动录制失败';
  }
});

el.btnRecordTabAudio.addEventListener('click', async () => {
  const filenameBase = `${getCourseBaseName()}_音频`;
  const tabId = currentTabId || (await resolveCurrentTabId());
  if (!tabId) return;
  const resp = await chrome.runtime.sendMessage({
    type: 'START_TAB_RECORDING',
    tabId,
    audioOnly: true,
    filenameBase,
  });
  if (resp?.needsDisplayMediaFallback) {
    try {
      await startDisplayMediaRecordingFallback({ audioOnly: true, filenameBase });
    } catch (err) {
      el.exportProgressCard.classList.remove('hidden');
      el.exportProgressText.textContent = err?.message || '启动音频录制失败';
    }
    return;
  }
  if (resp && !resp.ok) {
    el.exportProgressCard.classList.remove('hidden');
    el.exportProgressText.textContent = resp.error || '启动音频录制失败';
  }
});

el.btnStopTabRecording.addEventListener('click', async () => {
  if (sidepanelRecorder && sidepanelRecorder.state !== 'inactive') {
    sidepanelRecorder.stop();
  }
  await chrome.runtime.sendMessage({ type: 'STOP_TAB_RECORDING' }).catch(() => {});
});

el.btnToggleSubtitles.addEventListener('click', async () => {
  const isAsrActive =
    (currentCapture.state === 'active' && currentCapture.mode === 'asr') ||
    Boolean(sidepanelAudioCapture);
  if (isAsrActive) {
    await stopSidepanelAudioCapture();
    await chrome.runtime.sendMessage({ type: 'STOP_LIVE_SUBTITLE' }).catch(() => {});
    el.asrStatusText.textContent = '已停止实时字幕';
    return;
  }

  const tabId = currentTabId || (await resolveCurrentTabId());
  if (!tabId) return;

  if (currentTabState?.timedSubtitleActive) {
    await chrome.runtime.sendMessage({
      type: 'STOP_TIMED_SUBTITLES',
      tabId,
      status: '',
    }).catch(() => {});
    el.asrStatusText.textContent = '已关闭对齐字幕显示';
    return;
  }

  if (Array.isArray(currentTabState?.alignedCues) && currentTabState.alignedCues.length > 0) {
    void pushOverlayOptions();
    const res = await chrome.runtime.sendMessage({
      type: 'SET_ALIGNED_SUBTITLES',
      tabId,
      cues: currentTabState.alignedCues,
      autoPlay: true,
      status: `已复用已生成的对齐字幕（共 ${currentTabState.alignedCues.length} 句 · 随视频同步）`,
    }).catch(() => null);
    if (res?.ok) {
      el.asrStatusText.textContent = `正在复用已生成的对齐字幕（共 ${currentTabState.alignedCues.length} 句 · 随视频进度同步）`;
    }
    return;
  }

  const config = readAsrConfigFromForm();
  if (config.mode === 'openai-compatible') {
    await ensureEndpointHostPermission(config.endpoint);
  }
  void saveAsrSettings({ silent: true });
  void pushOverlayOptions();

  el.asrStatusText.textContent = '正在启动音频捕获...';
  const resp = await chrome.runtime.sendMessage({
    type: 'START_LIVE_SUBTITLE',
    tabId,
    config,
  });

  if (resp?.needsDisplayMediaFallback) {
    try {
      el.asrStatusText.textContent = '请在弹出的窗口中选择当前课程标签页并勾选「同时共享标签页音频」...';
      await startDisplayMediaAsrFallback({ tabId, config });
      el.asrStatusText.textContent =
        `侧栏共享模式运行中（后台捕获回退原因：${resp.error || '未获得 activeTab 授权'}；关闭侧栏会中断，在课程页按 Alt+Shift+S 或右键开启即可后台常驻）`;
    } catch (err) {
      el.asrStatusText.textContent = `启动失败：${err?.message || String(err)}`;
    }
    return;
  }

  if (resp?.ok) {
    el.asrStatusText.textContent = '后台常驻实时字幕已开启（关闭侧边栏字幕仍会继续运行）';
  } else if (resp && !resp.ok) {
    el.asrStatusText.textContent = `启动失败：${resp.error}`;
  }
});

el.chkOverlayVisible.addEventListener('change', () => pushOverlayOptions());
el.rangeOverlayFont.addEventListener('input', () => pushOverlayOptions());

el.btnLoadPlatformCaptions.addEventListener('click', async () => {
  const cues = currentTabState?.platformCues || [];
  if (cues.length === 0) return;
  store.loadPlatformCues(cues);
  renderTranscript();
  if (currentTabId) {
    await chrome.runtime.sendMessage({
      type: 'SET_ALIGNED_SUBTITLES',
      tabId: currentTabId,
      cues,
      autoPlay: true,
      status: `已导入平台字幕（共 ${cues.length} 句 · 随视频同步）`,
    }).catch(() => {});
  }
  el.asrStatusText.textContent = `已导入平台原生字幕 ${cues.length} 条并开启随视频同步显示`;
});

el.inputTranscriptSearch.addEventListener('input', () => renderTranscript());

el.btnClearTranscript.addEventListener('click', () => {
  prePolishCues = null;
  el.btnRevertPolish?.classList.add('hidden');
  store.clear();
  renderTranscript();
  if (currentTabId) {
    chrome.runtime.sendMessage({ type: 'CLEAR_TAB_CUES', tabId: currentTabId }).catch(() => {});
  }
});

async function syncPolishedCuesToTab(cues, status) {
  if (!currentTabId || !cues.length) return;
  const cacheKeys = [];
  const stream = currentTabState?.streams?.find((s) => !s.likelySilent) || currentTabState?.streams?.[0];
  if (stream?.fullUrl) {
    cacheKeys.push(`stream:${String(stream.fullUrl).split('?')[0]}`);
  }
  await chrome.runtime.sendMessage({
    type: 'SET_ALIGNED_SUBTITLES',
    tabId: currentTabId,
    cues,
    autoPlay: true,
    cacheKey: cacheKeys,
    status,
  }).catch(() => {});
}

el.btnPolishTranscript?.addEventListener('click', async () => {
  if (activePolishAbort) {
    activePolishAbort.abort();
    return;
  }
  const { cues } = store.getState();
  if (!cues || cues.length === 0) {
    el.asrStatusText.textContent = '请先生成、导入或加载字幕后再使用 AI 润色';
    return;
  }
  const llmCfg = await saveLlmSettings({ silent: true });
  if (!llmCfg.endpoint) {
    el.asrStatusText.textContent = '请先在「设置与诊断」填写 LLM 服务地址';
    switchTab('settings');
    return;
  }
  const granted = await ensureEndpointHostPermission(llmCfg.endpoint);
  if (!granted) {
    el.asrStatusText.textContent = `未授予 ${llmCfg.endpoint} 访问权限`;
    return;
  }

  if (!prePolishCues) {
    prePolishCues = cues.map((c) => ({ ...c }));
  }
  const controller = new AbortController();
  activePolishAbort = controller;
  el.btnPolishTranscript.textContent = '停止润色';
  el.btnRevertPolish?.classList.add('hidden');

  try {
    const asrCfg = readAsrConfigFromForm();
    const res = await polishCuesWithLlm({
      cues,
      config: llmCfg,
      courseTitle: currentTabState?.meta?.courseTitle || '',
      hotwords: asrCfg.hotwords || '',
      signal: controller.signal,
      onPartialCues(partial) {
        store.loadPlatformCues(partial);
        renderTranscript();
      },
      onProgress(p) {
        el.asrStatusText.textContent = p.message || 'AI 润色中...';
      },
    });
    store.loadPlatformCues(res.cues);
    renderTranscript();
    el.btnRevertPolish?.classList.remove('hidden');
    await syncPolishedCuesToTab(res.cues, `AI 润色已完成（共 ${res.cues.length} 句）`);
  } catch (err) {
    if (err?.name === 'AbortError') {
      el.asrStatusText.textContent = '已停止 AI 润色';
    } else {
      el.asrStatusText.textContent = `AI 润色失败：${err?.message || String(err)}`;
    }
    if (prePolishCues) el.btnRevertPolish?.classList.remove('hidden');
  } finally {
    if (activePolishAbort === controller) {
      activePolishAbort = null;
      el.btnPolishTranscript.textContent = '✨ AI 润色';
    }
  }
});

el.btnRevertPolish?.addEventListener('click', async () => {
  if (!prePolishCues || prePolishCues.length === 0) return;
  const restored = prePolishCues.map((c) => ({ ...c }));
  prePolishCues = null;
  store.loadPlatformCues(restored);
  renderTranscript();
  el.btnRevertPolish.classList.add('hidden');
  el.asrStatusText.textContent = `已还原润色前原文（${restored.length} 句）`;
  await syncPolishedCuesToTab(restored, `已还原润色前原文（共 ${restored.length} 句）`);
});

el.exportSubButtons.forEach((btn) => {
  btn.addEventListener('click', () => exportSubtitles(btn.dataset.exportSub));
});

el.btnGenerateNotes?.addEventListener('click', async () => {
  if (activeNotesAbort) {
    activeNotesAbort.abort();
    return;
  }
  const { cues } = store.getState();
  if (!cues || cues.length === 0) {
    el.asrStatusText.textContent = '请先生成、导入或加载逐字稿后再生成课堂讲义';
    return;
  }
  const llmCfg = await saveLlmSettings({ silent: true });
  if (!llmCfg.endpoint) {
    el.asrStatusText.textContent = '请先在「设置与诊断」填写 LLM 服务地址';
    switchTab('settings');
    return;
  }
  const granted = await ensureEndpointHostPermission(llmCfg.endpoint);
  if (!granted) {
    el.asrStatusText.textContent = `未授予 ${llmCfg.endpoint} 访问权限`;
    return;
  }

  const controller = new AbortController();
  activeNotesAbort = controller;
  el.btnGenerateNotes.textContent = '停止生成讲义';

  try {
    const asrCfg = readAsrConfigFromForm();
    const lastEndMs = cues[cues.length - 1]?.endMs || 0;
    const result = await generateLectureNotesWithLlm({
      cues,
      config: llmCfg,
      meta: {
        courseTitle: currentTabState?.meta?.courseTitle || currentTabState?.meta?.documentTitle || '',
        teacher: currentTabState?.meta?.teacher || '',
        classroom: currentTabState?.meta?.classroom || '',
        duration: lastEndMs > 0 ? formatClockTime(lastEndMs) : '',
      },
      hotwords: asrCfg.hotwords || '',
      signal: controller.signal,
      onProgress(p) {
        el.asrStatusText.textContent = p.message || '正在生成课堂讲义...';
      },
    });

    const blob = new Blob([result.markdown], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const filename = `${getCourseBaseName()}_课堂讲义.md`;
    chrome.downloads.download({ url, filename, saveAs: true }).finally(() => {
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    });
    el.asrStatusText.textContent = `课堂讲义已生成 (${result.charCount} 字)，正在保存 ${filename}`;
  } catch (err) {
    if (err?.name === 'AbortError') {
      el.asrStatusText.textContent = '已停止生成课堂讲义';
    } else {
      el.asrStatusText.textContent = `生成课堂讲义失败：${err?.message || String(err)}`;
    }
  } finally {
    if (activeNotesAbort === controller) {
      activeNotesAbort = null;
      el.btnGenerateNotes.textContent = '📝 生成讲义 .MD';
    }
  }
});

el.selectAsrMode.addEventListener('change', () => {
  const mode = el.selectAsrMode.value;
  if (mode === 'dashscope-qwen-realtime') {
    if (!el.inputAsrEndpoint.value.includes('dashscope')) {
      el.inputAsrEndpoint.value = 'wss://dashscope.aliyuncs.com/api-ws/v1/realtime?model=qwen3-asr-flash-realtime';
    }
    if (!el.inputAsrModel.value || !el.inputAsrModel.value.includes('qwen3-asr')) {
      el.inputAsrModel.value = 'qwen3-asr-flash-realtime';
    }
  } else if (mode === 'openai-compatible' && el.inputAsrEndpoint.value.startsWith('ws')) {
    el.inputAsrEndpoint.value = 'http://127.0.0.1:8000/v1/audio/transcriptions';
    el.inputAsrModel.value = 'Qwen/Qwen3-ASR-1.7B';
  }
  syncModeVisibility();
  scheduleAutoSaveAsrSettings(true);
});
el.selectOfflineModel.addEventListener('change', () => {
  if (el.selectAsrMode.value === 'sherpa-wasm') {
    selectedSherpaModel = el.selectOfflineModel.value;
  } else if (el.selectAsrMode.value === 'offline-wasm') {
    selectedWhisperModel = el.selectOfflineModel.value;
  }
  scheduleAutoSaveAsrSettings(true);
});
el.selectOfflineMirror.addEventListener('change', () => scheduleAutoSaveAsrSettings(true));
el.selectOfflineDevice.addEventListener('change', () => scheduleAutoSaveAsrSettings(true));
el.selectAsrLanguage.addEventListener('change', () => scheduleAutoSaveAsrSettings(true));
el.inputAsrEndpoint.addEventListener('input', () => scheduleAutoSaveAsrSettings(false));
el.inputAsrModel.addEventListener('input', () => scheduleAutoSaveAsrSettings(false));
el.inputAsrApiKey.addEventListener('input', () => scheduleAutoSaveAsrSettings(false));

el.selectAsrPreset.addEventListener('change', () => {
  const preset = PRESETS[el.selectAsrPreset.value];
  if (!preset) return;
  el.selectAsrMode.value = preset.mode;
  el.inputAsrEndpoint.value = preset.endpoint;
  el.inputAsrModel.value = preset.model;
  el.selectAsrLanguage.value = preset.language;
  syncModeVisibility();
  scheduleAutoSaveAsrSettings(true);
});

el.btnPreloadModel.addEventListener('click', async () => {
  const config = await saveAsrSettings();
  el.btnPreloadModel.disabled = true;
  el.modelProgressBar.classList.remove('hidden');
  el.modelProgressBar.removeAttribute('value');
  el.settingsStatusText.textContent = '正在准备下载离线模型...';
  try {
    const resp = await chrome.runtime.sendMessage({
      type: 'PRELOAD_OFFLINE_MODEL',
      config,
    });
    if (resp?.ok) {
      el.modelProgressBar.max = 100;
      el.modelProgressBar.value = 100;
      el.settingsStatusText.textContent = `离线模型已就绪 (${resp.model} · ${String(resp.device || 'wasm').toUpperCase()})`;
      await refreshOfflineCacheStatus();
    } else {
      el.settingsStatusText.textContent = `模型下载失败：${resp?.error || '未知错误'}`;
    }
  } catch (err) {
    el.settingsStatusText.textContent = `模型下载失败：${err?.message || String(err)}`;
  } finally {
    el.btnPreloadModel.disabled = false;
  }
});

el.btnSaveSettings.addEventListener('click', async () => {
  const cfg = readAsrConfigFromForm();
  if (cfg.mode === 'openai-compatible') {
    const granted = await ensureEndpointHostPermission(cfg.endpoint);
    if (!granted) {
      await saveAsrSettings({ silent: true });
      el.settingsStatusText.textContent = `配置已保存，但未授予 ${cfg.endpoint} 域名访问权限（可能触发 Failed to fetch）`;
      return;
    }
  }
  await saveAsrSettings();
});

async function testWebSocketEndpoint(wsUrl, protocols) {
  await new Promise((resolve, reject) => {
    const ws = protocols ? new WebSocket(wsUrl, protocols) : new WebSocket(wsUrl);
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try { ws.close(); } catch {}
        reject(new Error(`连接超时 (4s): ${wsUrl}`));
      }
    }, 4000);
    ws.onopen = () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        try { ws.close(); } catch {}
        resolve();
      }
    };
    ws.onerror = () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`WebSocket 握手失败: ${wsUrl}`));
      }
    };
  });
}

el.btnTestAsrEndpoint.addEventListener('click', async () => {
  const cfg = readAsrConfigFromForm();
  if (cfg.mode === 'openai-compatible') {
    const granted = await ensureEndpointHostPermission(cfg.endpoint);
    if (!granted) {
      el.settingsStatusText.textContent = `测试终止：未授予 ${cfg.endpoint} 访问权限`;
      return;
    }
  }
  await saveAsrSettings({ silent: true });
  el.btnTestAsrEndpoint.disabled = true;
  el.settingsStatusText.textContent = '正在测试连接...';

  try {
    if (cfg.mode === 'openai-compatible') {
      let targetUrl;
      try {
        targetUrl = new URL(cfg.endpoint);
      } catch {
        el.settingsStatusText.textContent = `连接失败：无效的接口 URL (${cfg.endpoint || '空'})`;
        return;
      }

      const probePath = cfg.endpoint.includes('/v1/') ? '/v1/models' : '/';
      const probeUrl = `${targetUrl.origin}${probePath}`;
      const headers = cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {};
      const isLoopbackHost =
        targetUrl.hostname === '127.0.0.1' ||
        targetUrl.hostname === 'localhost' ||
        targetUrl.hostname === '[::1]';

      const probeOnce = async (url) => {
        const init = {
          method: 'GET',
          headers,
          signal: AbortSignal.timeout(5000),
        };
        if (isLoopbackHost) {
          init.targetAddressSpace = 'loopback';
        }
        try {
          return await fetch(url, init);
        } catch (err) {
          if (
            isLoopbackHost &&
            err instanceof TypeError &&
            /targetAddressSpace|enum/i.test(err.message || '')
          ) {
            delete init.targetAddressSpace;
            return fetch(url, init);
          }
          throw err;
        }
      };

      let resp;
      let usedUrl = probeUrl;
      let localhostFailedWithTypeError = false;
      try {
        resp = await probeOnce(probeUrl);
      } catch (err) {
        if (err instanceof TypeError && targetUrl.hostname === 'localhost') {
          localhostFailedWithTypeError = true;
          const ipv4Origin = `${targetUrl.protocol}//127.0.0.1${targetUrl.port ? `:${targetUrl.port}` : ''}`;
          const altProbeUrl = `${ipv4Origin}${probePath}`;
          try {
            resp = await probeOnce(altProbeUrl);
            usedUrl = altProbeUrl;
          } catch (altErr) {
            el.settingsStatusText.textContent = `连接失败：${probeUrl} 与 ${altProbeUrl} 均无法访问 (${altErr?.message || String(altErr)})，请检查 WSL2 vLLM 是否运行及端口是否正确`;
            return;
          }
        } else {
          el.settingsStatusText.textContent = `连接失败 (${probeUrl}): ${err?.message || String(err)}`;
          return;
        }
      }

      if (!resp.ok) {
        const body = await resp.text().catch(() => '');
        el.settingsStatusText.textContent = `探测返回 HTTP ${resp.status} (${usedUrl})${body ? `: ${body.slice(0, 80)}` : ''}`;
        return;
      }

      const contentType = resp.headers.get('content-type') || '';
      if (contentType.includes('json')) {
        const data = await resp.json().catch(() => null);
        if (Array.isArray(data?.data)) {
          const ids = data.data.map((m) => m?.id).filter(Boolean);
          const matched = !cfg.model || ids.includes(cfg.model);
          const swapHint = localhostFailedWithTypeError
            ? '；localhost 失败但 127.0.0.1 可通，建议将地址改为 127.0.0.1'
            : '';
          const matchHint = matched
            ? ''
            : `；警告：当前配置模型 "${cfg.model}" 不在服务端列表中`;
          el.settingsStatusText.textContent = `连接成功 (${usedUrl})，可用模型: ${ids.join(', ') || '无'}${matchHint}${swapHint}`;
          return;
        }
      }
      el.settingsStatusText.textContent = `连接成功 (${usedUrl} · HTTP ${resp.status})${localhostFailedWithTypeError ? '（localhost 失败但 127.0.0.1 可通，建议改用 127.0.0.1）' : ''}`;
      return;
    }

    if (cfg.mode === 'local-ws' || cfg.mode === 'deepgram-ws') {
      if (!cfg.endpoint || !cfg.endpoint.startsWith('ws')) {
        el.settingsStatusText.textContent = `连接失败：无效 WebSocket 地址 (${cfg.endpoint || '空'})`;
        return;
      }
      if (cfg.mode === 'deepgram-ws' && !cfg.apiKey) {
        el.settingsStatusText.textContent = '连接失败：Deepgram 模式需要填写 API Key';
        return;
      }
      const wsUrl = cfg.mode === 'deepgram-ws'
        ? `${cfg.endpoint}?model=${encodeURIComponent(cfg.model || 'nova-2')}`
        : cfg.endpoint;
      const protocols = cfg.mode === 'deepgram-ws' ? ['token', cfg.apiKey] : undefined;
      await testWebSocketEndpoint(wsUrl, protocols);
      el.settingsStatusText.textContent = `WebSocket 连通成功 (${cfg.endpoint})`;
      return;
    }

    if (cfg.mode === 'dashscope-qwen-realtime') {
      const hasWs = Boolean(cfg.endpoint && cfg.endpoint.startsWith('wss://'));
      const hasKey = Boolean(cfg.apiKey);
      if (!hasWs || !hasKey) {
        el.settingsStatusText.textContent = `校验未通过：${!hasWs ? '需要 wss:// 开头的百炼地址；' : ''}${!hasKey ? '需要填写百炼 API Key' : ''}`;
        return;
      }
      el.settingsStatusText.textContent = `配置校验通过 (${cfg.endpoint} · 已填 API Key，开启实时字幕时将注入鉴权头建立流式连接)`;
      return;
    }

    // sherpa-wasm / offline-wasm
    const mirror = cfg.mirrorHost || 'https://hf-mirror.com/';
    let mirrorStatus = '';
    try {
      let r = await fetch(mirror, { method: 'HEAD', signal: AbortSignal.timeout(5000) });
      if (!r.ok && r.status === 405) {
        r = await fetch(mirror, { method: 'GET', signal: AbortSignal.timeout(5000) });
      }
      mirrorStatus = r.ok ? `镜像可达 (${mirror} · HTTP ${r.status})` : `镜像返回 HTTP ${r.status} (${mirror})`;
    } catch (err) {
      mirrorStatus = `镜像不可达 (${mirror}): ${err?.message || String(err)}`;
    }
    const cacheResp = await chrome.runtime.sendMessage({ type: 'GET_OFFLINE_CACHE_STATUS' }).catch(() => null);
    const st = cacheResp?.status;
    const cacheText = st?.supported
      ? `本地已缓存 ${st.fileCount} 个文件 (${formatBytes(st.totalBytes)})`
      : '无本地缓存信息';
    el.settingsStatusText.textContent = `${mirrorStatus}；${cacheText}`;
  } catch (err) {
    el.settingsStatusText.textContent = `测试失败：${err?.message || String(err)}`;
  } finally {
    el.btnTestAsrEndpoint.disabled = false;
  }
});

el.btnClearModelCache.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'CLEAR_OFFLINE_CACHE' }).catch(() => {});
  el.settingsStatusText.textContent = '已清理离线模型缓存';
  await refreshOfflineCacheStatus();
});

el.selectLlmPreset?.addEventListener('change', () => {
  const preset = LLM_PRESETS.find((p) => p.id === el.selectLlmPreset.value);
  if (!preset) return;
  el.inputLlmEndpoint.value = preset.endpoint;
  el.inputLlmModel.value = preset.model;
  void saveLlmSettings({ silent: true });
});

el.btnOpenUsstAiLogin?.addEventListener('click', () => {
  chrome.tabs.create({ url: 'https://ai.usst.edu.cn/' });
  if (el.llmSettingsStatusText) {
    el.llmSettingsStatusText.textContent = '已打开 ai.usst.edu.cn，登录完成后切回点击「2. 自动同步我的 Key」';
  }
});

function maskKeyForDisplay(key) {
  const s = String(key || '').trim();
  if (s.length <= 10) return '****';
  return `${s.slice(0, 6)}...${s.slice(-4)}`;
}

el.btnSyncUsstAiKey?.addEventListener('click', async () => {
  if (!el.btnSyncUsstAiKey) return;
  el.btnSyncUsstAiKey.disabled = true;
  el.llmSettingsStatusText.textContent = '正在从 ai.usst.edu.cn 读取个人 API Key...';
  try {
    const tabs = await chrome.tabs.query({ url: 'https://ai.usst.edu.cn/*' });
    if (!tabs.length || !tabs[0]?.id) {
      await chrome.tabs.create({ url: 'https://ai.usst.edu.cn/' });
      el.llmSettingsStatusText.textContent = '未检测到已打开的 ai.usst.edu.cn 页面，已为你打开，请登录后再点「自动同步我的 Key」';
      return;
    }

    const granted = await ensureEndpointHostPermission('https://ai.usst.edu.cn/');
    if (!granted) {
      el.llmSettingsStatusText.textContent = '未授予 ai.usst.edu.cn 访问权限，无法读取 Key';
      return;
    }

    const tabId = tabs[0].id;
    const execRead = async (createIfMissing) => {
      const results = await chrome.scripting.executeScript({
        target: { tabId },
        func: async (shouldCreate) => {
          const jwt = localStorage.getItem('token');
          if (!jwt) return { ok: false, notLoggedIn: true };
          const headers = { Authorization: `Bearer ${jwt}` };
          const getResp = await fetch('/api/v1/auths/api_key', { headers });
          if (!getResp.ok) {
            return { ok: false, error: `读取接口返回 HTTP ${getResp.status}` };
          }
          const getData = await getResp.json().catch(() => ({}));
          let apiKey = getData?.api_key || '';
          if (!apiKey && shouldCreate) {
            const postResp = await fetch('/api/v1/auths/api_key', { method: 'POST', headers });
            if (!postResp.ok) {
              return { ok: false, error: `创建 Key 失败 HTTP ${postResp.status}` };
            }
            const postData = await postResp.json().catch(() => ({}));
            apiKey = postData?.api_key || '';
          }
          if (!apiKey) return { ok: true, needsCreate: true };
          return { ok: true, apiKey };
        },
        args: [createIfMissing],
      });
      return results?.[0]?.result || { ok: false, error: '无法读取页面上下文' };
    };

    let res = await execRead(false);
    if (res.notLoggedIn) {
      await chrome.tabs.update(tabId, { active: true });
      el.llmSettingsStatusText.textContent = '检测到页面尚未登录，请先在打开的页面完成登录再点击同步';
      return;
    }
    if (res.ok && res.needsCreate) {
      const confirmed = window.confirm('你的 ai.usst.edu.cn 账号尚未创建个人 API Key，是否立即一键创建？');
      if (!confirmed) {
        el.llmSettingsStatusText.textContent = '已取消创建 API Key';
        return;
      }
      res = await execRead(true);
    }
    if (!res.ok || !res.apiKey) {
      el.llmSettingsStatusText.textContent = `✘ 同步失败：${res.error || '未获取到有效 Key'}`;
      return;
    }

    const usstPreset = LLM_PRESETS[0];
    el.selectLlmPreset.value = usstPreset.id;
    el.inputLlmEndpoint.value = usstPreset.endpoint;
    el.inputLlmApiKey.value = res.apiKey;

    const models = await fetchLlmModels({ endpoint: usstPreset.endpoint, apiKey: res.apiKey }).catch(() => []);
    const chosenModel = models.includes('DeepSeek-V4-Flash')
      ? 'DeepSeek-V4-Flash'
      : (models[0] || usstPreset.model);
    el.inputLlmModel.value = chosenModel;
    await saveLlmSettings({ silent: true });

    const modelNote = models.length > 0 ? `，可用 ${models.length} 个模型（已选 ${chosenModel}）` : `（已选 ${chosenModel}）`;
    el.llmSettingsStatusText.textContent = `✔ 已自动同步上理免费 Key (${maskKeyForDisplay(res.apiKey)})${modelNote}`;
  } catch (err) {
    el.llmSettingsStatusText.textContent = `✘ 自动同步失败：${err?.message || String(err)}`;
  } finally {
    el.btnSyncUsstAiKey.disabled = false;
  }
});

el.btnSaveLlmSettings?.addEventListener('click', async () => {
  const cfg = readLlmConfigFromForm();
  if (cfg.endpoint) {
    await ensureEndpointHostPermission(cfg.endpoint);
  }
  await saveLlmSettings();
});

el.btnTestLlmEndpoint?.addEventListener('click', async () => {
  const cfg = readLlmConfigFromForm();
  if (!cfg.endpoint) {
    el.llmSettingsStatusText.textContent = '请输入 LLM Endpoint 地址';
    return;
  }
  const granted = await ensureEndpointHostPermission(cfg.endpoint);
  if (!granted) {
    el.llmSettingsStatusText.textContent = `测试终止：未授予 ${cfg.endpoint} 域名访问权限`;
    return;
  }
  await saveLlmSettings({ silent: true });
  el.btnTestLlmEndpoint.disabled = true;
  el.llmSettingsStatusText.textContent = '正在测试 LLM 连接...';
  try {
    const res = await testLlmConnection(cfg, { signal: AbortSignal.timeout(15000) });
    el.llmSettingsStatusText.textContent = `✔ LLM 连通成功：${res.preview}`;
  } catch (err) {
    el.llmSettingsStatusText.textContent = `✘ 测试失败：${err?.message || String(err)}`;
  } finally {
    el.btnTestLlmEndpoint.disabled = false;
  }
});

el.btnCopyDiag.addEventListener('click', async () => {
  await navigator.clipboard.writeText(el.diagOutput.textContent || '{}');
  el.settingsStatusText.textContent = '诊断 JSON 已复制到剪贴板';
});

chrome.runtime.onMessage.addListener((message) => {
  if (message?.type === 'TAB_STATE_UPDATED' && message.tabId === currentTabId) {
    currentTabState = message.state;
    renderTabState();
    renderCaptureState();
  } else if (message?.type === 'CAPTURE_STATE_UPDATED') {
    currentCapture = message.capture || currentCapture;
    renderCaptureState();
  } else if (message?.type === 'MODEL_DOWNLOAD_PROGRESS') {
    const p = message.payload || {};
    if (p.status === 'ready') {
      el.modelProgressBar.max = 100;
      el.modelProgressBar.value = 100;
      el.subtitleModelProgress.classList.add('hidden');
      void refreshOfflineCacheStatus();
    } else if (p.status === 'status' && p.message) {
      el.settingsStatusText.textContent = p.message;
      el.asrStatusText.textContent = p.message;
    } else if (Number.isFinite(Number(p.progress))) {
      const pct = Math.max(0, Math.min(100, Math.round(Number(p.progress))));
      const fileLabel = p.file ? String(p.file).split('/').pop() : '模型权重';
      el.modelProgressBar.classList.remove('hidden');
      el.modelProgressBar.max = 100;
      el.modelProgressBar.value = pct;
      el.subtitleModelProgress.classList.remove('hidden');
      el.subtitleModelProgress.max = 100;
      el.subtitleModelProgress.value = pct;
      const msgText = `正在下载 ${fileLabel} (${pct}%)`;
      el.settingsStatusText.textContent = msgText;
      el.asrStatusText.textContent = msgText;
    }
  } else if (message?.type === 'SUBTITLE_UPDATE') {
    const p = message.payload || {};
    if (p.kind === 'status' && p.status) {
      el.asrStatusText.textContent = p.status;
    } else if (p.kind === 'error') {
      el.asrStatusText.textContent = `识别异常：${p.error}`;
      el.subtitleModelProgress.classList.add('hidden');
    } else if (p.kind === 'interim') {
      el.subtitleModelProgress.classList.add('hidden');
      store.upsertInterim(p.interimText, p.startMs);
      renderTranscript();
    } else if (p.kind === 'final') {
      el.subtitleModelProgress.classList.add('hidden');
      store.commitFinal({
        text: p.text,
        startMs: p.startMs,
        endMs: p.endMs,
        source: p.source,
      });
      renderTranscript();
    }
  } else if (message?.type === 'SYNC_LIVE_RESULT' && message.tabId === currentTabId) {
    const synced = message.payload?.synced || [];
    if (synced.length > 0) {
      const lag = Number(synced[0].beforeLag || 0).toFixed(1);
      el.courseSubtitle.textContent = `已将直播延迟从 ${lag}s 追平至最新`;
    }
  }
});

chrome.tabs.onActivated.addListener(() => {
  refreshActiveTabState();
});

window.addEventListener('pagehide', () => {
  if (sidepanelAudioCapture) {
    void stopSidepanelAudioCapture();
    chrome.runtime.sendMessage({ type: 'STOP_EXTERNAL_ASR' }).catch(() => {});
  }
});

loadSettings().then(refreshActiveTabState);
