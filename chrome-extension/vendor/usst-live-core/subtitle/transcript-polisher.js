import { cleanExportTitle } from './transcript-sanitizer.js';

export const USST_FAST_MODEL_ID = 'DeepSeek-V4-Flash';
export const USST_THINKING_MODEL_ID = 'glm-4.6';

export const RECOMMENDED_USST_MODELS = [
  USST_FAST_MODEL_ID,
  USST_THINKING_MODEL_ID,
];

export const USST_MODEL_LABELS = {
  [USST_FAST_MODEL_ID]: 'DeepSeek V4.1 Flash 1017（快速）',
  [USST_THINKING_MODEL_ID]: 'DeepSeek V4.1 Flash 1017（思考）',
};

export function displayUsstModelName(modelId) {
  const clean = String(modelId || '').trim();
  if (clean.toLowerCase() === USST_FAST_MODEL_ID.toLowerCase()) {
    return USST_MODEL_LABELS[USST_FAST_MODEL_ID];
  }
  if (clean.toLowerCase() === USST_THINKING_MODEL_ID.toLowerCase()) {
    return USST_MODEL_LABELS[USST_THINKING_MODEL_ID];
  }
  return clean;
}

export const LLM_PRESETS = [
  {
    id: 'usst-ai-webui',
    label: '🏫 上理免费大模型平台 (ai.usst.edu.cn · 推荐)',
    endpoint: 'https://ai.usst.edu.cn/api/chat/completions',
    model: 'DeepSeek-V4-Flash',
  },
  {
    id: 'usst-aiapi',
    label: '🏫 上理开发者 API 网关 (aiapi.usst.edu.cn · 100万初始额度)',
    endpoint: 'https://aiapi.usst.edu.cn/v1/chat/completions',
    model: 'DeepSeek-V4-Flash',
  },
  {
    id: 'deepseek',
    label: 'DeepSeek (deepseek-chat · 性价比推荐)',
    endpoint: 'https://api.deepseek.com/v1/chat/completions',
    model: 'deepseek-chat',
  },
  {
    id: 'dashscope-qwen',
    label: '阿里云百炼 Qwen-Plus (OpenAI 兼容)',
    endpoint: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
    model: 'qwen-plus',
  },
  {
    id: 'siliconflow-qwen',
    label: '硅基流动 SiliconFlow · Qwen2.5-7B',
    endpoint: 'https://api.siliconflow.cn/v1/chat/completions',
    model: 'Qwen/Qwen2.5-7B-Instruct',
  },
  {
    id: 'openai',
    label: 'OpenAI GPT-4o mini',
    endpoint: 'https://api.openai.com/v1/chat/completions',
    model: 'gpt-4o-mini',
  },
  {
    id: 'local-ollama',
    label: '本机 Ollama (127.0.0.1:11434 · 离线免费)',
    endpoint: 'http://127.0.0.1:11434/v1/chat/completions',
    model: 'qwen2.5:7b',
  },
  {
    id: 'local-vllm',
    label: '本机/局域网 OpenAI 服务 (127.0.0.1:8001)',
    endpoint: 'http://127.0.0.1:8001/v1/chat/completions',
    model: 'Qwen/Qwen2.5-7B-Instruct',
  },
];

export function isLoopbackLlmUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || '').trim());
    return (
      u.hostname === '127.0.0.1' ||
      u.hostname === 'localhost' ||
      u.hostname === '[::1]' ||
      u.hostname === '::1'
    );
  } catch {
    return false;
  }
}

export function normalizeChatCompletionsEndpoint(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return '';
  try {
    const u = new URL(trimmed);
    const cleanPath = u.pathname.replace(/\/+$/, '');
    if (/\/chat\/completions$/i.test(cleanPath)) {
      u.pathname = cleanPath;
      return u.toString();
    }
    if (/\/v1$/i.test(cleanPath)) {
      u.pathname = `${cleanPath}/chat/completions`;
      return u.toString();
    }
    if (!cleanPath) {
      u.pathname = '/v1/chat/completions';
      return u.toString();
    }
    u.pathname = `${cleanPath}/chat/completions`;
    return u.toString();
  } catch {
    const noSlash = trimmed.replace(/\/+$/, '');
    if (/\/chat\/completions$/i.test(noSlash)) return noSlash;
    if (/\/v1$/i.test(noSlash)) return `${noSlash}/chat/completions`;
    return `${noSlash}/v1/chat/completions`;
  }
}

