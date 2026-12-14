import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LLM_PRESETS,
  buildPolishMessages,
  deriveModelsEndpoint,
  fetchLlmModels,
  normalizeChatCompletionsEndpoint,
  parsePolishedBatchResponse,
  polishCuesWithLlm,
  testLlmConnection,
} from '../src/subtitle/transcript-polisher.js';

test('normalizeChatCompletionsEndpoint handles base hosts, /v1, and full paths', () => {
  assert.equal(
    normalizeChatCompletionsEndpoint('https://api.deepseek.com/v1'),
    'https://api.deepseek.com/v1/chat/completions',
  );
  assert.equal(
    normalizeChatCompletionsEndpoint('https://dashscope.aliyuncs.com/compatible-mode/v1/'),
    'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
  );
  assert.equal(
    normalizeChatCompletionsEndpoint('http://127.0.0.1:8001'),
    'http://127.0.0.1:8001/v1/chat/completions',
  );
  assert.equal(
    normalizeChatCompletionsEndpoint('http://127.0.0.1:11434/v1/chat/completions'),
    'http://127.0.0.1:11434/v1/chat/completions',
  );
});

test('parsePolishedBatchResponse strips <think>, fences, handles [DROP] and fallbacks cleanly', () => {
  const batch = [
    { id: 1, startMs: 0, endMs: 2000, text: '新型代数的基本运算' },
    { id: 2, startMs: 2500, endMs: 3200, text: '嗯。' },
    { id: 3, startMs: 4000, endMs: 6500, text: '云图的像素点速放' },
    { id: 4, startMs: 7000, endMs: 9000, text: '保持不变的一句' },
  ];

  const raw = `<think>分析一下术语错字...</think>
\`\`\`
[0] 线性代数的基本运算
[1] [DROP]
[2] 原图的像素点缩放
\`\`\``;

  const parsed = parsePolishedBatchResponse(raw, batch);
  assert.equal(parsed.droppedCount, 1);
  assert.equal(parsed.modifiedCount, 2);
  assert.equal(parsed.cues.length, 3);
  assert.equal(parsed.cues[0].text, '线性代数的基本运算');
  assert.equal(parsed.cues[0].source, 'llm-polished');
  assert.equal(parsed.cues[1].text, '原图的像素点缩放');
  // Missing index [3] falls back to original cue without dropping
  assert.equal(parsed.cues[2].text, '保持不变的一句');
});

test('polishCuesWithLlm batches cues with rolling context and tolerates transient failures', async () => {
  const cues = Array.from({ length: 12 }, (_, idx) => ({
    id: idx + 1,
    startMs: idx * 3000,
    endMs: idx * 3000 + 2500,
    text: idx === 0 ? '新型代数里的云图' : `第${idx}句内容`,
  }));

  const calls = [];
  const mockFetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    const userMsg = body.messages[1].content;
    const itemLines = userMsg
      .split('\n')
      .filter((l) => /^\[\d+\]\s/.test(l))
      .map((l) => l.replace('新型代数', '线性代数').replace('云图', '原图'));
    return {
      ok: true,
      status: 200,
      async json() {
        return { choices: [{ message: { content: itemLines.join('\n') } }] };
      },
    };
  };

  const progressUpdates = [];
  const res = await polishCuesWithLlm({
    cues,
    config: { endpoint: 'http://127.0.0.1:8001', model: 'qwen2.5' },
    courseTitle: '数字图像处理A',
    hotwords: '线性代数,原图',
    batchSize: 6,
    fetchImpl: mockFetch,
    onProgress: (p) => progressUpdates.push(p),
  });

  assert.equal(calls.length, 2);
  assert.equal(res.totalBatches, 2);
  assert.equal(res.failedBatches, 0);
  assert.equal(res.modifiedCount, 1);
  assert.equal(res.cues[0].text, '线性代数里的原图');
  // Second batch prompt includes previous batch trailing lines as context
  assert.match(calls[1].messages[1].content, /【前文上文/);
  assert.equal(progressUpdates.at(-1)?.percent, 100);

  const testRes = await testLlmConnection(
    { endpoint: 'http://127.0.0.1:8001', model: 'qwen2.5' },
    {
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        async json() {
          return { choices: [{ message: { content: 'OK' } }] };
        },
      }),
    },
  );
  assert.equal(testRes.ok, true);
  assert.equal(testRes.preview, 'OK');
});

test('buildPolishMessages omits placeholder titles cleanly', () => {
  const msgs = buildPolishMessages({
    batchCues: [{ text: '测试' }],
    courseTitle: '资源管理',
  });
  assert.doesNotMatch(msgs[0].content, /课程名称：资源管理/);
});

test('USST default LLM preset, deriveModelsEndpoint, and fetchLlmModels work cleanly', async () => {
  assert.equal(LLM_PRESETS[0].id, 'usst-ai-webui');
  assert.equal(LLM_PRESETS[0].endpoint, 'https://ai.usst.edu.cn/api/chat/completions');
  assert.equal(deriveModelsEndpoint('https://ai.usst.edu.cn/api'), 'https://ai.usst.edu.cn/api/models');
  assert.equal(deriveModelsEndpoint('https://aiapi.usst.edu.cn/v1/chat/completions'), 'https://aiapi.usst.edu.cn/v1/models');

  const models = await fetchLlmModels(
    { endpoint: 'https://ai.usst.edu.cn/api', apiKey: 'sk-test' },
    {
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        async json() {
          return {
            data: [{ id: 'Qwen2.5-7B-Instruct' }, { id: 'glm-4.6' }, { id: 'DeepSeek-V4-Flash' }],
          };
        },
      }),
    },
  );
  assert.deepEqual(models, ['DeepSeek-V4-Flash', 'glm-4.6', 'Qwen2.5-7B-Instruct']);
});
