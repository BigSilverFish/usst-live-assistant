import { getTargetAddressSpace } from '../protocol/live-constants.js';
import { formatClockTime } from './exporters.js';
import { cleanExportTitle } from './transcript-sanitizer.js';
import { isLoopbackLlmUrl, normalizeChatCompletionsEndpoint } from './transcript-polisher.js';

const THINK_BLOCK_RE = /<think>[\s\S]*?<\/think>/gi;
const KEYWORDS_LINE_RE = /^(?:KEYWORDS|关键词)\s*[：:]\s*(.+)$/im;
const FRONTMATTER_BLOCK_RE = /^---\r?\n[\s\S]*?\r?\n---\r?\n*/;

export function formatTranscriptForNotes(cues) {
  if (!Array.isArray(cues) || cues.length === 0) return '';
  return cues
    .map((cue) => {
      const ts = formatClockTime(Math.max(0, Number(cue?.startMs) || 0));
      const text = String(cue?.text || '').replace(/\s+/g, ' ').trim();
      return text ? `[${ts}] ${text}` : '';
    })
    .filter(Boolean)
    .join('\n');
}

export function buildLectureNotesMessages({
  cues,
  meta = {},
  hotwords = '',
  extraPrompt = '',
}) {
  const cleanCourse = cleanExportTitle(meta?.courseTitle || meta?.title) || '课堂讲义';
  const episode = String(meta?.episode || '').trim();
  const teacher = String(meta?.teacher || '').trim();
  const classroom = String(meta?.classroom || '').trim();
  const duration = String(meta?.duration || '').trim();
  const hw = String(hotwords || '').trim();
  const extra = String(extraPrompt || '').trim();

  const metaHints = [
    `课程：${cleanCourse}`,
    episode ? `课节：${episode}` : '',
    teacher ? `主讲教师：${teacher}` : '',
    classroom ? `教室：${classroom}` : '',
    duration ? `时长：${duration}` : '',
    hw ? `参考术语：${hw}` : '',
    extra ? `补充要求：${extra}` : '',
  ]
    .filter(Boolean)
    .join(' · ');

  const systemPrompt = [
    '你是一位严谨的高校理工/专业课教研助手，负责把带时间轴的课堂语音转写稿提炼为一份「既便于学生复习、又便于后续知识库/大模型智能体对齐教材与PPT」的高质量结构化 Markdown 课堂讲义。',
    metaHints,
    '',
    '请严格遵守以下输出规范：',
    '1. 第一行必须仅输出：KEYWORDS: 关键词1, 关键词2, 关键词3, 关键词4, 关键词5（5~10个核心概念，英文逗号分隔，不加解释）。',
    '2. 从下一行开始，严格按以下 5 个二级标题依次组织正文（不要输出 YAML frontmatter，不要用 ```markdown 代码块包裹整篇内容）：',
    '   ## 1. 本节主线速览',
    '   （用 3~5 句话高度概括本节核心脉络与教学目标）',
    '   ## 2. 核心知识点与数学公式',
    '   （分层整理定义、原理、推导与物理/几何意义；将口述公式准确还原为标准 LaTeX 行内 `$...$` 或块级 `$$...$$`；每条核心知识点/公式末尾必须标注原文时间锚点 `[MM:SS]`）',
    '   ## 3. 课堂例题与推导细节',
    '   （保留教师课上所讲的具体算例数字、矩阵维数、坐标点与分步演算过程，避免泛泛而谈；附 `[MM:SS]`）',
    '   ## 4. 教师强调与期末考点雷达',
    '   （专项提炼教师随口提及的往年考题、易错点、作业/实验提醒或重点强调，并附 `[MM:SS]`；若原文未提及考试提示则如实说明“本节未直接提及明确考核提示”并总结容易混淆的概念，绝不编造）',
    '   ## 5. 本节符号与术语约定',
    '   （使用 Markdown 表格 `| 符号/术语 | 课堂含义 | 备注 |` 列出教师在本节使用的变量符号与专业术语，便于下游对齐电子教材与 PPT）',
    '3. 请结合语境自动顺手修正逐字稿中残留的同音错字，去除闲聊与口头语，但绝不臆造逐字稿之外的内容或虚构时间点。',
  ].join('\n');

  const transcript = formatTranscriptForNotes(cues);
  const userPrompt = `请根据以下课堂逐字稿提炼结构化课堂讲义（共 ${cues.length} 条记录）：\n\n${transcript}`;

  return [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userPrompt },
  ];
}

