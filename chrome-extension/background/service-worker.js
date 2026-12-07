import { parseSubtitleText } from '../vendor/usst-live-core/protocol/api-parser.js';
import { classifyMediaUrl, sanitizeFilename } from '../vendor/usst-live-core/protocol/live-constants.js';

const CAPTURE_KEY = 'captureSessionState';
const DEFAULT_CAPTURE = {
  state: 'idle', // idle | starting | active | stopping
  tabId: null,
  mode: null, // asr | record-video | record-audio
  captureSource: null, // offscreen-tab | sidepanel-display
};

const CONTEXT_MENU_TOGGLE_SUBTITLES = 'usst-toggle-live-subtitles';

function registerContextMenus() {
  if (!chrome.contextMenus) return;
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: CONTEXT_MENU_TOGGLE_SUBTITLES,
      title: 'USST 实时字幕：开启 / 停止（后台常驻）',
      contexts: ['page', 'video', 'frame'],
      documentUrlPatterns: ['https://live.usst.edu.cn/*'],
    });
  });
}

chrome.runtime.onInstalled?.addListener(() => {
  registerContextMenus();
});

chrome.runtime.onStartup?.addListener(() => {
  registerContextMenus();
});

if (chrome.action?.onClicked && chrome.sidePanel?.open) {
  chrome.action.onClicked.addListener(async (tab) => {
    if (tab?.windowId) {
      await chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
    }
  });
}

function tabKey(tabId) {
  return `tabState_${tabId}`;
}

function emptyTabState(tabId) {
  return {
    tabId,
    meta: {
      url: '',
      courseTitle: '',
      teacher: '',
      classroom: '',
      mode: 'unknown',
      currentTime: 0,
      duration: null,
      jwtTokenPreview: null,
    },
    streams: [],
    platformCues: [],
    cues: [],
    alignedCues: [],
    timedSubtitleActive: false,
    diagnostics: [],
    chaseEnabled: true,
    updatedAt: Date.now(),
  };
}

async function getTabState(tabId) {
  if (!tabId) return null;
  const key = tabKey(tabId);
  const res = await chrome.storage.session.get(key);
  return res[key] || emptyTabState(tabId);
}

async function setTabState(tabId, state) {
  if (!tabId) return;
  state.updatedAt = Date.now();
  await chrome.storage.session.set({ [tabKey(tabId)]: state });
  chrome.runtime.sendMessage({ type: 'TAB_STATE_UPDATED', tabId, state }).catch(() => {});
}

async function getCaptureState() {
  const res = await chrome.storage.session.get(CAPTURE_KEY);
  return res[CAPTURE_KEY] || { ...DEFAULT_CAPTURE };
}

async function setCaptureState(next) {
  await chrome.storage.session.set({ [CAPTURE_KEY]: next });
  chrome.runtime.sendMessage({ type: 'CAPTURE_STATE_UPDATED', capture: next }).catch(() => {});
}

async function ensureOffscreenDocument(reasons, justification) {
  const existing = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [chrome.runtime.getURL('offscreen/offscreen.html')],
  });
  if (existing.length > 0) return;
  await chrome.offscreen.createDocument({
    url: 'offscreen/offscreen.html',
    reasons,
    justification,
  });
}

async function setActionBadge(text, color = '#2563EB') {
  try {
    await chrome.action.setBadgeText({ text });
    if (text) {
      await chrome.action.setBadgeBackgroundColor({ color });
    }
  } catch {
    // ignore badge errors
  }
}

async function sendToTabSafe(tabId, message, options) {
  if (!tabId) return null;
  try {
    return options
      ? await chrome.tabs.sendMessage(tabId, message, options)
      : await chrome.tabs.sendMessage(tabId, message);
  } catch {
    return null;
  }
}

const ALIGNED_CACHE_KEY = 'usstAlignedSubCache';
const ALIGNED_CACHE_MAX = 12;

function buildTabCacheKeys(state) {
  const keys = [];
  for (const s of state?.streams || []) {
    if ((s.kind === 'mp4' || s.kind === 'audio') && s.fullUrl) {
      const norm = normalizeStreamKey(s.fullUrl);
      if (norm) keys.push(`stream:${norm}`);
    }
  }
  const url = String(state?.meta?.url || '').trim();
  const hash = String(state?.meta?.hash || '').trim();
  if (hash) keys.push(`hash:${hash}`);
  else if (url) keys.push(`url:${url}`);
  const title = String(state?.meta?.courseTitle || '').trim();
  const teacher = String(state?.meta?.teacher || '').trim();
  if (title) keys.push(`course:${title}|${teacher}`);
  return Array.from(new Set(keys));
}