export function buildPolishMessages({
  batchCues,
  prevContextLines = [],
  courseTitle = '',
  hotwords = '',
  extraPrompt = '',
}) {
  const cleanTitle = cleanExportTitle(courseTitle);
  const hw = String(hotwords || '').trim();
  const extra = String(extraPrompt || '').trim();

  const contextParts = [];
  if (cleanTitle) contextParts.push(`课程名称：${cleanTitle}`);
  if (hw) contextParts.push(`参考专业术语：${hw}`);
  if (extra) contextParts.push(`用户补充要求：${extra}`);

  const systemPrompt = [
    '你是一位严谨的高校课堂录音逐字稿校对与润色助手。',
    '请根据课程领域语境与上下文，修正语音识别结果中的同音错字、专业术语误识与明显断句标点问题，并适当顺滑口吃重复（保持教师原意，不要擅自扩写或编造内容）。',
    contextParts.length > 0 ? contextParts.join('；') : '',
    '严格遵守输出格式：',
    '1. 输入每一行格式为 `[编号] 原文`。你必须按相同 `[编号]` 逐条输出，不要合并或拆行，不要输出任何开场白、解释或 Markdown 代码块。',
    '2. 仅当某一行完全属于无意义杂音、单独语气词（如纯“嗯/啊/哎”）或提示词回声幻觉时，输出 `[编号] [DROP]`。',
  ]
    .filter(Boolean)
    .join('\n');

  const lines = [];
  if (prevContextLines.length > 0) {
    lines.push('【前文上文（仅供参考语境，请勿输出）】');
    for (const ctx of prevContextLines.slice(-2)) {
      lines.push(ctx);
    }
    lines.push('');
  }
  lines.push('【待校对逐字稿（逐条按 [编号] 输出）】');
  batchCues.forEach((cue, idx) => {
    lines.push(`[${idx}] ${String(cue?.text || '').replace(/\s+/g, ' ').trim()}`);
  });

  return [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: lines.join('\n') },
  ];
}

const LINE_INDEX_RE = /^\s*\[(\d+)\]\s*(.*)$/;
const DROP_MARKER_RE = /^\[?(?:DROP|DELETE|REMOVE)\]?$|^（删除）$/i;
const THINK_BLOCK_RE = /<think>[\s\S]*?<\/think>/gi;

export function parsePolishedBatchResponse(rawContent, batchCues) {
  let content = String(rawContent || '')
    .replace(THINK_BLOCK_RE, '')
    .trim();
  if (content.startsWith('```')) {
    content = content
      .replace(/^```[^\r\n]*\r?\n?/, '')
      .replace(/\r?\n?```\s*$/, '')
      .trim();
  }

  const parsedMap = new Map();
  for (const rawLine of content.split(/\r?\n/)) {
    const m = rawLine.match(LINE_INDEX_RE);
    if (!m) continue;
    const idx = Number(m[1]);
    const val = m[2].trim();
    if (!parsedMap.has(idx)) {
      parsedMap.set(idx, val);
    }
  }

  const cues = [];
  let modifiedCount = 0;
  let droppedCount = 0;

  batchCues.forEach((orig, idx) => {
    const origText = String(orig?.text || '').trim();
    if (!parsedMap.has(idx)) {
      cues.push(orig);
      return;
    }
    const candidate = parsedMap.get(idx);
    if (DROP_MARKER_RE.test(candidate)) {
      droppedCount++;
      return;
    }
    const maxAllowed = Math.max(80, Math.round(origText.length * 3.5) + 40);
    if (!candidate || candidate.length > maxAllowed) {
      cues.push(orig);
      return;
    }
    if (candidate !== origText) {
      modifiedCount++;
    }
    cues.push({
      ...orig,
      text: candidate,
      source: 'llm-polished',
    });
  });

  return { cues, modifiedCount, droppedCount, matchedLines: parsedMap.size };
}