function escapeYamlScalar(value) {
  const s = String(value || '').trim();
  if (!s) return '""';
  if (/[:#\[\]{}&*!|>'",@`\n]|^\s|\s$/.test(s)) {
    return JSON.stringify(s);
  }
  return s;
}

export function assembleAgentReadyMarkdown(rawBody, meta = {}) {
  let body = String(rawBody || '')
    .replace(THINK_BLOCK_RE, '')
    .trim();

  if (body.startsWith('```')) {
    body = body
      .replace(/^```[^\r\n]*\r?\n?/, '')
      .replace(/\r?\n?```\s*$/, '')
      .trim();
  }

  // Strip any accidental YAML frontmatter emitted by the LLM itself
  body = body.replace(FRONTMATTER_BLOCK_RE, '').trim();

  const keywords = [];
  const kwSeen = new Set();
  const kwMatch = body.match(KEYWORDS_LINE_RE);
  if (kwMatch) {
    kwMatch[1]
      .split(/[，,、；;]+/)
      .map((s) => s.trim())
      .filter(Boolean)
      .forEach((kw) => {
        if (!kwSeen.has(kw)) {
          kwSeen.add(kw);
          keywords.push(kw);
        }
      });
    body = body.replace(KEYWORDS_LINE_RE, '').trim();
  }

  const course = cleanExportTitle(meta?.courseTitle || meta?.title) || '课堂讲义';
  const episode = String(meta?.episode || '').trim();
  const teacher = String(meta?.teacher || '').trim();
  const classroom = String(meta?.classroom || '').trim();
  const duration = String(meta?.duration || '').trim();
  const model = String(meta?.model || '').trim();
  const generatedAt = String(meta?.generatedAt || new Date().toISOString().slice(0, 16).replace('T', ' ')).trim();
  const sourceCues = Number(meta?.cueCount) || 0;

  const yamlLines = [
    '---',
    'schema: usst-lecture-notes/v1',
    `course: ${escapeYamlScalar(course)}`,
  ];
  if (episode) yamlLines.push(`episode: ${escapeYamlScalar(episode)}`);
  if (teacher) yamlLines.push(`teacher: ${escapeYamlScalar(teacher)}`);
  if (classroom) yamlLines.push(`classroom: ${escapeYamlScalar(classroom)}`);
  if (duration) yamlLines.push(`duration: ${escapeYamlScalar(duration)}`);
  if (sourceCues > 0) yamlLines.push(`source_cues: ${sourceCues}`);
  if (model) yamlLines.push(`model: ${escapeYamlScalar(model)}`);
  yamlLines.push(`generated_at: ${escapeYamlScalar(generatedAt)}`);
  if (keywords.length > 0) {
    yamlLines.push(`keywords: [${keywords.map(escapeYamlScalar).join(', ')}]`);
  } else {
    yamlLines.push('keywords: []');
  }
  yamlLines.push('---', '');

  const hasH1 = /^#\s+/.test(body);
  const heading = hasH1 ? '' : `# ${course}${episode ? ` · ${episode}` : ''} 课堂讲义\n\n`;
  const markdown = `${yamlLines.join('\n')}${heading}${body}\n`;

  return {
    markdown,
    keywords,
    charCount: body.replace(/\s+/g, '').length,
  };
}

export function parseSseDeltaLine(rawLine) {
  const trimmed = String(rawLine || '').trim();
  if (!trimmed.startsWith('data:')) return null;
  const payload = trimmed.slice(5).trim();
  if (!payload || payload === '[DONE]') return null;
  try {
    const obj = JSON.parse(payload);
    const content = obj?.choices?.[0]?.delta?.content;
    return typeof content === 'string' && content.length > 0 ? content : null;
  } catch {
    return null;
  }
}

function visibleCharCount(rawContent) {
  return String(rawContent || '')
    .replace(THINK_BLOCK_RE, '')
    .replace(/<think>[\s\S]*$/i, '')
    .replace(/\s+/g, '')
    .length;
}

export async function generateLectureNotesWithLlm({
  cues,
  config,
  meta = {},
  hotwords = '',
  fetchImpl = fetch,
  signal,
  onChunk,
  onProgress,
}) {
  if (!Array.isArray(cues) || cues.length === 0) {
    throw new Error('当前没有可用于生成讲义的逐字稿');
  }

  const normalizedUrl = normalizeChatCompletionsEndpoint(config?.endpoint);
  if (!normalizedUrl) {
    throw new Error('请先配置 LLM 服务地址 (Endpoint)');
  }
  const isLocal = isLoopbackLlmUrl(normalizedUrl);
  const apiKey = String(config?.apiKey || '').trim();
  if (!isLocal && !apiKey) {
    throw new Error('公网 LLM 接口需要填写 API Key');
  }

  const model = String(config?.model || 'deepseek-chat').trim();
  const messages = buildLectureNotesMessages({
    cues,
    meta,
    hotwords,
    extraPrompt: config?.extraPrompt || '',
  });

  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const addrSpace = getTargetAddressSpace(normalizedUrl);
  const init = {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model,
      messages,
      temperature: 0.2,
      stream: true,
    }),
    signal,
  };
  if (addrSpace) {
    init.targetAddressSpace = addrSpace;
  }

  onProgress?.({ charCount: 0, message: `📝 正在调用 ${model} 提炼结构化讲义...` });

  let resp;
  try {
    resp = await fetchImpl(normalizedUrl, init);
  } catch (err) {
    if (
      addrSpace &&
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
    throw new Error(`LLM HTTP ${resp.status}: ${errText.slice(0, 160)}`);
  }

  let rawContent = '';
  const contentType = String(resp.headers?.get?.('content-type') || '').toLowerCase();
  if (contentType.includes('text/event-stream') && resp.body && typeof resp.body.getReader === 'function') {
    const reader = resp.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    while (true) {
      if (signal?.aborted) {
        try { await reader.cancel(); } catch {}
        const abortErr = new Error('已停止生成讲义');
        abortErr.name = 'AbortError';
        throw abortErr;
      }
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        const delta = parseSseDeltaLine(line);
        if (delta) {
          rawContent += delta;
          onChunk?.(rawContent);
          const chars = visibleCharCount(rawContent);
          onProgress?.({ charCount: chars, message: `📝 正在生成课堂讲义 (${chars} 字)...` });
        }
      }
    }
    if (buffer.trim()) {
      const delta = parseSseDeltaLine(buffer);
      if (delta) {
        rawContent += delta;
        onChunk?.(rawContent);
      }
    }
  } else {
    const data = await resp.json();
    rawContent = String(data?.choices?.[0]?.message?.content || '');
  }

  if (!rawContent.trim()) {
    throw new Error('LLM 未返回有效讲义内容');
  }

  const assembled = assembleAgentReadyMarkdown(rawContent, {
    ...meta,
    model,
    cueCount: cues.length,
  });
  onProgress?.({ charCount: assembled.charCount, message: `📝 课堂讲义已生成 (${assembled.charCount} 字)` });
  return assembled;
}