async function saveAlignedSubCache(cacheKeys, cues) {
  const validKeys = Array.from(new Set((Array.isArray(cacheKeys) ? cacheKeys : [cacheKeys]).filter(Boolean)));
  if (validKeys.length === 0 || !Array.isArray(cues) || cues.length === 0) return;

  const compactCues = cues.slice(0, 2500).map((c, idx) => ({
    id: idx + 1,
    startMs: Math.max(0, Math.round(Number(c.startMs) || 0)),
    endMs: Math.max(0, Math.round(Number(c.endMs) || 0)),
    text: String(c.text || '').trim(),
    source: c.source || 'offline-mp4',
  })).filter((c) => c.text);
  if (compactCues.length === 0) return;

  const stored = await chrome.storage.local.get(ALIGNED_CACHE_KEY).catch(() => ({}));
  const list = Array.isArray(stored[ALIGNED_CACHE_KEY]) ? stored[ALIGNED_CACHE_KEY] : [];
  const filtered = list.filter((entry) => {
    if (!entry || !Array.isArray(entry.keys)) return false;
    return !entry.keys.some((k) => validKeys.includes(k));
  });
  filtered.unshift({
    keys: validKeys,
    updatedAt: Date.now(),
    cues: compactCues,
  });
  await chrome.storage.local.set({
    [ALIGNED_CACHE_KEY]: filtered.slice(0, ALIGNED_CACHE_MAX),
  }).catch(() => {});
}

async function lookupAlignedSubCache(state) {
  const tabKeys = buildTabCacheKeys(state);
  if (tabKeys.length === 0) return null;
  const stored = await chrome.storage.local.get(ALIGNED_CACHE_KEY).catch(() => ({}));
  const list = Array.isArray(stored[ALIGNED_CACHE_KEY]) ? stored[ALIGNED_CACHE_KEY] : [];
  for (const k of tabKeys) {
    const match = list.find((entry) => Array.isArray(entry?.keys) && entry.keys.includes(k) && Array.isArray(entry.cues) && entry.cues.length > 0);
    if (match) return match.cues;
  }
  return null;
}

async function setTimedSubtitlesForTab(tabId, { cues, active, status = '', cacheKey = null } = {}) {
  if (!tabId) return { ok: false, error: '缺少标签页 ID' };

  if (active) {
    const capture = await getCaptureState();
    if (capture.state === 'active' && capture.mode === 'asr' && capture.tabId === tabId) {
      await stopCaptureSession('OFFSCREEN_STOP_ASR');
    }
  }

  let savedState = null;
  await withTabStateLock(tabId, async () => {
    const st = await getTabState(tabId);
    if (!st) return;
    if (Array.isArray(cues)) {
      st.alignedCues = cues.slice();
      st.cues = cues.slice();
    }
    st.timedSubtitleActive = Boolean(active && Array.isArray(st.alignedCues) && st.alignedCues.length > 0);
    await setTabState(tabId, st);
    savedState = st;
  });

  if (!savedState) return { ok: false, error: '标签页状态不存在' };

  const stored = await chrome.storage.local.get('usstOverlayOptions').catch(() => ({}));
  const overlayOpts = { visible: true, ...(stored?.usstOverlayOptions || {}) };
  if (savedState.timedSubtitleActive) {
    await sendToTabSafe(tabId, { type: 'SET_OVERLAY_OPTIONS', payload: overlayOpts }, { frameId: 0 });
  }
  await sendToTabSafe(tabId, {
    type: 'SET_TIMED_SUBTITLES',
    cues: savedState.alignedCues,
    active: savedState.timedSubtitleActive,
    status,
  }, { frameId: 0 });
  await sendToTabSafe(tabId, {
    type: 'SET_TIMED_CLOCK_WATCH',
    payload: { enabled: savedState.timedSubtitleActive },
  });

  if (Array.isArray(cues) && cues.length > 0) {
    const allKeys = [...buildTabCacheKeys(savedState), ...(Array.isArray(cacheKey) ? cacheKey : [cacheKey])];
    void saveAlignedSubCache(allKeys, cues);
  }

  const captureAfter = await getCaptureState();
  if (savedState.timedSubtitleActive) {
    await setActionBadge('SRT', '#16A34A');
  } else if (captureAfter.state === 'idle') {
    await setActionBadge('');
  }

  return { ok: true, count: savedState.alignedCues.length, active: savedState.timedSubtitleActive };
}

function normalizeStreamKey(rawUrl) {
  const clean = String(rawUrl || '').trim();
  if (!clean) return '';
  try {
    const u = new URL(clean);
    ['auth_key', 'account_token', 'token', 'sign', 't', 'expires'].forEach((param) => {
      u.searchParams.delete(param);
    });
    const qs = u.searchParams.toString();
    return `${u.origin}${u.pathname}${qs ? `?${qs}` : ''}`;
  } catch {
    return clean.split('?')[0];
  }
}

const tabStateQueues = new Map();
const loggedWebReqKeys = new Set();
const seenWebReqExactUrls = new Set();

function withTabStateLock(tabId, fn) {
  if (!tabId) return Promise.resolve();
  const prev = tabStateQueues.get(tabId) || Promise.resolve();
  const next = prev.catch(() => {}).then(() => fn());
  const marker = next.catch(() => {});
  tabStateQueues.set(tabId, marker);
  marker.finally(() => {
    if (tabStateQueues.get(tabId) === marker) {
      tabStateQueues.delete(tabId);
    }
  });
  return next;
}

function clearWebReqTrackingForTab(tabId) {
  const prefix = `${tabId}|`;
  for (const key of loggedWebReqKeys) {
    if (key.startsWith(prefix)) loggedWebReqKeys.delete(key);
  }
  for (const key of seenWebReqExactUrls) {
    if (key.startsWith(prefix)) seenWebReqExactUrls.delete(key);
  }
}

