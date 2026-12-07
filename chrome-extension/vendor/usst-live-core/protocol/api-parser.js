import {
  buildFullPlayUrl,
  classifyMediaUrl,
  getCameraViewName,
} from './live-constants.js';

function firstNonEmpty(...values) {
  for (const v of values) {
    if (v === null || v === undefined) continue;
    const s = String(v).trim();
    if (s && s.toLowerCase() !== 'null') return s;
  }
  return null;
}

function toIntOrNull(val) {
  if (val === null || val === undefined || val === '') return null;
  if (typeof val === 'boolean') return val ? 1 : 0;
  const n = Number(val);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

/**
 * 解析 /v1/course_vod_videoinfos 响应，兼容 { data } 与 { result } 包装形态
 */
export function parseVideoInfoPayload(payload) {
  const root = typeof payload === 'string' ? JSON.parse(payload) : payload;
  if (!root || typeof root !== 'object') {
    return { teclId: null, liveStatus: null, streams: [] };
  }
  const data = root.data && typeof root.data === 'object'
    ? root.data
    : root.result && typeof root.result === 'object'
      ? root.result
      : root;

  const teclId = firstNonEmpty(data.teclId, root.teclId);
  const liveStatus = toIntOrNull(data.lvcrLiveStatus);
  const rawViews = Array.isArray(data.courseDeviceViewDtoList)
    ? data.courseDeviceViewDtoList
    : [];

  const streams = [];
  for (const item of rawViews) {
    if (!item || typeof item !== 'object') continue;
    const viewNum = toIntOrNull(item.deviViewNum) ?? 0;
    const url = firstNonEmpty(item.chanNameMainPlayUrl, item.playUrl, item.url);
    const token = firstNonEmpty(item.mainTokenStr, item.token);
    const fullUrl = buildFullPlayUrl(url, token);
    if (!fullUrl) continue;

    streams.push({
      id: `api-${viewNum}-${fullUrl.slice(0, 48)}`,
      viewNum,
      viewName: getCameraViewName(viewNum),
      url,
      token,
      fullUrl,
      kind: classifyMediaUrl(fullUrl),
      deviceStatus: toIntOrNull(item.deviceStatus),
      source: 'api',
    });
  }

  return { teclId, liveStatus, streams };
}

/**
 * 解析时间字段为毫秒（支持毫秒数字、秒数字、HH:MM:SS(.mmm)）
 */
export function parseFlexibleSubtitleMs(val) {
  if (val === null || val === undefined || val === '') return 0;
  if (typeof val === 'number' && Number.isFinite(val)) {
    return val >= 0 && val < 100000 ? Math.round(val * 1000) : Math.round(val);
  }
  const str = String(val).trim();
  if (/^\d+(\.\d+)?$/.test(str)) {
    const num = Number(str);
    return str.includes('.') || num < 100000 ? Math.round(num * 1000) : Math.round(num);
  }
  const normalized = str.replace(',', '.');
  const match = normalized.match(/^(?:(\d+):)?(\d{1,2}):(\d{1,2})(?:\.(\d{1,3}))?$/);
  if (!match) return 0;
  const hours = Number(match[1] || 0);
  const mins = Number(match[2] || 0);
  const secs = Number(match[3] || 0);
  const ms = Number((match[4] || '0').padEnd(3, '0'));
  return ((hours * 3600) + (mins * 60) + secs) * 1000 + ms;
}

/**
 * 解析 WebVTT / SRT / JSON 数组字幕
 */
export function parseSubtitleText(rawText, formatHint = '') {
  if (rawText === null || rawText === undefined) return [];
  if (Array.isArray(rawText)) {
    return normalizeJsonSubtitleArray(rawText);
  }
  const text = String(rawText).replace(/^\uFEFF/, '').trim();
  if (!text) return [];

  if (formatHint === 'json' || text.startsWith('[') || text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text);
      const arr = Array.isArray(parsed)
        ? parsed
        : parsed?.data?.list || parsed?.data?.records || parsed?.data || parsed?.list || parsed?.cues || [];
      if (Array.isArray(arr)) {
        return normalizeJsonSubtitleArray(arr);
      }
    } catch {
      // fall through to text cue parser
    }
  }

  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const blocks = normalized.split(/\n{2,}/);
  const cues = [];

  for (const block of blocks) {
    const lines = block.split('\n').map((l) => l.trimEnd()).filter(Boolean);
    if (lines.length === 0) continue;
    if (lines[0].startsWith('WEBVTT') || lines[0].startsWith('NOTE') || lines[0].startsWith('STYLE')) {
      continue;
    }

    let timeLineIdx = lines.findIndex((l) => l.includes('-->'));
    if (timeLineIdx === -1) continue;

    const timeLine = lines[timeLineIdx];
    const parts = timeLine.split('-->');
    if (parts.length < 2) continue;

    const startMs = parseFlexibleSubtitleMs(parts[0].trim());
    const endRaw = parts[1].trim().split(/\s+/)[0];
    const endMs = Math.max(startMs, parseFlexibleSubtitleMs(endRaw));
    const cueText = lines
      .slice(timeLineIdx + 1)
      .join('\n')
      .replace(/<[^>]+>/g, '')
      .trim();

    if (!cueText) continue;
    cues.push({
      id: cues.length + 1,
      startMs,
      endMs,
      text: cueText,
      isFinal: true,
      source: 'platform',
    });
  }

  return cues;
}

