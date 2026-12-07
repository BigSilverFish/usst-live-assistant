(function () {
  const SOURCE_SNIFFER = 'USST_LIVE_SNIFFER';
  const SOURCE_COMMAND = 'USST_LIVE_COMMAND';
  const IS_TOP_FRAME = window === window.top;

  let overlayOptions = {
    visible: true,
    fontSize: 18,
    opacity: 0.78,
  };

  let lastSubframeTickSentAt = 0;

  const timedSub = {
    active: false,
    cues: [],
    lastClockMs: 0,
    lastTickAt: 0,
    paused: true,
    playbackRate: 1,
    source: null,
    timer: null,
    lastText: null,
    lastStatus: null,
    statusText: '',
    statusUntil: 0,
  };

  function postCommandToPage(type, payload = {}) {
    window.postMessage({ source: SOURCE_COMMAND, type, payload }, '*');
  }

  function stopTimedSubtitleLoop() {
    if (timedSub.timer) {
      clearInterval(timedSub.timer);
      timedSub.timer = null;
    }
  }

  function teardownBridge() {
    stopTimedSubtitleLoop();
    window.removeEventListener('message', onPageMessage);
    document.removeEventListener('fullscreenchange', onFullscreenChange);
    document.removeEventListener('webkitfullscreenchange', onFullscreenChange);
    if (chrome?.storage?.onChanged) {
      try {
        chrome.storage.onChanged.removeListener(onStorageChanged);
      } catch {}
    }
  }

  function findTimedCueAt(cues, ms, graceMs = 250) {
    if (!Array.isArray(cues) || cues.length === 0) return null;
    let lo = 0;
    let hi = cues.length - 1;
    let candidate = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (cues[mid].startMs <= ms) {
        candidate = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    for (let i = candidate; i >= 0; i--) {
      const c = cues[i];
      if (ms >= c.startMs && ms <= c.endMs + graceMs) return c;
      if (c.endMs + graceMs < ms - 30000) break;
    }
    return null;
  }

  function updateTimedClock(clock) {
    if (!clock || typeof clock.currentTimeMs !== 'number') return;
    timedSub.lastClockMs = Math.max(0, clock.currentTimeMs);
    timedSub.lastTickAt = Date.now();
    timedSub.paused = Boolean(clock.paused);
    timedSub.playbackRate = Number(clock.playbackRate) || 1;
    timedSub.source = clock.source || 'video';
    if (timedSub.active) {
      renderTimedSubtitleFrame();
    }
  }

  function renderTimedSubtitleFrame() {
    if (!IS_TOP_FRAME || !timedSub.active || !globalThis.UsstSubtitleOverlay) return;
    const now = Date.now();
    let elapsed = timedSub.lastTickAt > 0 ? now - timedSub.lastTickAt : 0;
    if (timedSub.source === 'dom-clock') {
      elapsed = Math.min(elapsed, 1200);
    }
    const estMs = timedSub.paused
      ? timedSub.lastClockMs
      : timedSub.lastClockMs + elapsed * timedSub.playbackRate;

    const cue = findTimedCueAt(timedSub.cues, estMs, 250);
    const text = cue ? cue.text : '';
    const activeStatus =
      !text && timedSub.statusText && now < timedSub.statusUntil
        ? timedSub.statusText
        : '';

    if (text !== timedSub.lastText || activeStatus !== timedSub.lastStatus) {
      timedSub.lastText = text;
      timedSub.lastStatus = activeStatus;
      globalThis.UsstSubtitleOverlay.setOptions({ ...overlayOptions, visible: true });
      globalThis.UsstSubtitleOverlay.update({
        finalText: text,
        interimText: '',
        status: activeStatus,
      });
    }
  }

  function applyTimedSubtitles({ cues, active, status }) {
    if (!IS_TOP_FRAME) return;
    if (Array.isArray(cues)) {
      timedSub.cues = cues.slice().sort((a, b) => a.startMs - b.startMs);
    }
    timedSub.active = Boolean(active && timedSub.cues.length > 0);
    timedSub.lastText = null;
    timedSub.lastStatus = null;
    postCommandToPage('SET_TIMED_CLOCK_WATCH', { enabled: timedSub.active });

    if (timedSub.active) {
      timedSub.statusText = status || '';
      timedSub.statusUntil = status ? Date.now() + 2600 : 0;
      if (!timedSub.timer) {
        timedSub.timer = setInterval(renderTimedSubtitleFrame, 150);
      }
      renderTimedSubtitleFrame();
    } else {
      stopTimedSubtitleLoop();
      timedSub.statusText = '';
      timedSub.statusUntil = 0;
      if (globalThis.UsstSubtitleOverlay) {
        globalThis.UsstSubtitleOverlay.update({
          finalText: '',
          interimText: '',
          status: status || '',
        });
      }
    }
  }

  function onFullscreenChange() {
    if (!IS_TOP_FRAME) return;
    if (!chrome?.runtime?.id) {
      teardownBridge();
      return;
    }
    try {
      const isFullscreen = Boolean(document.fullscreenElement || document.webkitFullscreenElement);
      const p = chrome.runtime.sendMessage({
        type: 'TAB_FULLSCREEN_CHANGED',
        isFullscreen,
      });
      if (p && typeof p.catch === 'function') {
        p.catch(() => {});
      }
    } catch {
      teardownBridge();
    }
  }

  function onStorageChanged(changes, areaName) {
    if (areaName !== 'local') return;
    if (!chrome?.runtime?.id) {
      teardownBridge();
      return;
    }
    if (changes?.usstPageOptions?.newValue) {
      const removeWatermark = changes.usstPageOptions.newValue.removeWatermark !== false;
      globalThis.UsstWatermarkRemover?.setEnabled(removeWatermark);
    }
  }

  function onPageMessage(event) {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || msg.source !== SOURCE_SNIFFER) return;
    if (!chrome?.runtime?.id) {
      teardownBridge();
      return;
    }
    if (msg.type === 'PLAYBACK_TIME_TICK') {
      if (IS_TOP_FRAME) {
        updateTimedClock(msg.payload);
      } else {
        const now = Date.now();
        if (now - lastSubframeTickSentAt >= 200) {
          lastSubframeTickSentAt = now;
          try {
            const p = chrome.runtime.sendMessage({
              type: 'SUBFRAME_PLAYBACK_TIME',
              payload: msg.payload,
            });
            if (p && typeof p.catch === 'function') p.catch(() => {});
          } catch {
            teardownBridge();
          }
        }
      }
      return;
    }
    try {
      const p = chrome.runtime.sendMessage({
        type: 'SNIFFER_EVENT',
        eventType: msg.type,
        payload: msg.payload,
      });
      if (p && typeof p.catch === 'function') {
        p.catch(() => {});
      }
    } catch {
      teardownBridge();
    }
  }

  window.addEventListener('message', onPageMessage);
  if (IS_TOP_FRAME) {
    document.addEventListener('fullscreenchange', onFullscreenChange);
    document.addEventListener('webkitfullscreenchange', onFullscreenChange);
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    const type = message?.type;

    if (type === 'UPDATE_SUBTITLE_OVERLAY') {
      if (IS_TOP_FRAME && globalThis.UsstSubtitleOverlay) {
        globalThis.UsstSubtitleOverlay.setOptions(overlayOptions);
        globalThis.UsstSubtitleOverlay.update({
          finalText: message.finalText || '',
          interimText: message.interimText || '',
          status: message.status || '',
        });
      }
      sendResponse({ ok: true });
      return false;
    }

    if (type === 'SET_OVERLAY_OPTIONS') {
      overlayOptions = { ...overlayOptions, ...(message.payload || {}) };
      if (IS_TOP_FRAME && globalThis.UsstSubtitleOverlay) {
        globalThis.UsstSubtitleOverlay.setOptions(overlayOptions);
      }
      sendResponse({ ok: true });
      return false;
    }

    if (type === 'SET_WATERMARK_REMOVAL') {
      globalThis.UsstWatermarkRemover?.setEnabled(Boolean(message.payload?.enabled));
      sendResponse({ ok: true });
      return false;
    }

    if (type === 'SET_TIMED_SUBTITLES') {
      applyTimedSubtitles({
        cues: message.cues,
        active: message.active,
        status: message.status,
      });
      sendResponse({ ok: true });
      return false;
    }

    if (type === 'PLAYBACK_TIME_UPDATE') {
      if (IS_TOP_FRAME && (!timedSub.lastTickAt || timedSub.source !== 'video' || Date.now() - timedSub.lastTickAt > 800)) {
        updateTimedClock(message.payload);
      }
      sendResponse({ ok: true });
      return false;
    }

    if (
      type === 'SEEK_VIDEO' ||
      type === 'SET_CHASE_ENABLED' ||
      type === 'SYNC_LIVE_NOW' ||
      type === 'QUERY_STATE' ||
      type === 'SET_TIMED_CLOCK_WATCH'
    ) {
      postCommandToPage(type, message.payload || {});
      sendResponse({ ok: true });
      return false;
    }

    return false;
  });

  try {
    if (chrome?.runtime?.id) {
      chrome.storage.onChanged?.addListener(onStorageChanged);
      chrome.storage.local.get(['usstOverlayOptions', 'usstPageOptions']).then((res) => {
        if (IS_TOP_FRAME && res?.usstOverlayOptions) {
          overlayOptions = { ...overlayOptions, ...res.usstOverlayOptions };
          globalThis.UsstSubtitleOverlay?.setOptions(overlayOptions);
        }
        const removeWatermark = res?.usstPageOptions?.removeWatermark !== false;
        globalThis.UsstWatermarkRemover?.setEnabled(removeWatermark);
      }).catch(() => {});
    }
  } catch {
    teardownBridge();
  }

  // 主动请求一次当前页面状态快照（兼容扩展重装/刷新后已加载页面）
  setTimeout(() => {
    postCommandToPage('QUERY_STATE', {});
  }, 200);
})();