function isGenericStreamName(name) {
  const s = String(name || '').trim();
  return !s || /^(媒体流|资源记录|网络流|页面播放器)\s*(\(#\d+\s*)?\(/i.test(s) || /^(媒体流|资源记录|网络流)\s*\(/i.test(s);
}

function mergeStreamEntry(existing, incoming) {
  const pickViewName =
    !isGenericStreamName(existing.viewName) && isGenericStreamName(incoming.viewName)
      ? existing.viewName
      : (incoming.viewName || existing.viewName);
  return {
    ...existing,
    ...incoming,
    viewNum: incoming.viewNum || existing.viewNum || 0,
    viewName: pickViewName,
    detectedAt: existing.detectedAt || Date.now(),
  };
}

function upsertStreamItem(streams, item) {
  if (!item?.fullUrl) return;
  const incomingKey = normalizeStreamKey(item.fullUrl);
  const incomingView = item.viewNum || 0;
  const idx = streams.findIndex((s) => {
    const sameUrl = normalizeStreamKey(s.fullUrl) === incomingKey;
    if (!sameUrl) return false;
    const existingView = s.viewNum || 0;
    return existingView === incomingView || existingView === 0 || incomingView === 0;
  });
  if (idx === -1) {
    streams.push({ ...item, detectedAt: Date.now() });
  } else {
    streams[idx] = mergeStreamEntry(streams[idx], item);
  }
}

function inferWebRequestStreamLabel(url, kind) {
  const u = String(url || '');
  const kindLabel = String(kind || 'media').toUpperCase();
  const ipcMatch = u.match(/CloudIPC-\d+-\d+-(\d+)/i);
  if (ipcMatch?.[1]) {
    return `机位 ${ipcMatch[1]} (${kindLabel})`;
  }
  const ivsMatch = u.match(/\/ivs\/\d+\/(\d+)/i);
  if (ivsMatch?.[1]) {
    return `机位 ${ivsMatch[1]} (${kindLabel})`;
  }
  return `网络流 (${kindLabel})`;
}

function redactDiagnosticUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || ''));
    ['auth_key', 'account_token', 'token', 'jwt_token', 'access_token'].forEach((k) => {
      if (u.searchParams.has(k)) {
        u.searchParams.set(k, '***');
      }
    });
    return u.toString();
  } catch {
    return String(rawUrl || '').split('?')[0];
  }
}

async function handleSnifferEvent(tabId, eventType, payload) {
  if (!tabId) return;
  await withTabStateLock(tabId, async () => {
    const state = await getTabState(tabId);
    if (!state) return;

    if (eventType === 'STATE_SNAPSHOT' && payload) {
      const prev = state.meta || {};
      const acceptTopLevel = payload.isTopFrame !== false || !prev.url;
      state.meta = {
        ...prev,
        ...payload,
        url: acceptTopLevel ? (payload.url || prev.url || '') : prev.url,
        hash: acceptTopLevel ? (payload.hash || prev.hash || '') : prev.hash,
        documentTitle: acceptTopLevel ? (payload.documentTitle || prev.documentTitle || '') : prev.documentTitle,
        mode: acceptTopLevel
          ? (payload.mode && payload.mode !== 'unknown' ? payload.mode : (prev.mode || 'unknown'))
          : (prev.mode || payload.mode || 'unknown'),
        courseTitle: payload.courseTitle || prev.courseTitle || '',
        teacher: payload.teacher || prev.teacher || '',
        classroom: payload.classroom || prev.classroom || '',
      };
    } else if (eventType === 'META_UPDATE' && payload) {
      const prev = state.meta || {};
      state.meta = {
        ...prev,
        ...payload,
        courseTitle: payload.courseTitle || prev.courseTitle || '',
        teacher: payload.teacher || prev.teacher || '',
        classroom: payload.classroom || prev.classroom || '',
      };
    } else if (eventType === 'STREAM_FOUND' && payload?.fullUrl) {
      upsertStreamItem(state.streams, payload);
      if (!state.meta.mode || state.meta.mode === 'unknown') {
        const lower = String(payload.fullUrl).toLowerCase();
        if (payload.kind === 'mp4' && lower.includes('/vod/')) {
          state.meta.mode = 'vod';
        } else if (payload.kind === 'flv') {
          state.meta.mode = 'live';
        }
      }
    } else if (eventType === 'API_CAMERA_VIEWS' && Array.isArray(payload?.views)) {
      for (const v of payload.views) {
        upsertStreamItem(state.streams, v);
        if (!state.meta.mode || state.meta.mode === 'unknown') {
          const lower = String(v?.fullUrl || '').toLowerCase();
          if (v?.kind === 'mp4' && lower.includes('/vod/')) {
            state.meta.mode = 'vod';
          } else if (v?.kind === 'flv') {
            state.meta.mode = 'live';
          }
        }
      }
    } else if (eventType === 'CAPTION_TEXT_FOUND' && payload?.rawText) {
      const cues = parseSubtitleText(payload.rawText, payload.kind || '');
      if (cues.length > 0) {
        state.platformCues = cues;
      }
    } else if (eventType === 'DIAGNOSTIC_ENTRY' && payload) {
      state.diagnostics.push(payload);
      if (state.diagnostics.length > 80) {
        state.diagnostics = state.diagnostics.slice(-80);
      }
      const diagUrl = String(payload.url || '').toLowerCase();
      if ((!state.meta.mode || state.meta.mode === 'unknown') && (diagUrl.includes('/v1/vod/') || diagUrl.includes('lastplayinfobyteclid'))) {
        state.meta.mode = 'vod';
      }
    } else if (eventType === 'SYNC_LIVE_RESULT') {
      chrome.runtime.sendMessage({ type: 'SYNC_LIVE_RESULT', tabId, payload }).catch(() => {});
    }

    await setTabState(tabId, state);
  });
}

