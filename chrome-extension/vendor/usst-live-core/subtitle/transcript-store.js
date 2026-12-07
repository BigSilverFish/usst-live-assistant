/**
 * 字幕与实时逐字稿状态存储（支持增量识别去重、平台字幕加载、时间定位与检索）
 */

export function parseClockStringToMs(raw) {
  const m = String(raw || '').trim().match(/^(\d{1,3}):([0-5]\d)(?::([0-5]\d))?$/);
  if (!m) return null;
  if (m[3] !== undefined) {
    const hours = Number(m[1]);
    const mins = Number(m[2]);
    const secs = Number(m[3]);
    return (hours * 3600 + mins * 60 + secs) * 1000;
  }
  const mins = Number(m[1]);
  const secs = Number(m[2]);
  return (mins * 60 + secs) * 1000;
}

export function parsePlayerTimePair(text) {
  const m = String(text || '').match(
    /(\d{1,3}:[0-5]\d(?::[0-5]\d)?)\s*\/\s*(\d{1,3}:[0-5]\d(?::[0-5]\d)?)/,
  );
  if (!m) return null;
  const currentTimeMs = parseClockStringToMs(m[1]);
  const durationMs = parseClockStringToMs(m[2]);
  if (currentTimeMs === null || durationMs === null || durationMs <= 0) return null;
  if (currentTimeMs > durationMs + 2000) return null;
  return { currentTimeMs, durationMs };
}

export function findCueAtTime(cues, currentTimeMs, graceMs = 250) {
  if (!Array.isArray(cues) || cues.length === 0) return null;
  const ms = Number(currentTimeMs) || 0;
  let lo = 0;
  let hi = cues.length - 1;
  let candidateIdx = -1;

  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (cues[mid].startMs <= ms) {
      candidateIdx = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  for (let i = candidateIdx; i >= 0; i--) {
    const cue = cues[i];
    if (ms >= cue.startMs && ms <= cue.endMs + graceMs) {
      return cue;
    }
    if (cue.endMs + graceMs < ms - 30000) {
      break;
    }
  }
  return null;
}

export class TranscriptStore {
  constructor() {
    this.cues = [];
    this.interim = null;
    this.nextId = 1;
  }

  upsertInterim(text, timestampMs = 0) {
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    if (!clean) {
      this.interim = null;
      return null;
    }
    this.interim = {
      text: clean,
      startMs: Math.max(0, Math.round(Number(timestampMs) || 0)),
      isFinal: false,
    };
    return this.interim;
  }

  commitFinal({ text, startMs = 0, endMs = null, source = 'asr', speaker = null } = {}) {
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    this.interim = null;
    if (!clean) return null;

    const safeStart = Math.max(0, Math.round(Number(startMs) || 0));
    const safeEnd = Math.max(
      safeStart,
      Math.round(endMs !== null && endMs !== undefined ? Number(endMs) : safeStart + 1500),
    );

    const last = this.cues[this.cues.length - 1];
    if (last && last.text === clean && Math.abs(safeStart - last.startMs) < 3000) {
      last.endMs = Math.max(last.endMs, safeEnd);
      return last;
    }

    const cue = {
      id: this.nextId++,
      startMs: safeStart,
      endMs: safeEnd,
      text: clean,
      isFinal: true,
      source,
      speaker: speaker || null,
    };
    this.cues.push(cue);
    return cue;
  }

  loadPlatformCues(rawCues) {
    if (!Array.isArray(rawCues)) return [];
    const sorted = rawCues
      .filter((c) => c && String(c.text || '').trim())
      .map((c, idx) => ({
        id: idx + 1,
        startMs: Math.max(0, Math.round(Number(c.startMs) || 0)),
        endMs: Math.max(
          Math.max(0, Math.round(Number(c.startMs) || 0)),
          Math.round(Number(c.endMs) || Number(c.startMs) || 0),
        ),
        text: String(c.text).trim(),
        isFinal: true,
        source: c.source || 'platform',
        speaker: c.speaker || null,
      }))
      .sort((a, b) => a.startMs - b.startMs);

    this.cues = sorted.map((c, idx) => ({ ...c, id: idx + 1 }));
    this.nextId = this.cues.length + 1;
    this.interim = null;
    return this.cues;
  }

  getCueAtTime(currentTimeMs) {
    const ms = Number(currentTimeMs) || 0;
    for (let i = this.cues.length - 1; i >= 0; i--) {
      const cue = this.cues[i];
      if (ms >= cue.startMs && ms <= cue.endMs) {
        return cue;
      }
    }
    return null;
  }

  search(query) {
    const q = String(query || '').trim().toLowerCase();
    if (!q) return this.cues.slice();
    return this.cues.filter((c) => c.text.toLowerCase().includes(q));
  }

  getState() {
    return {
      cues: this.cues.slice(),
      interim: this.interim ? { ...this.interim } : null,
    };
  }

  clear() {
    this.cues = [];
    this.interim = null;
    this.nextId = 1;
  }
}
