const PLACEHOLDER_TITLE_RE =
  /^(智慧教学|资源管理|课程直播列表.*|课程点播列表.*|课程点播|直播|点播|usst_course)$/i;

// Non-digit unit repeated >= 4 consecutive times (catches "砰！砰！砰！..." without breaking "10000")
const REPETITION_LOOP_RE = /([^\d\r\n]{1,14}?)\1{3,}/g;

const PURE_PUNCT_RE = /[\s，,。\.！!？?、；;：:~—\-…·"'“”‘’()（）\[\]【】]+/g;

const LEGACY_META_ECHO_RE = /^(?:课程|术语)[：:].{1,80}$/;

const LEGACY_META_PREFIX_RE = /^(?:课程|术语)[：:][^，,。\.！!？?\s]+[，,。\.！!？?\s]+/;

const FILLER_NOISE_RE =
  /^[嗯啊哦喔哎呃额唔哼哈砰啪咔咚叮喂嘶呼嘘咳]{1,4}$/;

export function cleanExportTitle(rawTitle) {
  const clean = String(rawTitle || '').trim();
  if (!clean) return '';
  if (PLACEHOLDER_TITLE_RE.test(clean) || clean.endsWith(' - 资源管理')) {
    return '';
  }
  return clean;
}

export function buildAsrPrompt(courseTitle = '', hotwords = '') {
  const parts = [];
  const seen = new Set();
  const cleanTitle = cleanExportTitle(courseTitle);
  if (cleanTitle) {
    seen.add(cleanTitle);
    parts.push(cleanTitle);
  }
  String(hotwords || '')
    .split(/[，,\n、]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .forEach((word) => {
      if (!seen.has(word)) {
        seen.add(word);
        parts.push(word);
      }
    });
  return parts.join('，').slice(0, 300);
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function cleanAsrText(rawText, durationMs = 0, prompt = '') {
  let text = String(rawText || '').replace(/\s+/g, ' ').trim();
  if (!text) return '';

  // 0. Strip leaked legacy/exact prompt prefix if followed by real speech, or drop pure echo
  if (LEGACY_META_ECHO_RE.test(text)) {
    return '';
  }
  const legacyPrefixMatch = text.match(LEGACY_META_PREFIX_RE);
  if (legacyPrefixMatch) {
    const rest = text.slice(legacyPrefixMatch[0].length).trim();
    if (rest.replace(PURE_PUNCT_RE, '').length >= 4) {
      text = rest;
    }
  }

  const promptStr = String(prompt || '').trim();
  const promptCompact = promptStr.replace(PURE_PUNCT_RE, '');
  if (promptStr && promptCompact.length >= 3) {
    const exactPrefixRe = new RegExp(`^${escapeRegExp(promptStr)}[，,。\\.！!？?;；：:\\s]+`);
    const exactPrefixMatch = text.match(exactPrefixRe);
    if (exactPrefixMatch) {
      const rest = text.slice(exactPrefixMatch[0].length).trim();
      if (rest.replace(PURE_PUNCT_RE, '').length >= 4) {
        text = rest;
      }
    }
  }

  // 1. Detect and remove repetition loops (e.g. "砰！砰！砰！...")
  REPETITION_LOOP_RE.lastIndex = 0;
  let match;
  while ((match = REPETITION_LOOP_RE.exec(text)) !== null) {
    const matchedLen = match[0].length;
    const prefix = text.slice(0, match.index).trim();
    const totalNonSpace = text.replace(/\s+/g, '').length;
    const loopNonSpace = match[0].replace(/\s+/g, '').length;
    if (
      matchedLen >= 6 &&
      (loopNonSpace * 100 >= totalNonSpace * 65 || prefix.replace(PURE_PUNCT_RE, '').length < 4)
    ) {
      return '';
    }
    if (prefix) {
      text = prefix.replace(/[，,、；;：:\s]+$/, '').trim();
      break;
    }
  }

  // 2. Duration-based density / low-diversity hallucination guard
  const compact = text.replace(PURE_PUNCT_RE, '');
  if (!compact) return '';

  // Guard against ASR prompt echoes on silent/low-SNR segments
  if (promptCompact.length >= 3) {
    if (compact === promptCompact) {
      return '';
    }
    const rawPromptTokens = promptStr
      .split(/[，,、；;：:\s]+/)
      .map((s) => s.replace(PURE_PUNCT_RE, '').trim())
      .filter((s) => s.length >= 2);
    const stemSet = new Set();
    for (const token of rawPromptTokens) {
      stemSet.add(token);
      const stem = token.replace(/[A-Za-z0-9ⅠⅡⅢ]+$/, '').trim();
      if (stem.length >= 3) {
        stemSet.add(stem);
      }
    }
    const promptTokens = Array.from(stemSet).sort((a, b) => b.length - a.length);
    if (promptTokens.length > 0) {
      let remainder = compact;
      let matchedToken = false;
      for (const token of promptTokens) {
        if (remainder.includes(token)) {
          matchedToken = true;
          remainder = remainder.split(token).join('');
        }
      }
      if (matchedToken && remainder.length <= 1) {
        return '';
      }
    }
  }

  if (durationMs > 0) {
    const maxChars = Math.max(45, Math.round((durationMs / 1000) * 14));
    if (compact.length > maxChars) {
      const uniqueCount = new Set(compact).size;
      if (uniqueCount / compact.length < 0.22) {
        return '';
      }
    }
  }

  // 3. Standalone filler / impact-noise guard ("嗯。", "啊，哎。", "砰！")
  if (FILLER_NOISE_RE.test(compact)) {
    return '';
  }

  return text;
}