async function handleWebRequestMedia(tabId, url, kind, method = 'GET', contentType = '') {
  if (!tabId || tabId <= 0 || !url || url.startsWith('blob:')) return;
  const exactKey = `${tabId}|${url}`;
  const normKey = `${tabId}|${normalizeStreamKey(url)}`;
  if (seenWebReqExactUrls.has(exactKey) && loggedWebReqKeys.has(normKey)) {
    return;
  }
  seenWebReqExactUrls.add(exactKey);
  const firstForNormalized = !loggedWebReqKeys.has(normKey);
  if (firstForNormalized) {
    loggedWebReqKeys.add(normKey);
  }

  await withTabStateLock(tabId, async () => {
    const state = await getTabState(tabId);
    if (!state) return;

    upsertStreamItem(state.streams, {
      id: `webreq-${kind}-${url.slice(0, 48)}`,
      viewNum: 0,
      viewName: inferWebRequestStreamLabel(url, kind),
      fullUrl: url,
      kind,
      source: 'webRequest',
    });

    if (!state.meta.mode || state.meta.mode === 'unknown') {
      const lower = url.toLowerCase();
      if (kind === 'mp4' && lower.includes('/vod/')) {
        state.meta.mode = 'vod';
      } else if (kind === 'flv') {
        state.meta.mode = 'live';
      }
    }

    if (firstForNormalized) {
      state.diagnostics.push({
        ts: Date.now(),
        method: method || 'GET',
        url: redactDiagnosticUrl(url),
        status: null,
        contentType: contentType || '',
        kind,
        acao: '',
      });
      if (state.diagnostics.length > 80) {
        state.diagnostics = state.diagnostics.slice(-80);
      }
    }

    await setTabState(tabId, state);
  });
}

function isRestrictedTabUrl(url) {
  const u = String(url || '').toLowerCase();
  return (
    !u ||
    u.startsWith('chrome://') ||
    u.startsWith('edge://') ||
    u.startsWith('about:') ||
    u.startsWith('chrome-extension://')
  );
}

const DASHSCOPE_RULE_IDS = [9001, 9002];

async function setDashScopeWsAuthRule(apiKey) {
  if (!chrome.declarativeNetRequest?.updateSessionRules) {
    throw new Error('当前浏览器不支持 declarativeNetRequest 会话请求头注入');
  }
  const cleanKey = String(apiKey || '').trim();
  if (!cleanKey) {
    throw new Error('阿里云百炼 Qwen3-ASR Realtime 模式需要填写 API Key');
  }
  const requestHeaders = [
    { header: 'Authorization', operation: 'set', value: `Bearer ${cleanKey}` },
    { header: 'OpenAI-Beta', operation: 'set', value: 'realtime=v1' },
  ];
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: DASHSCOPE_RULE_IDS,
    addRules: [
      {
        id: 9001,
        priority: 1,
        action: { type: 'modifyHeaders', requestHeaders },
        condition: {
          urlFilter: '||dashscope.aliyuncs.com/api-ws/v1/realtime',
          resourceTypes: ['websocket'],
        },
      },
      {
        id: 9002,
        priority: 1,
        action: { type: 'modifyHeaders', requestHeaders },
        condition: {
          urlFilter: '||dashscope-intl.aliyuncs.com/api-ws/v1/realtime',
          resourceTypes: ['websocket'],
        },
      },
    ],
  });
}

async function clearDashScopeWsAuthRule() {
  if (!chrome.declarativeNetRequest?.updateSessionRules) return;
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: DASHSCOPE_RULE_IDS,
  });
}

async function startCaptureSession({ tabId, mode, reasons, justification, offscreenType, extra }) {
  const current = await getCaptureState();
  if (current.state === 'starting' || current.state === 'stopping') {
    throw new Error('捕获通道正在切换中，请稍候再试');
  }
  if (current.state === 'active') {
    throw new Error('当前已有活跃的音频/录屏捕获任务，请先停止');
  }

  const tab = await chrome.tabs.get(tabId);
  if (isRestrictedTabUrl(tab?.url)) {
    throw new Error('当前标签页是浏览器内部页面，请先切换到 live.usst.edu.cn 课程视频标签页后再开启');
  }

  await setCaptureState({ state: 'starting', tabId, mode });
  try {
    if (mode === 'asr' && extra?.config?.mode === 'dashscope-qwen-realtime') {
      await setDashScopeWsAuthRule(extra.config.apiKey);
    }

    await ensureOffscreenDocument(reasons, justification);
    const cleanupType = mode === 'asr' ? 'OFFSCREEN_STOP_ASR' : 'OFFSCREEN_STOP_RECORDING';
    await chrome.runtime.sendMessage({ type: cleanupType }).catch(() => {});

    const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
    const resp = await chrome.runtime.sendMessage({
      type: offscreenType,
      streamId,
      tabId,
      ...extra,
    });
    if (resp && resp.ok === false) {
      throw new Error(resp.error || 'Offscreen 启动失败');
    }

    await setCaptureState({ state: 'active', tabId, mode, captureSource: 'offscreen-tab' });
    await setActionBadge(mode === 'asr' ? 'SUB' : 'REC', mode === 'asr' ? '#2563EB' : '#DC2626');
    return { ok: true, captureSource: 'offscreen-tab' };
  } catch (err) {
    await clearDashScopeWsAuthRule().catch(() => {});
    await setCaptureState({ ...DEFAULT_CAPTURE });
    await setActionBadge('');
    const msg = err?.message || String(err);
    if (/activeTab|invoked|Error starting tab capture|active stream/i.test(msg)) {
      await chrome.offscreen.closeDocument().catch(() => {});
      return { ok: false, needsDisplayMediaFallback: true, error: msg };
    }
    throw err;
  }
}

