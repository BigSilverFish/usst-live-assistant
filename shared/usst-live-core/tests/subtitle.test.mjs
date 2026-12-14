import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TranscriptStore,
  findCueAtTime,
  parseClockStringToMs,
  parsePlayerTimePair,
} from '../src/subtitle/transcript-store.js';
import {
  exportToMarkdown,
  exportToSrt,
  exportToTxt,
  exportToVtt,
  formatClockTime,
  formatSrtTimestamp,
} from '../src/subtitle/exporters.js';
import {
  buildAsrPrompt,
  cleanAsrText,
  cleanExportTitle,
} from '../src/subtitle/transcript-sanitizer.js';

test('TranscriptStore manages interim, dedup, time lookup, and search', () => {
  const store = new TranscriptStore();
  store.upsertInterim('今天讲', 1000);
  assert.equal(store.getState().interim.text, '今天讲');

  const c1 = store.commitFinal({ text: '今天讲线性代数', startMs: 1000, endMs: 3200 });
  assert.equal(c1.id, 1);
  assert.equal(store.getState().interim, null);

  // Duplicate trailing segment within 3s merges endMs instead of duplicating
  store.commitFinal({ text: '今天讲线性代数', startMs: 2500, endMs: 3800 });
  assert.equal(store.getState().cues.length, 1);
  assert.equal(store.getState().cues[0].endMs, 3800);

  store.commitFinal({ text: '请大家翻到矩阵乘法', startMs: 5000, endMs: 8500 });
  assert.equal(store.getCueAtTime(6000)?.id, 2);
  assert.equal(store.search('矩阵').length, 1);
});

test('exporters format SRT, VTT, TXT, and Markdown properly', () => {
  const cues = [
    { id: 1, startMs: 1250, endMs: 4500, text: '第一句字幕' },
    { id: 2, startMs: 3665000, endMs: 3669000, text: '一小时后的一句' },
  ];

  assert.equal(formatSrtTimestamp(1250), '00:00:01,250');
  assert.equal(formatClockTime(3665000), '01:01:05');

  const srt = exportToSrt(cues);
  assert.match(srt, /1\n00:00:01,250 --> 00:00:04,500\n第一句字幕/);

  const vtt = exportToVtt(cues);
  assert.ok(vtt.startsWith('WEBVTT\n\n'));
  assert.match(vtt, /01:01:05\.000 --> 01:01:09\.000/);

  const txt = exportToTxt(cues, { title: '高等数学' });
  assert.match(txt, /课程: 高等数学/);
  assert.match(txt, /\[00:01\] 第一句字幕/);

  const md = exportToMarkdown(cues, { title: '高等数学', teacher: '王教授' });
  assert.match(md, /# 高等数学/);
  assert.match(md, /\*\*授课教师\*\*: 王教授/);
  assert.match(md, /- `01:01:05` 一小时后的一句/);
});

test('findCueAtTime, parseClockStringToMs, and parsePlayerTimePair handle timed playback cleanly', () => {
  const cues = [
    { id: 1, startMs: 1000, endMs: 4000, text: '第一句' },
    { id: 2, startMs: 6000, endMs: 9000, text: '第二句' },
    { id: 3, startMs: 12000, endMs: 15000, text: '第三句' },
  ];

  assert.equal(findCueAtTime(cues, 500), null);
  assert.equal(findCueAtTime(cues, 2500)?.id, 1);
  assert.equal(findCueAtTime(cues, 4150)?.id, 1); // within 250ms graceMs
  assert.equal(findCueAtTime(cues, 5000), null);
  assert.equal(findCueAtTime(cues, 13000)?.id, 3);

  assert.equal(parseClockStringToMs('12:34'), (12 * 60 + 34) * 1000);
  assert.equal(parseClockStringToMs('01:05:09'), (3600 + 5 * 60 + 9) * 1000);
  assert.equal(parseClockStringToMs('invalid'), null);
  assert.equal(parseClockStringToMs('12:75'), null);

  assert.deepEqual(parsePlayerTimePair('01:23 / 50:00'), {
    currentTimeMs: 83000,
    durationMs: 3000000,
  });
  assert.deepEqual(parsePlayerTimePair('00:12:34 / 00:50:00'), {
    currentTimeMs: 754000,
    durationMs: 3000000,
  });
  assert.equal(parsePlayerTimePair('55:00 / 50:00'), null);
});

test('cleanAsrText removes repetition loops, short noise fillers, and preserves normal speech & numbers', () => {
  assert.equal(cleanAsrText('砰！'.repeat(120), 4000), '');
  assert.equal(cleanAsrText('今天讲图像缩放，砰！砰！砰！砰！砰！', 3500), '今天讲图像缩放');
  assert.equal(cleanAsrText('嗯。', 800), '');
  assert.equal(cleanAsrText('啊！', 1200), '');
  assert.equal(cleanAsrText('对。', 900), '对。');
  assert.equal(cleanAsrText('这个像素值是10000。', 2000), '这个像素值是10000。');
});

test('cleanExportTitle, buildAsrPrompt, and cleanAsrText prompt-echo guard behave accurately', () => {
  assert.equal(cleanExportTitle('资源管理'), '');
  assert.equal(cleanExportTitle('课程点播列表 - 资源管理'), '');
  assert.equal(cleanExportTitle('数字图像处理A'), '数字图像处理A');
  assert.equal(
    buildAsrPrompt('数字图像处理A', '零行零列，原图,缩放'),
    '数字图像处理A，零行零列，原图，缩放',
  );
  // Prompt echo suppression & legacy echo cleanup (including course-code suffix stripped stem & multi-filler noise)
  assert.equal(cleanAsrText('课程：数字图像处理A。', 1200, '数字图像处理A'), '');
  assert.equal(cleanAsrText('数字图像处理A。', 1500, '数字图像处理A，缩放，插值'), '');
  assert.equal(cleanAsrText('数字图像处理。', 5200, '数字图像处理A，缩放'), '');
  assert.equal(cleanAsrText('缩放。插值。', 1200, '数字图像处理A，缩放，插值'), '');
  assert.equal(cleanAsrText('啊，哎。', 3200, '数字图像处理A'), '');
  assert.equal(cleanAsrText('嗯。', 4200, '数字图像处理A'), '');
  assert.equal(cleanAsrText('对。', 900, '数字图像处理A'), '对。');
  // Preserve genuine lecture sentences containing course name
  assert.equal(
    cleanAsrText('虽然我们处在数字图像处理里面，但其实是线性代数。', 4200, '数字图像处理A'),
    '虽然我们处在数字图像处理里面，但其实是线性代数。',
  );
  // Strip leaked prompt prefix followed by genuine speech
  assert.equal(
    cleanAsrText('数字图像处理A，今天我们来看矩阵平移关系。', 3500, '数字图像处理A'),
    '今天我们来看矩阵平移关系。',
  );
  const md = exportToMarkdown([{ id: 1, startMs: 0, endMs: 1000, text: '你好' }], { title: '资源管理' });
  assert.match(md, /^# 课程逐字稿笔记/);
});
