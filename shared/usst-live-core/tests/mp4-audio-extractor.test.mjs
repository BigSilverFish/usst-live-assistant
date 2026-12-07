import test from 'node:test';
import assert from 'node:assert/strict';
import {
  StreamAudioChunkCollector,
  buildAudioOnlyM4a,
  buildMultiRangeBatches,
  extractMultipartBoundary,
  parseMp4AudioTrackFromMoov,
  parseMultipartByteRanges,
  readTopLevelBoxes,
} from '../src/media/mp4-audio-extractor.js';

function u32(val) {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, val >>> 0, false);
  return b;
}

function u64(val) {
  const b = new Uint8Array(8);
  const dv = new DataView(b.buffer);
  dv.setUint32(0, Math.floor(val / 4294967296) >>> 0, false);
  dv.setUint32(4, val % 4294967296 >>> 0, false);
  return b;
}

function ascii(str) {
  return Uint8Array.from(str, (c) => c.charCodeAt(0));
}

function concatBytes(parts) {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function makeBox(type, payload) {
  return concatBytes([u32(8 + payload.length), ascii(type), payload]);
}

function makeFullBox(type, version, flags, payload) {
  const vf = new Uint8Array(4);
  vf[0] = version & 0xff;
  vf[1] = (flags >>> 16) & 0xff;
  vf[2] = (flags >>> 8) & 0xff;
  vf[3] = flags & 0xff;
  return makeBox(type, concatBytes([vf, payload]));
}

function buildTrackBox({ handlerType, sampleSizes, stscEntries, chunkOffsets, useCo64 }) {
  const hdlrPayload = concatBytes([
    new Uint8Array(4),
    ascii(handlerType),
    new Uint8Array(12),
    ascii(`${handlerType}\0`),
  ]);
  const hdlr = makeFullBox('hdlr', 0, 0, hdlrPayload);

  const stszEntries = concatBytes(sampleSizes.map((s) => u32(s)));
  const stsz = makeFullBox('stsz', 0, 0, concatBytes([u32(0), u32(sampleSizes.length), stszEntries]));

  const stscPayload = concatBytes([
    u32(stscEntries.length),
    ...stscEntries.map((e) => concatBytes([u32(e.firstChunk), u32(e.samplesPerChunk), u32(1)])),
  ]);
  const stsc = makeFullBox('stsc', 0, 0, stscPayload);

  const chunkBox = useCo64
    ? makeFullBox('co64', 0, 0, concatBytes([u32(chunkOffsets.length), ...chunkOffsets.map((o) => u64(o))]))
    : makeFullBox('stco', 0, 0, concatBytes([u32(chunkOffsets.length), ...chunkOffsets.map((o) => u32(o))]));

  const stbl = makeBox('stbl', concatBytes([stsz, stsc, chunkBox]));
  const minf = makeBox('minf', stbl);
  const mdia = makeBox('mdia', concatBytes([hdlr, minf]));
  return makeBox('trak', mdia);
}

function buildSyntheticMp4({ moovAtTail = false, useCo64 = false }) {
  const ftyp = makeBox('ftyp', concatBytes([ascii('isom'), u32(0x200), ascii('isommp41')]));
  const mvhd = makeFullBox('mvhd', 0, 0, concatBytes([u32(0), u32(0), u32(1000), u32(5000), new Uint8Array(80)]));

  const videoChunk0 = new Uint8Array(16).fill(0xaa);
  const audioChunk0 = Uint8Array.from([1, 2, 3, 4, 5, 6]);
  const videoChunk1 = new Uint8Array(20).fill(0xaa);
  const audioChunk1 = Uint8Array.from([11, 12, 13, 14, 15, 16, 17, 18]);
  const audioChunk2 = Uint8Array.from([21, 22, 23, 24]);

  const mdatPayload = concatBytes([videoChunk0, audioChunk0, videoChunk1, audioChunk1, audioChunk2]);
  const mdat = makeBox('mdat', mdatPayload);

  const buildMoov = (mdatDataStart) => {
    const vOffsets = [mdatDataStart, mdatDataStart + 16 + 6];
    const aOffsets = [
      mdatDataStart + 16,
      mdatDataStart + 16 + 6 + 20,
      mdatDataStart + 16 + 6 + 20 + 8,
    ];
    const videoTrak = buildTrackBox({
      handlerType: 'vide',
      sampleSizes: [16, 20],
      stscEntries: [{ firstChunk: 1, samplesPerChunk: 1 }],
      chunkOffsets: vOffsets,
      useCo64,
    });
    const audioTrak = buildTrackBox({
      handlerType: 'soun',
      sampleSizes: [2, 4, 4, 4, 4], // chunk 0: [2,4]=6; chunk 1: [4,4]=8; chunk 2: [4]=4
      stscEntries: [
        { firstChunk: 1, samplesPerChunk: 2 },
        { firstChunk: 3, samplesPerChunk: 1 },
      ],
      chunkOffsets: aOffsets,
      useCo64,
    });
    return makeBox('moov', concatBytes([mvhd, videoTrak, audioTrak]));
  };

  let mp4;
  if (moovAtTail) {
    const mdatDataStart = ftyp.length + 8;
    const moov = buildMoov(mdatDataStart);
    mp4 = concatBytes([ftyp, mdat, moov]);
  } else {
    const placeholderMoov = buildMoov(0);
    const mdatDataStart = ftyp.length + placeholderMoov.length + 8;
    const moov = buildMoov(mdatDataStart);
    mp4 = concatBytes([ftyp, moov, mdat]);
  }

  return {
    mp4,
    expectedAudio: concatBytes([audioChunk0, audioChunk1, audioChunk2]),
  };
}

test('parseMp4AudioTrackFromMoov and buildAudioOnlyM4a strip video track cleanly (stco, moov-at-head)', () => {
  const { mp4, expectedAudio } = buildSyntheticMp4({ moovAtTail: false, useCo64: false });
  const topBoxes = readTopLevelBoxes(mp4, 0);
  const moovInfo = topBoxes.find((b) => b.type === 'moov');
  assert.ok(moovInfo);

  const moovBytes = mp4.subarray(moovInfo.offset, moovInfo.offset + moovInfo.size);
  const parsed = parseMp4AudioTrackFromMoov(moovBytes);
  assert.ok(parsed);
  assert.equal(parsed.totalAudioBytes, expectedAudio.length);
  assert.equal(parsed.chunks.length, 3);
  assert.equal(Math.round(parsed.durationSec), 5);

  const extractedAudio = concatBytes(
    parsed.chunks.map((c) => mp4.subarray(c.offset, c.offset + c.size)),
  );
  assert.deepEqual(extractedAudio, expectedAudio);

  const m4a = buildAudioOnlyM4a({
    mvhdBytes: parsed.mvhdBytes,
    audioTrakBytes: parsed.audioTrakBytes,
    chunks: parsed.chunks,
    audioData: extractedAudio,
  });

  const m4aBoxes = readTopLevelBoxes(m4a, 0);
  assert.deepEqual(m4aBoxes.map((b) => b.type), ['ftyp', 'moov', 'mdat']);

  const m4aMoov = m4aBoxes[1];
  const reparsed = parseMp4AudioTrackFromMoov(m4a.subarray(m4aMoov.offset, m4aMoov.offset + m4aMoov.size));
  assert.ok(reparsed);
  assert.equal(reparsed.totalAudioBytes, expectedAudio.length);

  const reparsedAudio = concatBytes(
    reparsed.chunks.map((c) => m4a.subarray(c.offset, c.offset + c.size)),
  );
  assert.deepEqual(reparsedAudio, expectedAudio);
});

test('parseMp4AudioTrackFromMoov and buildAudioOnlyM4a handle co64 + moov-at-tail', () => {
  const { mp4, expectedAudio } = buildSyntheticMp4({ moovAtTail: true, useCo64: true });
  const topBoxes = readTopLevelBoxes(mp4, 0);
  const moovInfo = topBoxes.find((b) => b.type === 'moov');
  assert.ok(moovInfo);

  const moovBytes = mp4.subarray(moovInfo.offset, moovInfo.offset + moovInfo.size);
  const parsed = parseMp4AudioTrackFromMoov(moovBytes);
  assert.ok(parsed);
  assert.equal(parsed.totalAudioBytes, expectedAudio.length);

  const extractedAudio = concatBytes(
    parsed.chunks.map((c) => mp4.subarray(c.offset, c.offset + c.size)),
  );
  assert.deepEqual(extractedAudio, expectedAudio);

  const m4a = buildAudioOnlyM4a({
    mvhdBytes: parsed.mvhdBytes,
    audioTrakBytes: parsed.audioTrakBytes,
    chunks: parsed.chunks,
    audioData: extractedAudio,
  });
  const m4aBoxes = readTopLevelBoxes(m4a, 0);
  const reparsed = parseMp4AudioTrackFromMoov(
    m4a.subarray(m4aBoxes[1].offset, m4aBoxes[1].offset + m4aBoxes[1].size),
  );
  assert.ok(reparsed);
  const reparsedAudio = concatBytes(
    reparsed.chunks.map((c) => m4a.subarray(c.offset, c.offset + c.size)),
  );
  assert.deepEqual(reparsedAudio, expectedAudio);
});

test('StreamAudioChunkCollector discards video bytes across arbitrary chunk boundaries', () => {
  const { mp4, expectedAudio } = buildSyntheticMp4({ moovAtTail: true, useCo64: false });
  const topBoxes = readTopLevelBoxes(mp4, 0);
  const moovInfo = topBoxes.find((b) => b.type === 'moov');
  const parsed = parseMp4AudioTrackFromMoov(mp4.subarray(moovInfo.offset, moovInfo.offset + moovInfo.size));

  const collector = new StreamAudioChunkCollector(parsed.chunks, parsed.totalAudioBytes);
  // Push in awkward 7-byte slices to straddle video/audio boundaries
  for (let offset = 0; offset < mp4.length; offset += 7) {
    collector.push(mp4.subarray(offset, Math.min(mp4.length, offset + 7)), offset);
  }
  assert.deepEqual(collector.getAudioData(), expectedAudio);
});

test('extractMultipartBoundary parses quoted, unquoted, and non-multipart headers', () => {
  assert.equal(
    extractMultipartBoundary('multipart/byteranges; boundary=3d6b6a416f9b5'),
    '3d6b6a416f9b5',
  );
  assert.equal(
    extractMultipartBoundary('Multipart/ByteRanges; boundary="abc_DEF-123"'),
    'abc_DEF-123',
  );
  assert.equal(extractMultipartBoundary('video/mp4'), null);
});

test('parseMultipartByteRanges parses binary payloads containing nulls and CRLFs', () => {
  const boundary = 'BOUND123';
  const part0Bytes = Uint8Array.from([0x00, 0xff, 0x0d, 0x0a, 0x2d, 0x2d, 0x41]);
  const part1Bytes = Uint8Array.from([0x10, 0x20, 0x30, 0x00, 0xfe]);

  const body = concatBytes([
    ascii(`--${boundary}\r\nContent-Type: video/mp4\r\nContent-Range: bytes 100-106/1000\r\n\r\n`),
    part0Bytes,
    ascii(`\r\n--${boundary}\r\nContent-Range: bytes 500-504/1000\r\n\r\n`),
    part1Bytes,
    ascii(`\r\n--${boundary}--\r\n`),
  ]);

  const parsed = parseMultipartByteRanges(body, boundary);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].start, 100);
  assert.equal(parsed[0].end, 106);
  assert.deepEqual(parsed[0].bytes, part0Bytes);
  assert.equal(parsed[1].start, 500);
  assert.equal(parsed[1].end, 504);
  assert.deepEqual(parsed[1].bytes, part1Bytes);
});

test('buildMultiRangeBatches respects maxRanges and maxHeaderChars limits', () => {
  const spans = Array.from({ length: 12 }, (_, i) => ({
    start: i * 100000,
    end: i * 100000 + 5000,
    chunks: [],
  }));

  const byCount = buildMultiRangeBatches(spans, { maxRanges: 5, maxHeaderChars: 5000 });
  assert.equal(byCount.length, 3);
  assert.equal(byCount[0].spans.length, 5);
  assert.equal(byCount[1].spans.length, 5);
  assert.equal(byCount[2].spans.length, 2);

  const byHeader = buildMultiRangeBatches(spans, { maxRanges: 50, maxHeaderChars: 60 });
  assert.ok(byHeader.length > 1);
  for (const batch of byHeader) {
    assert.ok(batch.rangeHeader.startsWith('bytes='));
    assert.ok(batch.rangeHeader.length <= 60);
  }
});