async function startExternalAsrSession({ tabId, config }) {
  const current = await getCaptureState();
  if (current.state === 'starting' || current.state === 'stopping') {
    throw new Error('捕获通道正在切换中，请稍候再试');
  }

  await setCaptureState({ state: 'starting', tabId, mode: 'asr' });
  try {
    if (config?.mode === 'dashscope-qwen-realtime') {
      await setDashScopeWsAuthRule(config.apiKey);
    }

    await ensureOffscreenDocument(
      ['USER_MEDIA', 'AUDIO_PLAYBACK'],
      'Run offline/cloud speech recognition on captured tab audio',
    );
    const resp = await chrome.runtime.sendMessage({
      type: 'OFFSCREEN_START_EXTERNAL_ASR',
      tabId,
      config: config || {},
    });
    if (resp && resp.ok === false) {
      throw new Error(resp.error || 'Offscreen 启动识别失败');
    }
    await setCaptureState({ state: 'active', tabId, mode: 'asr', captureSource: 'sidepanel-display' });
    await setActionBadge('SUB', '#2563EB');
    return { ok: true, captureSource: 'sidepanel-display' };
  } catch (err) {
    await clearDashScopeWsAuthRule().catch(() => {});
    await setCaptureState({ ...DEFAULT_CAPTURE });
    await setActionBadge('');
    throw err;
  }
}

async function stopCaptureSession(offscreenType) {
  const current = await getCaptureState();
  if (current.state === 'idle') return { ok: true };
  if (current.state === 'stopping') return { ok: true };

  const targetTabId = current.tabId;
  await setCaptureState({ ...current, state: 'stopping' });
  try {
    await chrome.runtime.sendMessage({ type: offscreenType }).catch(() => {});
    if (targetTabId) {
      await sendToTabSafe(targetTabId, {
        type: 'UPDATE_SUBTITLE_OVERLAY',
        finalText: '',
        interimText: '',
        status: '',
      });
    }
  } finally {
    await clearDashScopeWsAuthRule().catch(() => {});
    await setCaptureState({ ...DEFAULT_CAPTURE });
    await setActionBadge('');
  }
  return { ok: true };
}

async function toggleBackgroundSubtitlesForTab(tab) {
  if (!tab?.id || isRestrictedTabUrl(tab.url)) return;

  const tabState = await getTabState(tab.id);
  if (tabState?.timedSubtitleActive) {
    await setTimedSubtitlesForTab(tab.id, { active: false, status: '已停止对齐字幕显示' });
    setTimeout(() => {
      sendToTabSafe(tab.id, {
        type: 'UPDATE_SUBTITLE_OVERLAY',
        finalText: '',
        interimText: '',
        status: '',
      }, { frameId: 0 });
    }, 1800);
    return;
  }

  const capture = await getCaptureState();
  if (capture.state === 'active' && capture.mode === 'asr') {
    await stopCaptureSession('OFFSCREEN_STOP_ASR');
    await sendToTabSafe(tab.id, {
      type: 'UPDATE_SUBTITLE_OVERLAY',
      finalText: '',
      interimText: '',
      status: '已停止后台实时字幕',
    });
    setTimeout(() => {
      sendToTabSafe(tab.id, {
        type: 'UPDATE_SUBTITLE_OVERLAY',
        finalText: '',
        interimText: '',
        status: '',
      });
    }, 1800);
    return;
  }

  let reusableCues = Array.isArray(tabState?.alignedCues) && tabState.alignedCues.length > 0
    ? tabState.alignedCues
    : null;
  if (!reusableCues) {
    reusableCues = await lookupAlignedSubCache(tabState);
  }

  if (reusableCues && reusableCues.length > 0) {
    await setTimedSubtitlesForTab(tab.id, {
      cues: reusableCues,
      active: true,
      status: `已复用已生成的对齐字幕（共 ${reusableCues.length} 句 · 随视频同步）`,
    });
    return;
  }

  const stored = await chrome.storage.local.get(['usstAsrSettings', 'usstOverlayOptions']);
  const config = {
    mode: 'sherpa-wasm',
    sherpaModel: 'sherpa-zh-14m',
    mirrorHost: 'https://hf-mirror.com/',
    language: 'zh-CN',
    ...(stored?.usstAsrSettings || {}),
  };

  await sendToTabSafe(tab.id, {
    type: 'SET_OVERLAY_OPTIONS',
    payload: { visible: true, ...(stored?.usstOverlayOptions || {}) },
  });
  await sendToTabSafe(tab.id, {
    type: 'UPDATE_SUBTITLE_OVERLAY',
    finalText: '',
    interimText: '',
    status: '正在启动后台常驻实时字幕...',
  });

  try {
    const res = await startCaptureSession({
      tabId: tab.id,
      mode: 'asr',
      reasons: ['USER_MEDIA', 'AUDIO_PLAYBACK'],
      justification: 'Capture lecture tab audio for persistent background real-time subtitles',
      offscreenType: 'OFFSCREEN_START_ASR',
      extra: { config },
    });
    if (!res?.ok) {
      await sendToTabSafe(tab.id, {
        type: 'UPDATE_SUBTITLE_OVERLAY',
        finalText: '',
        interimText: '',
        status: res?.error || '未能启动后台字幕，请点击扩展图标重试',
      });
    }
  } catch (err) {
    await sendToTabSafe(tab.id, {
      type: 'UPDATE_SUBTITLE_OVERLAY',
      finalText: '',
      interimText: '',
      status: `启动失败：${err?.message || String(err)}`,
    });
  }
}

