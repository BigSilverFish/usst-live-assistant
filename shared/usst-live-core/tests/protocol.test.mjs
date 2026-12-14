import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildFullPlayUrl,
  classifyMediaUrl,
  getCameraViewName,
  getTargetAddressSpace,
  isLocalOrLanUrl,
  isLoopbackUrl,
  sanitizeFilename,
} from '../src/protocol/live-constants.js';
import {
  parseSubtitleText,
  parseVideoInfoPayload,
  parseVodDetailPayload,
} from '../src/protocol/api-parser.js';

test('live-constants resolves camera names, tokens, and media kinds', () => {
  assert.equal(getCameraViewName(5), 'PPT大屏采集卡');
  assert.equal(getCameraViewName(99), '机位 99');

  assert.equal(
    buildFullPlayUrl('https://cdn.usst.edu.cn/live/ch5.flv', 'abc123'),
    'https://cdn.usst.edu.cn/live/ch5.flv?account_token=abc123',
  );
  assert.equal(
    buildFullPlayUrl('https://cdn.usst.edu.cn/live/ch5.flv?foo=1', 'abc123'),
    'https://cdn.usst.edu.cn/live/ch5.flv?foo=1&account_token=abc123',
  );
  assert.equal(
    buildFullPlayUrl('https://cdn.usst.edu.cn/live/ch5.flv?account_token=old', 'new'),
    'https://cdn.usst.edu.cn/live/ch5.flv?account_token=old',
  );

  assert.equal(classifyMediaUrl('https://x.usst.edu.cn/a/b.m3u8?token=1'), 'hls');
  assert.equal(classifyMediaUrl('https://x.usst.edu.cn/a/b.flv'), 'flv');
  assert.equal(classifyMediaUrl('https://x.usst.edu.cn/a/b.mp4'), 'mp4');
  assert.equal(classifyMediaUrl('https://x.usst.edu.cn/a/sub.vtt'), 'vtt');
  assert.equal(sanitizeFilename('高数(A): 第一讲/导数?'), '高数(A)_ 第一讲_导数_');
});

test('parseVideoInfoPayload parses camera view list from data wrapper', () => {
  const sample = {
    status: 200,
    data: {
      teclId: 'T001',
      lvcrLiveStatus: 1,
      courseDeviceViewDtoList: [
        {
          deviViewNum: 5,
          chanNameMainPlayUrl: 'https://live.usst.edu.cn/stream/ch5.flv',
          mainTokenStr: 'tok5',
          deviceStatus: 1,
        },
        {
          deviViewNum: 2,
          chanNameMainPlayUrl: 'https://live.usst.edu.cn/stream/ch2.m3u8?account_token=tok2',
          mainTokenStr: 'tok2',
          deviceStatus: 1,
        },
      ],
    },
  };

  const parsed = parseVideoInfoPayload(sample);
  assert.equal(parsed.teclId, 'T001');
  assert.equal(parsed.liveStatus, 1);
  assert.equal(parsed.streams.length, 2);
  assert.equal(parsed.streams[0].viewName, 'PPT大屏采集卡');
  assert.equal(parsed.streams[0].kind, 'flv');
  assert.equal(
    parsed.streams[0].fullUrl,
    'https://live.usst.edu.cn/stream/ch5.flv?account_token=tok5',
  );
  assert.equal(parsed.streams[1].kind, 'hls');
});

test('parseVodDetailPayload extracts nested media, subtitles, and metadata', () => {
  const sample = {
    status: 200,
    result: {
      subjName: '数据结构与算法',
      teclTeacNames: ['张老师', '李老师'],
      clroName: '一教203',
      videos: [
        {
          deviViewNum: 5,
          playUrl: 'https://vod.usst.edu.cn/vod/ppt.mp4',
          subtitleUrl: 'https://vod.usst.edu.cn/vod/caption.vtt',
        },
      ],
      transcripts: [
        { beginTime: 1000, endTime: 3500, text: '欢迎来到数据结构课程' },
        { beginTime: 4000, endTime: 7200, text: '今天我们讲解二叉树' },
      ],
    },
  };

  const vod = parseVodDetailPayload(sample);
  assert.equal(vod.courseTitle, '数据结构与算法');
  assert.equal(vod.teacher, '张老师、李老师');
  assert.equal(vod.classroom, '一教203');
  assert.equal(vod.mediaUrls.length, 1);
  assert.equal(vod.mediaUrls[0].kind, 'mp4');
  assert.equal(vod.subtitleUrls.length, 1);
  assert.equal(vod.subtitleUrls[0].kind, 'vtt');
  assert.equal(vod.inlineCues.length, 2);
  assert.equal(vod.inlineCues[1].text, '今天我们讲解二叉树');
});

test('parseSubtitleText handles WebVTT and SRT accurately', () => {
  const vtt = `WEBVTT

00:00:01.250 --> 00:00:04.500 align:center
大家好，今天开始上课

00:01:02.000 --> 00:01:05.500
请看<b>PPT</b>第五页
`;
  const vttCues = parseSubtitleText(vtt, 'vtt');
  assert.equal(vttCues.length, 2);
  assert.equal(vttCues[0].startMs, 1250);
  assert.equal(vttCues[0].endMs, 4500);
  assert.equal(vttCues[1].text, '请看PPT第五页');
  assert.equal(vttCues[1].startMs, 62000);

  const srt = `1
00:00:05,100 --> 00:00:08,200
第一句测试
`;
  const srtCues = parseSubtitleText(srt, 'srt');
  assert.equal(srtCues.length, 1);
  assert.equal(srtCues[0].startMs, 5100);
  assert.equal(srtCues[0].endMs, 8200);
});

test('getTargetAddressSpace classifies loopback, LAN, and public hosts accurately', () => {
  for (const url of [
    'http://127.0.0.1:8000/v1/audio/transcriptions',
    'http://localhost:8000/v1/audio/transcriptions',
    'http://[::1]:8000/v1/audio/transcriptions',
  ]) {
    assert.equal(getTargetAddressSpace(url), 'loopback');
    assert.equal(isLoopbackUrl(url), true);
    assert.equal(isLocalOrLanUrl(url), true);
  }

  for (const url of [
    'http://192.168.1.50:8000/v1/audio/transcriptions',
    'http://10.0.0.8:8000/v1/audio/transcriptions',
    'http://172.16.5.4:8000/v1/audio/transcriptions',
    'http://172.31.255.1:8000/v1/audio/transcriptions',
    'http://100.64.0.1:8000/v1/audio/transcriptions',
    'http://169.254.1.1:8000/v1/audio/transcriptions',
    'http://gpu-box.local:8000/v1/audio/transcriptions',
    'http://asr-host:8000/v1/audio/transcriptions',
    'http://[fd00::1]:8000/v1/audio/transcriptions',
  ]) {
    assert.equal(getTargetAddressSpace(url), 'local', `Expected local for ${url}`);
    assert.equal(isLoopbackUrl(url), false);
    assert.equal(isLocalOrLanUrl(url), true);
  }

  for (const url of [
    'http://172.32.0.1:8000/v1/audio/transcriptions',
    'http://8.8.8.8/v1/audio/transcriptions',
    'https://api.openai.com/v1/audio/transcriptions',
    'https://dashscope.aliyuncs.com/api-ws/v1/realtime',
    'not-a-url',
  ]) {
    assert.equal(getTargetAddressSpace(url), null, `Expected null for ${url}`);
    assert.equal(isLoopbackUrl(url), false);
    assert.equal(isLocalOrLanUrl(url), false);
  }
});
