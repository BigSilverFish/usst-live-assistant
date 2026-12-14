import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assembleAgentReadyMarkdown,
  buildLectureNotesMessages,
  formatTranscriptForNotes,
  generateLectureNotesWithLlm,
  parseSseDeltaLine,
} from '../src/subtitle/lecture-notes-generator.js';

test('formatTranscriptForNotes and buildLectureNotesMessages format timestamps and strip placeholder titles', () => {
  const cues = [
    { startMs: 0, endMs: 2500, text: '今天我们讲图像平移变换。' },
    { startMs: 83000, endMs: 86000, text: 'x1 等于 x0 加 dx。' },
  ];
  assert.equal(formatTranscriptForNotes(cues), '[00:00] 今天我们讲图像平移变换。\n[01:23] x1 等于 x0 加 dx。');

  const msgs = buildLectureNotesMessages({
    cues,
    meta: { courseTitle: '资源管理', teacher: '张老师' },
    hotwords: '平移变换,线性代数',
  });
  assert.match(msgs[0].content, /课程：课堂讲义/);
  assert.match(msgs[0].content, /## 4\. 教师强调与期末考点雷达/);
  assert.match(msgs[1].content, /\[01:23\] x1 等于 x0 加 dx。/);
});

test('assembleAgentReadyMarkdown extracts KEYWORDS, strips <think> & fences, and emits YAML frontmatter', () => {
  const raw = `<think>分析整节内容...</think>
\`\`\`markdown
---
title: duplicate
---
KEYWORDS: 平移变换, 缩放, 双线性内插, 池化
## 1. 本节主线速览
本节介绍图像几何变换的核心公式 [00:00]。

## 2. 核心知识点与数学公式
- 平移公式：$x' = x + \\Delta x$ [00:10]
\`\`\``;

  const res = assembleAgentReadyMarkdown(raw, {
    courseTitle: '数字图像处理A',
    episode: '第12节',
    teacher: '张荣福',
    classroom: '一教213',
    duration: '50:02',
    cueCount: 247,
    model: 'DeepSeek-V4-Flash',
    generatedAt: '2026-12-09 11:05',
  });

  assert.deepEqual(res.keywords, ['平移变换', '缩放', '双线性内插', '池化']);
  assert.match(res.markdown, /^---\nschema: usst-lecture-notes\/v1\ncourse: 数字图像处理A\n/);
  assert.match(res.markdown, /keywords: \[平移变换, 缩放, 双线性内插, 池化\]/);
  assert.match(res.markdown, /# 数字图像处理A · 第12节 课堂讲义/);
  assert.doesNotMatch(res.markdown, /<think>/);
  assert.doesNotMatch(res.markdown, /KEYWORDS:/);
  assert.doesNotMatch(res.markdown, /title: duplicate/);
  assert.ok(res.charCount > 30);
});

test('parseSseDeltaLine and generateLectureNotesWithLlm handle SSE streaming and JSON fallback cleanly', async () => {
  assert.equal(parseSseDeltaLine('data: [DONE]'), null);
  assert.equal(parseSseDeltaLine(': keep-alive'), null);
  assert.equal(parseSseDeltaLine('data: {"choices":[{"delta":{"reasoning_content":"think"}}]}'), null);
  assert.equal(parseSseDeltaLine('data: {"choices":[{"delta":{"content":"你好"}}]}'), '你好');

  const encoder = new TextEncoder();
  const sseChunks = [
    'data: {"choices":[{"delta":{"content":"KEYWORDS: 图像缩放, 池化\\n"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"## 1. 本节主线速览\\n核心讲解缩放与池化 [25:39]。"}}]}\n\n',
    'data: [DONE]\n\n',
  ];

  const stream = new ReadableStream({
    start(controller) {
      for (const c of sseChunks) controller.enqueue(encoder.encode(c));
      controller.close();
    },
  });

  const progressSeen = [];
  const sseResult = await generateLectureNotesWithLlm({
    cues: [{ startMs: 1539000, endMs: 1545000, text: '图像缩放与池化' }],
    config: { endpoint: 'http://127.0.0.1:8001', model: 'mock-v4' },
    meta: { courseTitle: '数字图像处理A', generatedAt: '2026-12-09 11:05' },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      headers: { get: () => 'text/event-stream; charset=utf-8' },
      body: stream,
    }),
    onProgress: (p) => progressSeen.push(p),
  });

  assert.deepEqual(sseResult.keywords, ['图像缩放', '池化']);
  assert.match(sseResult.markdown, /schema: usst-lecture-notes\/v1/);
  assert.match(sseResult.markdown, /核心讲解缩放与池化 \[25:39\]/);
  assert.ok(progressSeen.length >= 2);

  // JSON fallback test
  const jsonResult = await generateLectureNotesWithLlm({
    cues: [{ startMs: 0, endMs: 2000, text: '测试内容' }],
    config: { endpoint: 'http://127.0.0.1:8001', model: 'mock-json' },
    meta: { courseTitle: '线性代数' },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      async json() {
        return {
          choices: [{ message: { content: 'KEYWORDS: 矩阵\n## 1. 本节主线速览\n测试 [00:00]' } }],
        };
      },
    }),
  });
  assert.deepEqual(jsonResult.keywords, ['矩阵']);
  assert.match(jsonResult.markdown, /course: 线性代数/);
});