chrome.commands?.onCommand.addListener(async (command) => {
  if (command !== 'toggle-live-subtitles') return;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab) {
    await toggleBackgroundSubtitlesForTab(tab);
  }
});

chrome.contextMenus?.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== CONTEXT_MENU_TOGGLE_SUBTITLES) return;
  if (tab) {
    await toggleBackgroundSubtitlesForTab(tab);
  }
});

async function syncCapturedTabFullscreen(tabId, isFullscreen) {
  if (!tabId) return;
  const capture = await getCaptureState();
  if (capture.state !== 'active' || capture.tabId !== tabId) return;

  try {
    const tab = await chrome.tabs.get(tabId);
    if (!tab?.windowId) return;
    const win = await chrome.windows.get(tab.windowId);
    if (!win?.id) return;

    const key = `preFullscreenWin_${win.id}`;
    if (isFullscreen) {
      if (win.state !== 'fullscreen') {
        const existing = await chrome.storage.session.get(key);
        if (!existing[key]) {
          await chrome.storage.session.set({
            [key]: { prevState: win.state || 'normal', tabId },
          });
        }
        await chrome.windows.update(win.id, { state: 'fullscreen' });
      }
    } else {
      const existing = await chrome.storage.session.get(key);
      const saved = existing[key];
      if (saved) {
        await chrome.storage.session.remove(key);
        if (win.state === 'fullscreen') {
          await chrome.windows.update(win.id, { state: saved.prevState || 'normal' });
        }
      }
    }
  } catch {
    // ignore invalid tab/window errors
  }
}

chrome.tabCapture?.onStatusChanged?.addListener((info) => {
  if (info?.tabId && typeof info.fullscreen === 'boolean') {
    void syncCapturedTabFullscreen(info.tabId, info.fullscreen);
  }
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  clearWebReqTrackingForTab(tabId);
  await withTabStateLock(tabId, async () => {
    await chrome.storage.session.remove(tabKey(tabId));
  });
  const capture = await getCaptureState();
  if (capture.state === 'active' && capture.tabId === tabId) {
    if (capture.mode === 'asr') {
      await stopCaptureSession('OFFSCREEN_STOP_ASR');
    } else {
      await stopCaptureSession('OFFSCREEN_STOP_RECORDING');
    }
  }
});

const CAPTURED_WEBREQ_KINDS = new Set(['mp4', 'hls', 'flv', 'vtt', 'srt', 'audio']);
const WEBREQUEST_FILTER = {
  urls: ['https://*.usst.edu.cn/*', 'http://*.usst.edu.cn/*'],
};

chrome.webRequest?.onBeforeRequest?.addListener((details) => {
  if (!details || details.tabId <= 0) return;
  const kind = classifyMediaUrl(details.url, '');
  if (CAPTURED_WEBREQ_KINDS.has(kind)) {
    void handleWebRequestMedia(details.tabId, details.url, kind, details.method, '');
  }
}, WEBREQUEST_FILTER);

chrome.webRequest?.onResponseStarted?.addListener((details) => {
  if (!details || details.tabId <= 0) return;
  let contentType = '';
  for (const h of details.responseHeaders || []) {
    if (String(h?.name || '').toLowerCase() === 'content-type') {
      contentType = String(h.value || '');
      break;
    }
  }
  const kind = classifyMediaUrl(details.url, contentType);
  if (CAPTURED_WEBREQ_KINDS.has(kind)) {
    void handleWebRequestMedia(details.tabId, details.url, kind, details.method, contentType);
  }
}, WEBREQUEST_FILTER, ['responseHeaders']);