function normalizeJsonSubtitleArray(arr) {
  const cues = [];
  for (const item of arr) {
    if (!item || typeof item !== 'object') continue;
    const text = firstNonEmpty(
      item.text,
      item.content,
      item.subtitle,
      item.sentence,
      item.asrText,
      item.word,
    );
    if (!text) continue;
    const startMs = parseFlexibleSubtitleMs(
      item.startMs ?? item.startTime ?? item.beginTime ?? item.bg ?? item.start ?? 0,
    );
    const endMs = Math.max(
      startMs,
      parseFlexibleSubtitleMs(item.endMs ?? item.endTime ?? item.ed ?? item.end ?? startMs),
    );
    cues.push({
      id: cues.length + 1,
      startMs,
      endMs,
      text,
      isFinal: true,
      source: 'platform',
    });
  }
  return cues.sort((a, b) => a.startMs - b.startMs);
}

/**
 * 容错深度扫描点播/课程详情 JSON，提取课程名、媒体地址、平台自带字幕地址与内嵌字幕
 */
export function parseVodDetailPayload(payload) {
  const root = typeof payload === 'string' ? JSON.parse(payload) : payload;
  const result = {
    courseTitle: null,
    teacher: null,
    classroom: null,
    mediaUrls: [],
    subtitleUrls: [],
    inlineCues: [],
  };

  if (!root || typeof root !== 'object') return result;

  const seenMedia = new Set();
  const seenSubUrl = new Set();
  const visited = new Set();

  function addMedia(url, hintLabel = '') {
    const clean = String(url || '').trim();
    if (!clean || !/^https?:\/\//i.test(clean)) return;
    const kind = classifyMediaUrl(clean);
    if (kind === 'vtt' || kind === 'srt') {
      if (!seenSubUrl.has(clean)) {
        seenSubUrl.add(clean);
        result.subtitleUrls.push({ url: clean, kind, label: hintLabel || '平台字幕' });
      }
      return;
    }
    if (kind === 'mp4' || kind === 'hls' || kind === 'flv' || kind === 'audio') {
      if (!seenMedia.has(clean)) {
        seenMedia.add(clean);
        result.mediaUrls.push({ url: clean, kind, label: hintLabel });
      }
    }
  }

  function scan(node, depth = 0) {
    if (!node || typeof node !== 'object' || depth > 8 || visited.has(node)) return;
    visited.add(node);

    if (Array.isArray(node)) {
      if (
        result.inlineCues.length === 0 &&
        node.length > 0 &&
        typeof node[0] === 'object' &&
        node[0] !== null &&
        ('text' in node[0] || 'content' in node[0] || 'asrText' in node[0] || 'sentence' in node[0]) &&
        ('startTime' in node[0] || 'beginTime' in node[0] || 'startMs' in node[0] || 'bg' in node[0])
      ) {
        result.inlineCues = normalizeJsonSubtitleArray(node);
      }
      for (const item of node) scan(item, depth + 1);
      return;
    }

    if (!result.courseTitle) {
      result.courseTitle = firstNonEmpty(
        node.subjName,
        node.courseName,
        node.unionName,
        node.videoName,
        node.title,
      );
    }
    if (!result.teacher) {
      if (Array.isArray(node.teclTeacNames) && node.teclTeacNames.length > 0) {
        result.teacher = node.teclTeacNames.join('、');
      } else {
        result.teacher = firstNonEmpty(node.teacherName, node.teacName, node.lecturer);
      }
    }
    if (!result.classroom) {
      result.classroom = firstNonEmpty(node.clroName, node.classroomName, node.roomName);
    }

    const hintLabel = firstNonEmpty(
      node.viewName,
      node.deviViewName,
      node.chanName,
      node.name,
      node.label,
      node.deviViewNum !== undefined ? getCameraViewName(node.deviViewNum) : null,
    ) || '';

    for (const [k, v] of Object.entries(node)) {
      if (typeof v === 'string') {
        const lowerK = k.toLowerCase();
        if (
          /^https?:\/\//i.test(v) &&
          (lowerK.includes('url') || lowerK.includes('src') || lowerK.includes('path') || lowerK.includes('subtitle'))
        ) {
          addMedia(v, hintLabel);
        } else if (/^https?:\/\/.*\.(mp4|m3u8|flv|vtt|srt)(\?|$)/i.test(v)) {
          addMedia(v, hintLabel);
        }
      } else if (v && typeof v === 'object') {
        scan(v, depth + 1);
      }
    }
  }

  scan(root, 0);
  return result;
}
