/**
 * 智慧录播平台 (live.usst.edu.cn) 共享协议常量与基础工具
 */

export const LIVE_HOST = 'live.usst.edu.cn';
export const BASE_API_URL = 'https://live.usst.edu.cn/jy-application-resourcemanage';

export const CAMERA_VIEWS = Object.freeze({
  1: '教师全景',
  2: '教师特写',
  3: '学生全景',
  4: '学生特写',
  5: 'PPT大屏采集卡',
  6: '电子白板',
  7: '合成通道',
});

export const CAMERA_PRIORITY = Object.freeze([5, 7, 6, 2, 1]);

export function getCameraViewName(viewNum) {
  const num = Number(viewNum);
  if (Object.prototype.hasOwnProperty.call(CAMERA_VIEWS, num)) {
    return CAMERA_VIEWS[num];
  }
  return Number.isFinite(num) && num > 0 ? `机位 ${num}` : '未知机位';
}

export function buildFullPlayUrl(baseUrl, token) {
  const cleanUrl = String(baseUrl || '').trim();
  if (!cleanUrl) return null;
  const cleanToken = String(token || '').trim();
  if (!cleanToken || cleanUrl.includes('account_token=')) {
    return cleanUrl;
  }
  const sep = cleanUrl.includes('?') ? '&' : '?';
  return `${cleanUrl}${sep}account_token=${encodeURIComponent(cleanToken)}`;
}

export function classifyMediaUrl(url, contentType = '') {
  const u = String(url || '').toLowerCase();
  const ct = String(contentType || '').toLowerCase();
  const pathPart = u.split('#')[0].split('?')[0];

  if (pathPart.endsWith('.vtt') || ct.includes('text/vtt')) return 'vtt';
  if (pathPart.endsWith('.srt') || ct.includes('application/x-subrip')) return 'srt';
  if (
    pathPart.endsWith('.m3u8') ||
    ct.includes('application/vnd.apple.mpegurl') ||
    ct.includes('application/x-mpegurl')
  ) {
    return 'hls';
  }
  if (pathPart.endsWith('.flv') || ct.includes('video/x-flv') || u.includes('.flv?')) {
    return 'flv';
  }
  if (
    pathPart.endsWith('.mp4') ||
    pathPart.endsWith('.m4v') ||
    ct.includes('video/mp4')
  ) {
    return 'mp4';
  }
  if (
    pathPart.endsWith('.m4a') ||
    pathPart.endsWith('.aac') ||
    pathPart.endsWith('.mp3') ||
    ct.includes('audio/')
  ) {
    return 'audio';
  }
  if (pathPart.endsWith('.ts') || ct.includes('video/mp2t')) return 'ts';
  if (u.startsWith('webrtc://') || u.startsWith('rtmp://')) return 'rtc';
  return 'unknown';
}

export function sanitizeFilename(name, fallback = 'usst_course') {
  const raw = String(name || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  if (!raw) return fallback;
  return raw.slice(0, 96).replace(/[. ]+$/g, '') || fallback;
}