const OFFSCREEN_ONLY_MESSAGES = new Set([
  'OFFSCREEN_PUSH_PCM',
  'OFFSCREEN_START_EXTERNAL_ASR',
  'OFFSCREEN_START_ASR',
  'OFFSCREEN_STOP_ASR',
  'OFFSCREEN_START_RECORDING',
  'OFFSCREEN_STOP_RECORDING',
  'OFFSCREEN_PRELOAD_MODEL',
  'OFFSCREEN_REVOKE_BLOB',
  'OFFSCREEN_GET_CACHE_STATUS',
  'OFFSCREEN_CLEAR_CACHE',
]);

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const msgType = message?.type;
  if (OFFSCREEN_ONLY_MESSAGES.has(msgType)) {
    return false;
  }
  (async () => {
    try {
      const type = msgType;

      if (type === 'SNIFFER_EVENT') {
        const tabId = sender.tab?.id || message.tabId;
        await handleSnifferEvent(tabId, message.eventType, message.payload);
        sendResponse({ ok: true });
        return;
      }

      if (type === 'GET_TAB_STATE') {
        let tabId = message.tabId;
        if (!tabId) {
          const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
          tabId = activeTab?.id;
        }
        const state = await getTabState(tabId);
        const capture = await getCaptureState();
        sendResponse({ ok: true, tabId, state, capture });
        return;
      }

      if (type === 'CLEAR_TAB_STATE') {
        const tabId = message.tabId;
        if (tabId) {
          clearWebReqTrackingForTab(tabId);
          await withTabStateLock(tabId, async () => {
            await setTabState(tabId, emptyTabState(tabId));
          });
        }
        sendResponse({ ok: true });
        return;
      }

      if (type === 'CLEAR_TAB_CUES') {
        const tabId = message.tabId;
        if (tabId) {
          await withTabStateLock(tabId, async () => {
            const st = await getTabState(tabId);
            if (st) {
              st.cues = [];
              st.alignedCues = [];
              st.timedSubtitleActive = false;
              await setTabState(tabId, st);
            }
          });
          await sendToTabSafe(tabId, {
            type: 'SET_TIMED_SUBTITLES',
            cues: [],
            active: false,
            status: '',
          }, { frameId: 0 });
          await sendToTabSafe(tabId, {
            type: 'SET_TIMED_CLOCK_WATCH',
            payload: { enabled: false },
          });
          const cap = await getCaptureState();
          if (cap.state === 'idle') {
            await setActionBadge('');
          }
        }
        sendResponse({ ok: true });
        return;
      }

      if (type === 'SET_ALIGNED_SUBTITLES') {
        const res = await setTimedSubtitlesForTab(message.tabId, {
          cues: message.cues || [],
          active: message.autoPlay !== false,
          status: message.status || '',
          cacheKey: message.cacheKey || null,
        });
        sendResponse(res);
        return;
      }

      if (type === 'STOP_TIMED_SUBTITLES') {
        const res = await setTimedSubtitlesForTab(message.tabId, {
          active: false,
          status: message.status || '',
        });
        sendResponse(res);
        return;
      }

      if (type === 'TRY_RESTORE_CACHED_SUBTITLES') {
        const tabId = message.tabId;
        let restored = false;
        let count = 0;
        if (tabId) {
          const st = await getTabState(tabId);
          if (st && (!st.alignedCues || st.alignedCues.length === 0)) {
            const cached = await lookupAlignedSubCache(st);
            if (cached && cached.length > 0) {
              await withTabStateLock(tabId, async () => {
                const latest = await getTabState(tabId);
                if (latest && (!latest.alignedCues || latest.alignedCues.length === 0)) {
                  latest.alignedCues = cached.slice();
                  if (!latest.cues || latest.cues.length === 0) {
                    latest.cues = cached.slice();
                  }
                  await setTabState(tabId, latest);
                }
              });
              restored = true;
              count = cached.length;
            }
          }
        }
        sendResponse({ ok: true, restored, count });
        return;
      }

      if (type === 'SUBFRAME_PLAYBACK_TIME') {
        const tabId = sender.tab?.id;
        if (tabId && message.payload) {
          await sendToTabSafe(
            tabId,
            { type: 'PLAYBACK_TIME_UPDATE', payload: message.payload },
            { frameId: 0 },
          );
        }
        sendResponse({ ok: true });
        return;
      }

      if (type === 'RELAY_TO_TAB') {
        const { tabId, commandType, payload } = message;
        if (commandType === 'SET_CHASE_ENABLED' && tabId) {
          await withTabStateLock(tabId, async () => {
            const st = await getTabState(tabId);
            if (st) {
              st.chaseEnabled = Boolean(payload?.enabled);
              await setTabState(tabId, st);
            }
          });
        }
        await sendToTabSafe(tabId, { type: commandType, payload });
        sendResponse({ ok: true });
        return;
      }

      if (type === 'START_LIVE_SUBTITLE') {
        const result = await startCaptureSession({
          tabId: message.tabId,
          mode: 'asr',
          reasons: ['USER_MEDIA', 'AUDIO_PLAYBACK'],
          justification: 'Capture lecture tab audio for real-time subtitle transcription',
          offscreenType: 'OFFSCREEN_START_ASR',
          extra: { config: message.config || {} },
        });
        sendResponse(result);
        return;
      }

      if (type === 'START_EXTERNAL_ASR') {
        const result = await startExternalAsrSession({
          tabId: message.tabId,
          config: message.config || {},
        });
        sendResponse(result);
        return;
      }

      if (type === 'STOP_LIVE_SUBTITLE' || type === 'STOP_EXTERNAL_ASR') {
        await stopCaptureSession('OFFSCREEN_STOP_ASR');
        sendResponse({ ok: true });
        return;
      }

      if (type === 'TAB_FULLSCREEN_CHANGED') {
        const tabId = sender.tab?.id || message.tabId;
        await syncCapturedTabFullscreen(tabId, Boolean(message.isFullscreen));
        sendResponse({ ok: true });
        return;
      }

      if (type === 'OFFSCREEN_ASR_ENDED') {
        await clearDashScopeWsAuthRule().catch(() => {});
        await setCaptureState({ ...DEFAULT_CAPTURE });
        await setActionBadge('');
        sendResponse({ ok: true });
        return;
      }

      if (type === 'START_TAB_RECORDING') {
        const audioOnly = Boolean(message.audioOnly);
        const result = await startCaptureSession({
          tabId: message.tabId,
          mode: audioOnly ? 'record-audio' : 'record-video',
          reasons: ['USER_MEDIA', 'AUDIO_PLAYBACK'],
          justification: 'Record lecture tab media stream for local saving',
          offscreenType: 'OFFSCREEN_START_RECORDING',
          extra: {
            audioOnly,
            filenameBase: sanitizeFilename(message.filenameBase || 'usst_live_recording'),
          },
        });
        sendResponse(result);
        return;
      }

      if (type === 'STOP_TAB_RECORDING') {
        await stopCaptureSession('OFFSCREEN_STOP_RECORDING');
        sendResponse({ ok: true });
        return;
      }

      if (type === 'OFFSCREEN_ASR_EVENT') {
        const capture = await getCaptureState();
        const targetTabId = message.tabId || capture.tabId;
        if (targetTabId && message.kind === 'final' && message.text) {
          await withTabStateLock(targetTabId, async () => {
            const st = await getTabState(targetTabId);
            if (st) {
              if (!Array.isArray(st.cues)) st.cues = [];
              const cleanText = String(message.text).replace(/\s+/g, ' ').trim();
              const safeStart = Math.max(0, Math.round(Number(message.startMs) || 0));
              const safeEnd = Math.max(safeStart, Math.round(Number(message.endMs) || safeStart + 1500));
              const last = st.cues[st.cues.length - 1];
              if (last && last.text === cleanText && Math.abs(safeStart - last.startMs) < 3000) {
                last.endMs = Math.max(last.endMs, safeEnd);
              } else if (cleanText) {
                st.cues.push({
                  id: (last?.id || 0) + 1,
                  startMs: safeStart,
                  endMs: safeEnd,
                  text: cleanText,
                  isFinal: true,
                  source: message.source || 'asr',
                });
                if (st.cues.length > 2000) {
                  st.cues = st.cues.slice(-2000);
                }
              }
              await setTabState(targetTabId, st);
            }
          });
        }
        if (targetTabId) {
          await sendToTabSafe(targetTabId, {
            type: 'UPDATE_SUBTITLE_OVERLAY',
            finalText: message.overlayFinalText ?? '',
            interimText: message.interimText ?? '',
            status: message.status ?? '',
          });
        }
        chrome.runtime.sendMessage({
          type: 'SUBTITLE_UPDATE',
          tabId: targetTabId,
          payload: message,
        }).catch(() => {});
        sendResponse({ ok: true });
        return;
      }

      if (type === 'OFFSCREEN_MODEL_PROGRESS') {
        chrome.runtime.sendMessage({
          type: 'MODEL_DOWNLOAD_PROGRESS',
          payload: message,
        }).catch(() => {});
        sendResponse({ ok: true });
        return;
      }

      if (type === 'PRELOAD_OFFLINE_MODEL') {
        await ensureOffscreenDocument(
          ['USER_MEDIA', 'AUDIO_PLAYBACK'],
          'Download and warm up offline speech recognition model in browser cache',
        );
        const resp = await chrome.runtime.sendMessage({
          type: 'OFFSCREEN_PRELOAD_MODEL',
          config: message.config || {},
        });
        sendResponse(resp || { ok: true });
        return;
      }

      if (type === 'GET_OFFLINE_CACHE_STATUS') {
        const cacheNames = ['sherpa-onnx-models-v1', 'transformers-cache', 'usst-live-asr-models-v1'];
        const entries = [];
        let totalBytes = 0;
        for (const name of cacheNames) {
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
        sendResponse({
          ok: true,
          status: { supported: true, fileCount: entries.length, totalBytes, entries },
        });
        return;
      }

      if (type === 'CLEAR_OFFLINE_CACHE') {
        const cacheNames = ['sherpa-onnx-models-v1', 'transformers-cache', 'usst-live-asr-models-v1'];
        await Promise.all(cacheNames.map((name) => caches.delete(name)));
        sendResponse({ ok: true, cleared: true });
        return;
      }

      if (type === 'OFFSCREEN_SAVE_BLOB') {
        const downloadId = await chrome.downloads.download({
          url: message.url,
          filename: message.filename || 'usst_recording.webm',
          saveAs: message.saveAs !== false,
        });
        setTimeout(() => {
          chrome.runtime.sendMessage({ type: 'OFFSCREEN_REVOKE_BLOB', url: message.url }).catch(() => {});
        }, 60_000);
        sendResponse({ ok: true, downloadId });
        return;
      }

      if (type === 'DOWNLOAD_DIRECT_URL') {
        const downloadId = await chrome.downloads.download({
          url: message.url,
          filename: message.filename,
          saveAs: message.saveAs !== false,
        });
        sendResponse({ ok: true, downloadId });
        return;
      }

      sendResponse({ ok: false, error: `Unknown message type: ${type}` });
    } catch (err) {
      sendResponse({ ok: false, error: err?.message || String(err) });
    }
  })();
  return true;
});