async function fetchChatCompletion({ endpoint, apiKey, model, messages, maxTokens, fetchImpl = fetch, signal }) {
  const normalizedUrl = normalizeChatCompletionsEndpoint(endpoint);
  if (!normalizedUrl) {
    throw new Error('请填写 LLM 服务地址 (Endpoint)');
  }
  const isLocal = isLoopbackLlmUrl(normalizedUrl);
  if (!isLocal && !String(apiKey || '').trim()) {
    throw new Error('公网 LLM 接口需要填写 API Key');
  }

  const headers = { 'Content-Type': 'application/json' };
  if (String(apiKey || '').trim()) {
    headers.Authorization = `Bearer ${String(apiKey).trim()}`;
  }

  const body = {
    model: String(model || 'deepseek-chat').trim(),
    messages,
    temperature: 0.1,
    stream: false,
  };
  if (maxTokens) body.max_tokens = maxTokens;

  const init = {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal,
  };
  if (isLocal) {
    init.targetAddressSpace = 'loopback';
  }

  let resp;
  try {
    resp = await fetchImpl(normalizedUrl, init);
  } catch (err) {
    if (
      isLocal &&
      err instanceof TypeError &&
      /targetAddressSpace|enum/i.test(err.message || '')
    ) {
      delete init.targetAddressSpace;
      resp = await fetchImpl(normalizedUrl, init);
    } else {
      throw err;
    }
  }

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    const err = new Error(`LLM HTTP ${resp.status}: ${errText.slice(0, 140)}`);
    err.status = resp.status;
    err.noRetry = resp.status === 400 || resp.status === 401 || resp.status === 403 || resp.status === 404;
    throw err;
  }

  const data = await resp.json();
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || !content.trim()) {
    throw new Error('LLM 返回内容为空');
  }
  return content;
}

export function deriveModelsEndpoint(rawChatEndpoint) {
  const normalized = normalizeChatCompletionsEndpoint(rawChatEndpoint);
  if (!normalized) return '';
  if (/\/chat\/completions$/i.test(normalized)) {
    return normalized.replace(/\/chat\/completions$/i, '/models');
  }
  return `${normalized.replace(/\/+$/, '')}/models`;
}

export function prioritizeLlmModels(rawIds = []) {
  const unique = [];
  const seen = new Set();
  for (const raw of rawIds) {
    const id = String(raw || '').trim();
    if (id && !seen.has(id)) {
      seen.add(id);
      unique.push(id);
    }
  }
  const priorityMap = new Map(RECOMMENDED_USST_MODELS.map((id, idx) => [id, idx]));
  return unique.sort((a, b) => {
    const pa = priorityMap.has(a) ? priorityMap.get(a) : Number.MAX_SAFE_INTEGER;
    const pb = priorityMap.has(b) ? priorityMap.get(b) : Number.MAX_SAFE_INTEGER;
    if (pa !== pb) return pa - pb;
    return a.localeCompare(b);
  });
}

export async function fetchLlmModels(config, { fetchImpl = fetch, signal } = {}) {
  const modelsUrl = deriveModelsEndpoint(config?.endpoint);
  if (!modelsUrl) {
    throw new Error('请先填写 LLM 服务地址');
  }
  const isLocal = isLoopbackLlmUrl(modelsUrl);
  const apiKey = String(config?.apiKey || '').trim();
  if (!isLocal && !apiKey) {
    throw new Error('请先填写或同步 API Key');
  }

  const headers = {};
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const init = { method: 'GET', headers, signal };
  if (isLocal) {
    init.targetAddressSpace = 'loopback';
  }
  let resp;
  try {
    resp = await fetchImpl(modelsUrl, init);
  } catch (err) {
    if (
      isLocal &&
      err instanceof TypeError &&
      /targetAddressSpace|enum/i.test(err.message || '')
    ) {
      delete init.targetAddressSpace;
      resp = await fetchImpl(modelsUrl, init);
    } else {
      throw err;
    }
  }
  if (!resp.ok) {
    const body = await resp.text().catch(() => '');
    throw new Error(`获取模型失败 (HTTP ${resp.status}): ${body.slice(0, 120)}`);
  }
  const data = await resp.json();
  const ids = Array.isArray(data?.data) ? data.data.map((m) => m?.id).filter(Boolean) : [];
  return prioritizeLlmModels(ids);
}

