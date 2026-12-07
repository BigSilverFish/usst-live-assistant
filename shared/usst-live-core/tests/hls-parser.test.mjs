import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isMasterPlaylist,
  parseMasterPlaylist,
  parseMediaPlaylist,
  sequenceToIvBytes,
} from '../src/protocol/hls-parser.js';

test('parseMasterPlaylist extracts and sorts variants by bandwidth', () => {
  const master = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aac",NAME="Teacher",LANGUAGE="zh",URI="audio/zh.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=1280x720,AUDIO="aac"
low/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2400000,RESOLUTION=1920x1080,AUDIO="aac"
high/index.m3u8
`;

  assert.equal(isMasterPlaylist(master), true);
  const parsed = parseMasterPlaylist(master, 'https://cdn.usst.edu.cn/course/master.m3u8');
  assert.equal(parsed.variants.length, 2);
  assert.equal(parsed.variants[0].bandwidth, 2400000);
  assert.equal(parsed.variants[0].url, 'https://cdn.usst.edu.cn/course/high/index.m3u8');
  assert.equal(parsed.audioRenditions.length, 1);
  assert.equal(parsed.audioRenditions[0].url, 'https://cdn.usst.edu.cn/course/audio/zh.m3u8');
});

test('parseMediaPlaylist resolves relative segments, fMP4 map, and AES-128 keys', () => {
  const media = `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-TARGETDURATION:6
#EXT-X-MEDIA-SEQUENCE:10
#EXT-X-MAP:URI="init.mp4"
#EXT-X-KEY:METHOD=AES-128,URI="/keys/k1.key"
#EXTINF:5.5,
seg10.m4s
#EXT-X-KEY:METHOD=AES-128,URI="k2.key",IV=0x000000000000000000000000000000ff
#EXTINF:6.0,
seg11.m4s
#EXT-X-ENDLIST
`;

  assert.equal(isMasterPlaylist(media), false);
  const parsed = parseMediaPlaylist(media, 'https://cdn.usst.edu.cn/course/high/index.m3u8');
  assert.equal(parsed.isVod, true);
  assert.equal(parsed.initMapUrl, 'https://cdn.usst.edu.cn/course/high/init.mp4');
  assert.equal(parsed.segments.length, 2);
  assert.equal(parsed.totalDuration, 11.5);

  const s0 = parsed.segments[0];
  assert.equal(s0.sequence, 10);
  assert.equal(s0.url, 'https://cdn.usst.edu.cn/course/high/seg10.m4s');
  assert.equal(s0.key.uri, 'https://cdn.usst.edu.cn/keys/k1.key');
  assert.deepEqual(s0.key.iv, sequenceToIvBytes(10));

  const s1 = parsed.segments[1];
  assert.equal(s1.key.uri, 'https://cdn.usst.edu.cn/course/high/k2.key');
  assert.equal(s1.key.iv[15], 255);
});
