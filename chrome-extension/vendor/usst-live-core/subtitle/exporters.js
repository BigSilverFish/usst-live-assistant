/**
 * 字幕与课堂文稿导出工具：SRT / WebVTT / TXT / Markdown
 */

import { cleanExportTitle } from './transcript-sanitizer.js';

function splitMs(ms) {
  const safe = Math.max(0, Math.round(Number(ms) || 0));
  const hours = Math.floor(safe / 3600000);
  const mins = Math.floor((safe % 3600000) / 60000);
  const secs = Math.floor((safe % 60000) / 1000);
  const millis = safe % 1000;
  return { hours, mins, secs, millis };
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function pad3(n) {
  return String(n).padStart(3, '0');
}

export function formatSrtTimestamp(ms) {
  const { hours, mins, secs, millis } = splitMs(ms);
  return `${pad2(hours)}:${pad2(mins)}:${pad2(secs)},${pad3(millis)}`;
}

export function formatVttTimestamp(ms) {
  const { hours, mins, secs, millis } = splitMs(ms);
  return `${pad2(hours)}:${pad2(mins)}:${pad2(secs)}.${pad3(millis)}`;
}

export function formatClockTime(ms) {
  const { hours, mins, secs } = splitMs(ms);
  if (hours > 0) {
    return `${pad2(hours)}:${pad2(mins)}:${pad2(secs)}`;
  }
  return `${pad2(mins)}:${pad2(secs)}`;
}

export function exportToSrt(cues) {
  if (!Array.isArray(cues) || cues.length === 0) return '';
  return cues
    .map((cue, index) => {
      const start = formatSrtTimestamp(cue.startMs);
      const end = formatSrtTimestamp(Math.max(cue.endMs ?? cue.startMs, cue.startMs + 500));
      return `${index + 1}\n${start} --> ${end}\n${String(cue.text || '').trim()}`;
    })
    .join('\n\n')
    .concat('\n');
}

export function exportToVtt(cues) {
  if (!Array.isArray(cues) || cues.length === 0) return 'WEBVTT\n\n';
  const body = cues
    .map((cue) => {
      const start = formatVttTimestamp(cue.startMs);
      const end = formatVttTimestamp(Math.max(cue.endMs ?? cue.startMs, cue.startMs + 500));
      return `${start} --> ${end}\n${String(cue.text || '').trim()}`;
    })
    .join('\n\n');
  return `WEBVTT\n\n${body}\n`;
}

export function exportToTxt(cues, meta = {}) {
  const lines = [];
  const safeTitle = cleanExportTitle(meta.title);
  if (safeTitle) lines.push(`课程: ${safeTitle}`);
  if (meta.teacher) lines.push(`教师: ${meta.teacher}`);
  if (meta.exportedAt) lines.push(`导出时间: ${meta.exportedAt}`);
  if (lines.length > 0) lines.push('');

  for (const cue of cues || []) {
    const text = String(cue.text || '').trim();
    if (!text) continue;
    lines.push(`[${formatClockTime(cue.startMs)}] ${text}`);
  }
  return lines.join('\n') + (lines.length ? '\n' : '');
}

export function exportToMarkdown(cues, meta = {}) {
  const safeTitle = cleanExportTitle(meta.title) || '课程逐字稿笔记';
  const lines = [`# ${safeTitle}`];
  const metaParts = [];
  if (meta.teacher) metaParts.push(`**授课教师**: ${meta.teacher}`);
  if (meta.classroom) metaParts.push(`**教室**: ${meta.classroom}`);
  if (meta.exportedAt) metaParts.push(`**导出时间**: ${meta.exportedAt}`);
  if (metaParts.length > 0) {
    lines.push('', metaParts.join(' · '));
  }
  lines.push('', '## 课堂实录', '');

  for (const cue of cues || []) {
    const text = String(cue.text || '').trim();
    if (!text) continue;
    lines.push(`- \`${formatClockTime(cue.startMs)}\` ${text}`);
  }
  return lines.join('\n') + '\n';
}