export async function testLlmConnection(config, { fetchImpl = fetch, signal } = {}) {
  const preview = await fetchChatCompletion({
    endpoint: config?.endpoint,
    apiKey: config?.apiKey,
    model: config?.model,
    messages: [{ role: 'user', content: '请只回复 OK' }],
    maxTokens: 16,
    fetchImpl,
    signal,
  });
  return { ok: true, preview: preview.trim().slice(0, 80) };
}

export async function polishCuesWithLlm({
  cues,
  config,
  courseTitle = '',
  hotwords = '',
  batchSize = 25,
  fetchImpl = fetch,
  signal,
  onPartialCues,
  onProgress,
}) {
  if (!Array.isArray(cues) || cues.length === 0) {
    return { cues: [], totalBatches: 0, failedBatches: 0, modifiedCount: 0, droppedCount: 0 };
  }

  const safeBatchSize = Math.max(5, Math.min(40, Number(batchSize) || 25));
  const totalBatches = Math.ceil(cues.length / safeBatchSize);
  const resultCues = [];
  let prevContextLines = [];
  let failedBatches = 0;
  let modifiedCount = 0;
  let droppedCount = 0;

  for (let b = 0; b < totalBatches; b++) {
    if (signal?.aborted) {
      const abortErr = new Error('已取消 AI 润色');
      abortErr.name = 'AbortError';
      throw abortErr;
    }

    const start = b * safeBatchSize;
    const batchCues = cues.slice(start, start + safeBatchSize);
    const pct = Math.round((b / totalBatches) * 100);
    onProgress?.({
      batch: b + 1,
      totalBatches,
      percent: pct,
      message: `✨ AI 润色校对第 ${b + 1}/${totalBatches} 批...`,
    });

    const messages = buildPolishMessages({
      batchCues,
      prevContextLines,
      courseTitle,
      hotwords,
      extraPrompt: config?.extraPrompt || '',
    });

    let batchOut = null;
    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const raw = await fetchChatCompletion({
          endpoint: config?.endpoint,
          apiKey: config?.apiKey,
          model: config?.model,
          messages,
          fetchImpl,
          signal,
        });
        batchOut = parsePolishedBatchResponse(raw, batchCues);
        break;
      } catch (err) {
        if (signal?.aborted || err?.name === 'AbortError' || err?.noRetry) {
          if (err?.noRetry && b === 0) {
            throw err;
          }
          lastErr = err;
          break;
        }
        lastErr = err;
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, 400));
        }
      }
    }

    if (batchOut) {
      resultCues.push(...batchOut.cues);
      modifiedCount += batchOut.modifiedCount;
      droppedCount += batchOut.droppedCount;
      prevContextLines = batchOut.cues.slice(-2).map((c) => c.text);
    } else {
      if (lastErr?.noRetry && b === 0) {
        throw lastErr;
      }
      failedBatches++;
      resultCues.push(...batchCues);
      prevContextLines = batchCues.slice(-2).map((c) => c.text);
    }

    const remaining = cues.slice(start + batchCues.length);
    onPartialCues?.([...resultCues, ...remaining]);
  }

  onProgress?.({
    batch: totalBatches,
    totalBatches,
    percent: 100,
    message: `AI 润色完成（修正 ${modifiedCount} 条 · 清理 ${droppedCount} 条杂音${failedBatches > 0 ? ` · ${failedBatches} 批保留原文` : ''}）`,
  });

  return {
    cues: resultCues,
    totalBatches,
    failedBatches,
    modifiedCount,
    droppedCount,
  };
}
