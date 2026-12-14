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

/**
 * 判断 URL 所属的 Chrome LNA 目标地址空间：
 * - 'loopback': localhost / 127.0.0.0/8 / ::1
 * - 'local': 私网 IPv4 (10/8, 172.16/12, 192.168/16, 169.254/16, 100.64/10)、IPv6 ULA/Link-Local、*.local/*.lan/*.internal 或单标签内网主机名
 * - null: 公网地址或无效 URL
 */
export function getTargetAddressSpace(rawUrl) {
  let host;
  try {
    const u = new URL(String(rawUrl || '').trim());
    host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  } catch {
    return null;
  }
  if (!host) return null;

  if (host === 'localhost' || host.endsWith('.localhost')) {
    return 'loopback';
  }
  if (host === '::1' || host === '0:0:0:0:0:0:0:1') {
    return 'loopback';
  }

  const ipv4Parts = host.split('.');
  if (ipv4Parts.length === 4 && ipv4Parts.every((p) => /^\d{1,3}$/.test(p))) {
    const octets = ipv4Parts.map(Number);
    if (octets.every((n) => n >= 0 && n <= 255)) {
      const [a, b] = octets;
      if (a === 127) return 'loopback';
      if (a === 10) return 'local';
      if (a === 172 && b >= 16 && b <= 31) return 'local';
      if (a === 192 && b === 168) return 'local';
      if (a === 169 && b === 254) return 'local';
      if (a === 100 && b >= 64 && b <= 127) return 'local';
      return null;
    }
  }

  if (host.includes(':')) {
    if (/^(fc|fd)[0-9a-f]{2}:/i.test(host) || /^fe[89ab][0-9a-f]:/i.test(host)) {
      return 'local';
    }
    return null;
  }

  if (
    host.endsWith('.local') ||
    host.endsWith('.lan') ||
    host.endsWith('.internal') ||
    /^[a-z0-9-]+$/i.test(host)
  ) {
    return 'local';
  }

  return null;
}

export function isLoopbackUrl(rawUrl) {
  return getTargetAddressSpace(rawUrl) === 'loopback';
}

export function isLocalOrLanUrl(rawUrl) {
  return getTargetAddressSpace(rawUrl) !== null;
}
