/**
 * 零依赖纯 JS ISO BMFF (MP4) 音轨分离器与 .m4a 重封装器
 * 支持 moov 前置 / 后置、32-bit stco / 64-bit co64，以及稀疏 Range 与流式边下边丢弃视频帧。
 */

const MAX_MOOV_BYTES = 32 * 1024 * 1024;
const PROBE_CHUNK_BYTES = 65536;

function readUint32(bytes, offset) {
  return (
    ((bytes[offset] << 24) >>> 0) +
    (bytes[offset + 1] << 16) +
    (bytes[offset + 2] << 8) +
    bytes[offset + 3]
  ) >>> 0;
}

function readUint64(bytes, offset) {
  const hi = readUint32(bytes, offset);
  const lo = readUint32(bytes, offset + 4);
  return hi * 4294967296 + lo;
}

function writeUint32(bytes, offset, value) {
  const v = value >>> 0;
  bytes[offset] = (v >>> 24) & 0xff;
  bytes[offset + 1] = (v >>> 16) & 0xff;
  bytes[offset + 2] = (v >>> 8) & 0xff;
  bytes[offset + 3] = v & 0xff;
}

function writeUint64(bytes, offset, value) {
  const hi = Math.floor(value / 4294967296) >>> 0;
  const lo = value % 4294967296 >>> 0;
  writeUint32(bytes, offset, hi);
  writeUint32(bytes, offset + 4, lo);
}

function readTag(bytes, offset) {
  return String.fromCharCode(
    bytes[offset],
    bytes[offset + 1],
    bytes[offset + 2],
    bytes[offset + 3],
  );
}

function writeTag(bytes, offset, tag) {
  bytes[offset] = tag.charCodeAt(0) & 0xff;
  bytes[offset + 1] = tag.charCodeAt(1) & 0xff;
  bytes[offset + 2] = tag.charCodeAt(2) & 0xff;
  bytes[offset + 3] = tag.charCodeAt(3) & 0xff;
}

function readBoxHeader(bytes, relOffset, absBaseOffset = 0) {
  if (relOffset + 8 > bytes.length) return null;
  const size32 = readUint32(bytes, relOffset);
  const type = readTag(bytes, relOffset + 4);
  if (size32 === 1) {
    if (relOffset + 16 > bytes.length) return null;
    const size64 = readUint64(bytes, relOffset + 8);
    if (!Number.isFinite(size64) || size64 < 16) return null;
    return {
      type,
      offset: absBaseOffset + relOffset,
      relOffset,
      size: size64,
      headerSize: 16,
    };
  }
  if (size32 === 0) {
    return {
      type,
      offset: absBaseOffset + relOffset,
      relOffset,
      size: null,
      headerSize: 8,
    };
  }
  if (size32 < 8) return null;
  return {
    type,
    offset: absBaseOffset + relOffset,
    relOffset,
    size: size32,
    headerSize: 8,
  };
}

/**
 * 扫描缓冲区内的顶层 MP4 Box 列表
 */
export function readTopLevelBoxes(bytes, baseOffset = 0) {
  const boxes = [];
  let cursor = 0;
  while (cursor + 8 <= bytes.length) {
    const hdr = readBoxHeader(bytes, cursor, baseOffset);
    if (!hdr) break;
    boxes.push(hdr);
    if (hdr.size === null || hdr.size <= 0) break;
    cursor += hdr.size;
  }
  return boxes;
}

function iterChildBoxes(bytes, start, end) {
  const children = [];
  let cursor = start;
  while (cursor + 8 <= end) {
    const hdr = readBoxHeader(bytes, cursor, 0);
    if (!hdr) break;
    const boxSize = hdr.size === null ? end - cursor : hdr.size;
    if (boxSize < hdr.headerSize || cursor + boxSize > end) break;
    children.push({
      type: hdr.type,
      start: cursor,
      end: cursor + boxSize,
      headerSize: hdr.headerSize,
      size: boxSize,
    });
    cursor += boxSize;
  }
  return children;
}

function findChildBox(bytes, start, end, targetType) {
  const children = iterChildBoxes(bytes, start, end);
  return children.find((c) => c.type === targetType) || null;
}

function parseMvhdDurationSec(moovBytes, mvhdBox) {
  const body = mvhdBox.start + mvhdBox.headerSize;
  if (body + 4 > mvhdBox.end) return null;
  const version = moovBytes[body];
  if (version === 0 && body + 20 <= mvhdBox.end) {
    const timescale = readUint32(moovBytes, body + 12);
    const duration = readUint32(moovBytes, body + 16);
    return timescale > 0 ? duration / timescale : null;
  }
  if (version === 1 && body + 32 <= mvhdBox.end) {
    const timescale = readUint32(moovBytes, body + 20);
    const duration = readUint64(moovBytes, body + 24);
    return timescale > 0 ? duration / timescale : null;
  }
  return null;
}

function parseAudioStbl(moovBytes, stblBox) {
  const children = iterChildBoxes(moovBytes, stblBox.start + stblBox.headerSize, stblBox.end);
  const stszBox = children.find((c) => c.type === 'stsz');
  const stscBox = children.find((c) => c.type === 'stsc');
  const stcoBox = children.find((c) => c.type === 'stco');
  const co64Box = children.find((c) => c.type === 'co64');
  const chunkBox = stcoBox || co64Box;
  if (!stszBox || !stscBox || !chunkBox) return null;

  const stszBody = stszBox.start + stszBox.headerSize;
  if (stszBody + 12 > stszBox.end) return null;
  const constantSampleSize = readUint32(moovBytes, stszBody + 4);
  const sampleCount = readUint32(moovBytes, stszBody + 8);
  let sampleSizes = null;
  if (constantSampleSize === 0) {
    if (stszBody + 12 + sampleCount * 4 > stszBox.end) return null;
    sampleSizes = new Uint32Array(sampleCount);
    for (let i = 0; i < sampleCount; i++) {
      sampleSizes[i] = readUint32(moovBytes, stszBody + 12 + i * 4);
    }
  }

  const stscBody = stscBox.start + stscBox.headerSize;
  if (stscBody + 8 > stscBox.end) return null;
  const stscCount = readUint32(moovBytes, stscBody + 4);
  if (stscCount === 0 || stscBody + 8 + stscCount * 12 > stscBox.end) return null;
  const stscEntries = [];
  for (let i = 0; i < stscCount; i++) {
    stscEntries.push({
      firstChunk: readUint32(moovBytes, stscBody + 8 + i * 12),
      samplesPerChunk: readUint32(moovBytes, stscBody + 12 + i * 12),
    });
  }

  const chunkBody = chunkBox.start + chunkBox.headerSize;
  if (chunkBody + 8 > chunkBox.end) return null;
  const chunkCount = readUint32(moovBytes, chunkBody + 4);
  if (chunkCount === 0) return null;

  const is64 = chunkBox.type === 'co64';
  const entryStride = is64 ? 8 : 4;
  if (chunkBody + 8 + chunkCount * entryStride > chunkBox.end) return null;

  const rawOffsets = new Array(chunkCount);
  for (let i = 0; i < chunkCount; i++) {
    rawOffsets[i] = is64
      ? readUint64(moovBytes, chunkBody + 8 + i * 8)
      : readUint32(moovBytes, chunkBody + 8 + i * 4);
  }

  const chunks = [];
  let sampleCursor = 0;
  let stscIdx = 0;

  for (let c = 1; c <= chunkCount; c++) {
    while (stscIdx + 1 < stscEntries.length && stscEntries[stscIdx + 1].firstChunk <= c) {
      stscIdx++;
    }
    const samplesInChunk = stscEntries[stscIdx].samplesPerChunk;
    let chunkSize = 0;
    if (constantSampleSize > 0) {
      const remaining = Math.max(0, sampleCount - sampleCursor);
      const count = Math.min(samplesInChunk, remaining);
      chunkSize = count * constantSampleSize;
      sampleCursor += count;
    } else {
      for (let s = 0; s < samplesInChunk && sampleCursor < sampleCount; s++) {
        chunkSize += sampleSizes[sampleCursor++];
      }
    }
    chunks.push({
      chunkIndex: c - 1,
      offset: rawOffsets[c - 1],
      size: chunkSize,
    });
  }

  chunks.sort((a, b) => a.offset - b.offset);
  let packedOffset = 0;
  for (const ch of chunks) {
    ch.packedOffset = packedOffset;
    packedOffset += ch.size;
  }

  if (packedOffset <= 0) return null;
  return {
    chunks,
    totalAudioBytes: packedOffset,
  };
}

/**
 * 从 moov Box 字节提取音频轨道 (`soun`) 元数据与精确块偏移表
 */
export function parseMp4AudioTrackFromMoov(moovBytes) {
  if (!moovBytes || moovBytes.length < 16) return null;
  const hdr = readBoxHeader(moovBytes, 0);
  if (!hdr || hdr.type !== 'moov') return null;

  const moovEnd = Math.min(moovBytes.length, hdr.size ?? moovBytes.length);
  const children = iterChildBoxes(moovBytes, hdr.headerSize, moovEnd);

  if (children.some((c) => c.type === 'mvex')) {
    return null; // Fragmented MP4 unsupported for static table extraction
  }

  const mvhdBox = children.find((c) => c.type === 'mvhd');
  if (!mvhdBox) return null;
  const mvhdBytes = moovBytes.slice(mvhdBox.start, mvhdBox.end);
  const durationSec = parseMvhdDurationSec(moovBytes, mvhdBox);

  for (const box of children) {
    if (box.type !== 'trak') continue;
    const mdia = findChildBox(moovBytes, box.start + box.headerSize, box.end, 'mdia');
    if (!mdia) continue;
    const hdlr = findChildBox(moovBytes, mdia.start + mdia.headerSize, mdia.end, 'hdlr');
    if (!hdlr) continue;
    const hdlrBody = hdlr.start + hdlr.headerSize;
    if (hdlrBody + 12 > hdlr.end) continue;
    const handlerType = readTag(moovBytes, hdlrBody + 8);
    if (handlerType !== 'soun') continue;

    const minf = findChildBox(moovBytes, mdia.start + mdia.headerSize, mdia.end, 'minf');
    if (!minf) continue;
    const stbl = findChildBox(moovBytes, minf.start + minf.headerSize, minf.end, 'stbl');
    if (!stbl) continue;

    const parsedStbl = parseAudioStbl(moovBytes, stbl);
    if (!parsedStbl) continue;

    return {
      mvhdBytes,
      audioTrakBytes: moovBytes.slice(box.start, box.end),
      chunks: parsedStbl.chunks,
      totalAudioBytes: parsedStbl.totalAudioBytes,
      durationSec,
    };
  }

  return null;
}

function createFtypM4aBytes() {
  const bytes = new Uint8Array(24);
  writeUint32(bytes, 0, 24);
  writeTag(bytes, 4, 'ftyp');
  writeTag(bytes, 8, 'M4A ');
  writeUint32(bytes, 12, 0);
  writeTag(bytes, 16, 'M4A ');
  writeTag(bytes, 20, 'isom');
  return bytes;
}

function locateTrakChunkTableChain(trakBytes) {
  const trakHdr = readBoxHeader(trakBytes, 0);
  if (!trakHdr || trakHdr.type !== 'trak') return null;
  const trakEnd = Math.min(trakBytes.length, trakHdr.size ?? trakBytes.length);
  const mdia = findChildBox(trakBytes, trakHdr.headerSize, trakEnd, 'mdia');
  if (!mdia) return null;
  const minf = findChildBox(trakBytes, mdia.start + mdia.headerSize, mdia.end, 'minf');
  if (!minf) return null;
  const stbl = findChildBox(trakBytes, minf.start + minf.headerSize, minf.end, 'stbl');
  if (!stbl) return null;
  const stblChildren = iterChildBoxes(trakBytes, stbl.start + stbl.headerSize, stbl.end);
  const chunkBox = stblChildren.find((c) => c.type === 'stco' || c.type === 'co64');
  if (!chunkBox) return null;
  return { mdia, minf, stbl, chunkBox };
}

function updateBoxSizeAt(bytes, boxStart, headerSize, newSize) {
  if (headerSize === 16) {
    writeUint32(bytes, boxStart, 1);
    writeUint64(bytes, boxStart + 8, newSize);
  } else {
    writeUint32(bytes, boxStart, newSize);
  }
}

/**
 * 将提取出的音频轨道与纯音频载荷封装为可独立解码播放的 .m4a 字节流
 */
export function buildAudioOnlyM4a({ mvhdBytes, audioTrakBytes, chunks, audioData }) {
  const payload = audioData instanceof Uint8Array ? audioData : new Uint8Array(audioData);
  const ftypBytes = createFtypM4aBytes();
  const chain = locateTrakChunkTableChain(audioTrakBytes);
  if (!chain) {
    throw new Error('音频 trak 缺少 stco/co64 偏移表');
  }

  const chunkCount = chunks.length;
  const mdatPayloadSize = payload.byteLength;
  const mdatHeaderSize = mdatPayloadSize + 8 > 0xffffffff ? 16 : 8;

  const oldChunkBox = chain.chunkBox;
  const oldSize = oldChunkBox.end - oldChunkBox.start;

  // Try 32-bit stco first; upgrade to co64 if any resulting chunk offset exceeds 4GB
  const sizeStco32 = 16 + chunkCount * 4;
  const sizeCo64 = 16 + chunkCount * 8;
  const estTrak32 = audioTrakBytes.length + (sizeStco32 - oldSize);
  const estMoov32 = 8 + mvhdBytes.length + estTrak32;
  const estMdatDataStart32 = ftypBytes.length + estMoov32 + mdatHeaderSize;
  const useCo64 = estMdatDataStart32 + mdatPayloadSize > 0xffffffff;

  const newChunkBoxSize = useCo64 ? sizeCo64 : sizeStco32;
  const delta = newChunkBoxSize - oldSize;
  const newTrakSize = audioTrakBytes.length + delta;
  const newMoovSize = 8 + mvhdBytes.length + newTrakSize;
  const mdatDataStart = ftypBytes.length + newMoovSize + mdatHeaderSize;

  const newChunkBox = new Uint8Array(newChunkBoxSize);
  writeUint32(newChunkBox, 0, newChunkBoxSize);
  writeTag(newChunkBox, 4, useCo64 ? 'co64' : 'stco');
  writeUint32(newChunkBox, 8, 0); // FullBox version=0, flags=0
  writeUint32(newChunkBox, 12, chunkCount);

  let fallbackPacked = 0;
  for (const ch of chunks) {
    const relOffset = Number.isFinite(ch.packedOffset) ? ch.packedOffset : fallbackPacked;
    if (!Number.isFinite(ch.packedOffset)) {
      fallbackPacked += ch.size;
    }
    const targetOffset = mdatDataStart + relOffset;
    const slot = ch.chunkIndex;
    if (useCo64) {
      writeUint64(newChunkBox, 16 + slot * 8, targetOffset);
    } else {
      writeUint32(newChunkBox, 16 + slot * 4, targetOffset);
    }
  }

  const newTrakBytes = new Uint8Array(newTrakSize);
  newTrakBytes.set(audioTrakBytes.subarray(0, oldChunkBox.start), 0);
  newTrakBytes.set(newChunkBox, oldChunkBox.start);
  newTrakBytes.set(audioTrakBytes.subarray(oldChunkBox.end), oldChunkBox.start + newChunkBoxSize);

  const trakHdr = readBoxHeader(audioTrakBytes, 0);
  updateBoxSizeAt(newTrakBytes, 0, trakHdr.headerSize, newTrakSize);
  updateBoxSizeAt(newTrakBytes, chain.mdia.start, chain.mdia.headerSize, chain.mdia.size + delta);
  updateBoxSizeAt(newTrakBytes, chain.minf.start, chain.minf.headerSize, chain.minf.size + delta);
  updateBoxSizeAt(newTrakBytes, chain.stbl.start, chain.stbl.headerSize, chain.stbl.size + delta);

  const totalOutSize = mdatDataStart + mdatPayloadSize;
  const out = new Uint8Array(totalOutSize);
  let pos = 0;

  out.set(ftypBytes, pos);
  pos += ftypBytes.length;

  writeUint32(out, pos, newMoovSize);
  writeTag(out, pos + 4, 'moov');
  pos += 8;

  out.set(mvhdBytes, pos);
  pos += mvhdBytes.length;

  out.set(newTrakBytes, pos);
  pos += newTrakBytes.length;

  if (mdatHeaderSize === 16) {
    writeUint32(out, pos, 1);
    writeTag(out, pos + 4, 'mdat');
    writeUint64(out, pos + 8, mdatPayloadSize + 16);
  } else {
    writeUint32(out, pos, mdatPayloadSize + 8);
    writeTag(out, pos + 4, 'mdat');
  }
  pos += mdatHeaderSize;

  out.set(payload, pos);
  return out;
}

/**
 * 流式音轨收集器：在网络分片到达时仅拷贝与音频块重叠的字节，当场丢弃视频帧字节
 */
export class StreamAudioChunkCollector {
  constructor(chunks, totalAudioBytes) {
    this.chunks = chunks.slice().sort((a, b) => a.offset - b.offset);
    this.audioData = new Uint8Array(totalAudioBytes);
    this.chunkIdx = 0;
    let running = 0;
    this.packedOffsets = this.chunks.map((c) => {
      const off = Number.isFinite(c.packedOffset) ? c.packedOffset : running;
      running = Math.max(running + c.size, off + c.size);
      return off;
    });
  }

  push(netChunkBytes, streamOffset) {
    const netLen = netChunkBytes.byteLength;
    if (netLen === 0 || this.chunkIdx >= this.chunks.length) return;
    const netEnd = streamOffset + netLen;

    while (this.chunkIdx < this.chunks.length) {
      const ch = this.chunks[this.chunkIdx];
      const chEnd = ch.offset + ch.size;
      if (chEnd <= streamOffset) {
        this.chunkIdx++;
        continue;
      }
      if (ch.offset >= netEnd) {
        break;
      }

      const overlapStart = Math.max(streamOffset, ch.offset);
      const overlapEnd = Math.min(netEnd, chEnd);
      if (overlapEnd > overlapStart) {
        const srcStart = overlapStart - streamOffset;
        const srcEnd = overlapEnd - streamOffset;
        const dstStart = this.packedOffsets[this.chunkIdx] + (overlapStart - ch.offset);
        this.audioData.set(netChunkBytes.subarray(srcStart, srcEnd), dstStart);
      }

      if (overlapEnd >= chEnd) {
        this.chunkIdx++;
      } else {
        break;
      }
    }
  }

  isDone() {
    return this.chunkIdx >= this.chunks.length;
  }

  getAudioData() {
    return this.audioData;
  }
}

function coalesceChunkSpans(sortedChunks, maxGapBytes) {
  if (sortedChunks.length === 0) return { spans: [], totalSpanBytes: 0 };
  const spans = [];
  let curSpan = {
    start: sortedChunks[0].offset,
    end: sortedChunks[0].offset + sortedChunks[0].size,
    chunks: [sortedChunks[0]],
  };

  for (let i = 1; i < sortedChunks.length; i++) {
    const ch = sortedChunks[i];
    if (ch.size <= 0) continue;
    const chEnd = ch.offset + ch.size;
    if (ch.offset - curSpan.end <= maxGapBytes) {
      curSpan.end = Math.max(curSpan.end, chEnd);
      curSpan.chunks.push(ch);
    } else {
      spans.push(curSpan);
      curSpan = { start: ch.offset, end: chEnd, chunks: [ch] };
    }
  }
  spans.push(curSpan);

  const totalSpanBytes = spans.reduce((sum, s) => sum + (s.end - s.start), 0);
  return { spans, totalSpanBytes };
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw new DOMException('已取消音轨提取', 'AbortError');
  }
}

/**
 * 从本地 File/Blob 仅按需读取 moov 与音轨分片并重封装为 .m4a
 */
export async function extractAudioM4aFromFile(file, { signal, onProgress } = {}) {
  if (!file || typeof file.slice !== 'function' || file.size < 32) return null;
  throwIfAborted(signal);

  let offset = 0;
  let moovBytes = null;
  let headTypeValid = false;

  while (offset + 8 <= file.size) {
    throwIfAborted(signal);
    const sliceEnd = Math.min(file.size, offset + PROBE_CHUNK_BYTES);
    const buf = new Uint8Array(await file.slice(offset, sliceEnd).arrayBuffer());
    const hdr = readBoxHeader(buf, 0, offset);
    if (!hdr) break;

    if (offset === 0) {
      if (hdr.type !== 'ftyp') return null;
      headTypeValid = true;
    }

    const boxSize = hdr.size === null ? file.size - offset : hdr.size;
    if (boxSize < hdr.headerSize) break;

    if (hdr.type === 'moov') {
      if (boxSize > MAX_MOOV_BYTES) return null;
      if (offset + boxSize <= sliceEnd) {
        moovBytes = buf.subarray(0, boxSize);
      } else {
        moovBytes = new Uint8Array(await file.slice(offset, offset + boxSize).arrayBuffer());
      }
      break;
    }

    offset += boxSize;
  }

  if (!headTypeValid || !moovBytes) return null;
  const parsed = parseMp4AudioTrackFromMoov(moovBytes);
  moovBytes = null;
  if (!parsed) return null;

  const { spans } = coalesceChunkSpans(parsed.chunks, 64 * 1024);
  const audioData = new Uint8Array(parsed.totalAudioBytes);
  let packedPos = 0;
  let readBytes = 0;
  const totalSpanBytes = spans.reduce((s, sp) => s + (sp.end - sp.start), 0);

  for (const span of spans) {
    throwIfAborted(signal);
    const spanBuf = new Uint8Array(await file.slice(span.start, span.end).arrayBuffer());
    for (const ch of span.chunks) {
      const localStart = ch.offset - span.start;
      const dst = Number.isFinite(ch.packedOffset) ? ch.packedOffset : packedPos;
      audioData.set(spanBuf.subarray(localStart, localStart + ch.size), dst);
      if (!Number.isFinite(ch.packedOffset)) packedPos += ch.size;
    }
    readBytes += span.end - span.start;
    const pct = totalSpanBytes > 0 ? Math.min(99, Math.round((readBytes / totalSpanBytes) * 100)) : 100;
    onProgress?.({
      stage: 'demux',
      loaded: readBytes,
      total: totalSpanBytes,
      percent: pct,
      message: `正在从本地 MP4 分离纯音轨 (${pct}%)...`,
    });
  }

  const m4aBytes = buildAudioOnlyM4a({
    mvhdBytes: parsed.mvhdBytes,
    audioTrakBytes: parsed.audioTrakBytes,
    chunks: parsed.chunks,
    audioData,
  });

  return {
    m4aBytes,
    audioBytes: parsed.totalAudioBytes,
    sourceBytes: file.size,
    downloadedBytes: readBytes,
    strategy: 'file-slice',
    durationSec: parsed.durationSec,
  };
}

function parseContentRangeHeader(contentRangeHeader) {
  const m = String(contentRangeHeader || '').match(/bytes\s+(\d+)-(\d+)\/(\d+|\*)/i);
  if (!m) return null;
  return {
    start: Number(m[1]),
    end: Number(m[2]),
    total: m[3] === '*' ? 0 : Number(m[3]),
  };
}

function parseContentRangeTotal(contentRangeHeader) {
  const parsed = parseContentRangeHeader(contentRangeHeader);
  return parsed ? parsed.total : 0;
}

/**
 * 解析 HTTP Content-Type 中的 multipart/byteranges boundary
 */
export function extractMultipartBoundary(contentType) {
  const ct = String(contentType || '');
  if (!/multipart\/byteranges/i.test(ct)) return null;
  const m = ct.match(/;\s*boundary=(?:"([^"]+)"|([^;\s]+))/i);
  return m ? (m[1] || m[2] || '').trim() || null : null;
}

function indexOfBytes(haystack, needle, startOffset = 0) {
  const nLen = needle.length;
  const limit = haystack.length - nLen;
  if (nLen === 0 || startOffset < 0 || startOffset > limit) return -1;
  const first = needle[0];
  for (let i = startOffset; i <= limit; i++) {
    if (haystack[i] !== first) continue;
    let matched = true;
    for (let j = 1; j < nLen; j++) {
      if (haystack[i + j] !== needle[j]) {
        matched = false;
        break;
      }
    }
    if (matched) return i;
  }
  return -1;
}

function asciiFromBytes(bytes, start, end) {
  let out = '';
  for (let i = start; i < end; i++) {
    out += String.fromCharCode(bytes[i]);
  }
  return out;
}

/**
 * 纯二进制扫描解析 HTTP 206 multipart/byteranges 响应体（不解码音频二进制载荷）
 */
export function parseMultipartByteRanges(bodyBytes, boundary) {
  if (!bodyBytes || bodyBytes.length === 0 || !boundary) return [];
  const delim = Uint8Array.from(`--${boundary}`, (c) => c.charCodeAt(0));
  const crlf2 = Uint8Array.from([13, 10, 13, 10]);
  const lf2 = Uint8Array.from([10, 10]);
  const parts = [];

  let cursor = indexOfBytes(bodyBytes, delim, 0);
  while (cursor !== -1) {
    let pos = cursor + delim.length;
    if (pos + 1 < bodyBytes.length && bodyBytes[pos] === 45 && bodyBytes[pos + 1] === 45) {
      break; // closing `--<boundary>--`
    }
    if (bodyBytes[pos] === 13 && bodyBytes[pos + 1] === 10) pos += 2;
    else if (bodyBytes[pos] === 10) pos += 1;

    let hdrDelimLen = 4;
    let hdrEnd = indexOfBytes(bodyBytes, crlf2, pos);
    const lfHdrEnd = indexOfBytes(bodyBytes, lf2, pos);
    if (hdrEnd === -1 || (lfHdrEnd !== -1 && lfHdrEnd < hdrEnd)) {
      hdrEnd = lfHdrEnd;
      hdrDelimLen = 2;
    }
    if (hdrEnd === -1) break;

    const headerText = asciiFromBytes(bodyBytes, pos, hdrEnd);
    const crMatch = headerText.match(/content-range:\s*([^\r\n]+)/i);
    const rangeInfo = crMatch ? parseContentRangeHeader(crMatch[1]) : null;
    if (!rangeInfo) break;

    const dataStart = hdrEnd + hdrDelimLen;
    const expectedLen = rangeInfo.end - rangeInfo.start + 1;
    const dataEnd = dataStart + expectedLen;
    if (expectedLen < 0 || dataEnd > bodyBytes.length) break;

    parts.push({
      start: rangeInfo.start,
      end: rangeInfo.end,
      total: rangeInfo.total,
      bytes: bodyBytes.subarray(dataStart, dataEnd),
    });

    cursor = indexOfBytes(bodyBytes, delim, dataEnd);
  }

  return parts;
}

/**
 * 将 Span 列表打包为满足个数与 Range 请求头长度上限的批次
 */
export function buildMultiRangeBatches(spans, { maxRanges = 50, maxHeaderChars = 1600 } = {}) {
  if (!Array.isArray(spans) || spans.length === 0) return [];
  const batches = [];
  let curSpans = [];
  let curParts = [];
  let curLen = 6; // "bytes="

  for (const span of spans) {
    const partStr = `${span.start}-${span.end - 1}`;
    const addLen = (curParts.length > 0 ? 1 : 0) + partStr.length;
    if (
      curSpans.length > 0 &&
      (curSpans.length >= maxRanges || curLen + addLen > maxHeaderChars)
    ) {
      batches.push({
        spans: curSpans,
        rangeHeader: `bytes=${curParts.join(',')}`,
      });
      curSpans = [];
      curParts = [];
      curLen = 6;
    }
    curSpans.push(span);
    curParts.push(partStr);
    curLen += (curParts.length > 1 ? 1 : 0) + partStr.length;
  }

  if (curSpans.length > 0) {
    batches.push({
      spans: curSpans,
      rangeHeader: `bytes=${curParts.join(',')}`,
    });
  }
  return batches;
}

async function probeMultiRangeSupport(url, totalSize, signal) {
  if (totalSize < 32) return false;
  try {
    const resp = await fetch(url, {
      headers: { Range: 'bytes=0-3, 8-11' },
      credentials: 'include',
      signal,
    });
    if (resp.status !== 206) {
      try { await resp.body?.cancel(); } catch {}
      return false;
    }
    const boundary = extractMultipartBoundary(resp.headers.get('content-type') || '');
    if (!boundary) {
      try { await resp.body?.cancel(); } catch {}
      return false;
    }
    const body = new Uint8Array(await resp.arrayBuffer());
    const parts = parseMultipartByteRanges(body, boundary);
    return (
      parts.length === 2 &&
      parts[0].start === 0 &&
      parts[0].end === 3 &&
      parts[1].start === 8 &&
      parts[1].end === 11
    );
  } catch (err) {
    if (err?.name === 'AbortError' || signal?.aborted) {
      throw err;
    }
    return false;
  }
}

async function fetchHttpRange(url, start, endInclusive, signal) {
  const resp = await fetch(url, {
    headers: { Range: `bytes=${start}-${endInclusive}` },
    credentials: 'include',
    signal,
  });
  if (resp.status !== 206) {
    return null;
  }
  const totalSize = parseContentRangeTotal(resp.headers.get('content-range'));
  const bytes = new Uint8Array(await resp.arrayBuffer());
  return { bytes, totalSize };
}

/**
 * 从 MP4 URL 仅抽取纯音轨（自动按交错粒度选择稀疏 Range 仅拉音轨，或流式丢弃视频帧）
 */
export async function extractAudioM4aFromUrl(url, { signal, onProgress } = {}) {
  throwIfAborted(signal);
  onProgress?.({ stage: 'demux', percent: null, message: '正在探测 MP4 音轨索引 (moov)...' });

  const initialEnd = PROBE_CHUNK_BYTES - 1;
  const probe = await fetchHttpRange(url, 0, initialEnd, signal);
  if (!probe || probe.bytes.length < 16 || !probe.totalSize) {
    return null;
  }

  const totalSize = probe.totalSize;
  const topBoxes = readTopLevelBoxes(probe.bytes, 0);
  if (topBoxes.length === 0 || topBoxes[0].type !== 'ftyp') {
    return null;
  }

  let moovBox = topBoxes.find((b) => b.type === 'moov') || null;
  let moovBytes = null;

  if (moovBox) {
    if (moovBox.size > MAX_MOOV_BYTES) return null;
    if (moovBox.offset + moovBox.size <= probe.bytes.length) {
      moovBytes = probe.bytes.subarray(moovBox.offset, moovBox.offset + moovBox.size);
    } else {
      const fetchedMoov = await fetchHttpRange(
        url,
        moovBox.offset,
        moovBox.offset + moovBox.size - 1,
        signal,
      );
      if (!fetchedMoov) return null;
      moovBytes = fetchedMoov.bytes;
    }
  } else {
    const lastKnown = topBoxes[topBoxes.length - 1];
    if (lastKnown.size === null || lastKnown.size <= 0) return null;
    let cursor = lastKnown.offset + lastKnown.size;
    let hops = 0;

    while (cursor + 8 <= totalSize && hops < 16) {
      throwIfAborted(signal);
      hops++;
      const stepProbe = await fetchHttpRange(
        url,
        cursor,
        Math.min(totalSize - 1, cursor + PROBE_CHUNK_BYTES - 1),
        signal,
      );
      if (!stepProbe || stepProbe.bytes.length < 8) break;
      const hdr = readBoxHeader(stepProbe.bytes, 0, cursor);
      if (!hdr) break;
      const boxSize = hdr.size === null ? totalSize - cursor : hdr.size;
      if (boxSize < hdr.headerSize) break;

      if (hdr.type === 'moov') {
        if (boxSize > MAX_MOOV_BYTES) return null;
        if (boxSize <= stepProbe.bytes.length) {
          moovBytes = stepProbe.bytes.subarray(0, boxSize);
        } else {
          const fetchedMoov = await fetchHttpRange(url, cursor, cursor + boxSize - 1, signal);
          if (!fetchedMoov) return null;
          moovBytes = fetchedMoov.bytes;
        }
        break;
      }
      cursor += boxSize;
    }
  }

  if (!moovBytes) return null;
  const parsed = parseMp4AudioTrackFromMoov(moovBytes);
  moovBytes = null;
  if (!parsed) return null;

  const { spans, totalSpanBytes } = coalesceChunkSpans(parsed.chunks, 256 * 1024);

  let audioData;
  let downloadedBytes = 0;
  let strategy;

  if (spans.length <= 120 && totalSpanBytes <= totalSize * 0.65) {
    strategy = 'range-sparse';
    audioData = new Uint8Array(parsed.totalAudioBytes);
    let nextSpan = 0;
    const workers = Math.min(4, spans.length);

    async function rangeWorker() {
      while (true) {
        throwIfAborted(signal);
        const idx = nextSpan++;
        if (idx >= spans.length) return;
        const span = spans[idx];
        const res = await fetchHttpRange(url, span.start, span.end - 1, signal);
        if (!res) {
          throw new Error('服务器未返回预期的 Range 分片');
        }
        for (const ch of span.chunks) {
          const localStart = ch.offset - span.start;
          audioData.set(res.bytes.subarray(localStart, localStart + ch.size), ch.packedOffset);
        }
        downloadedBytes += span.end - span.start;
        const pct = Math.min(99, Math.round((downloadedBytes / totalSpanBytes) * 100));
        onProgress?.({
          stage: 'demux',
          loaded: downloadedBytes,
          total: totalSpanBytes,
          percent: pct,
          message: `正在按需拉取纯音轨 (${pct}% · 跳过视频画面)...`,
        });
      }
    }

    await Promise.all(Array.from({ length: workers }, () => rangeWorker()));
  } else {
    let multiSucceeded = false;
    onProgress?.({
      stage: 'demux',
      percent: null,
      message: '正在探测服务器 Multi-Range 支持（尝试仅拉取纯音轨）...',
    });

    const multiSupported = await probeMultiRangeSupport(url, totalSize, signal);
    if (multiSupported) {
      const tight = coalesceChunkSpans(parsed.chunks, 2048);
      if (tight.totalSpanBytes <= totalSize * 0.85) {
        const batches = buildMultiRangeBatches(tight.spans, {
          maxRanges: 50,
          maxHeaderChars: 1600,
        });
        const tempAudioData = new Uint8Array(parsed.totalAudioBytes);
        const targetBytes = Math.max(1, tight.totalSpanBytes);
        const targetMb = (targetBytes / (1024 * 1024)).toFixed(1);
        const multiAbort = new AbortController();
        const onCallerAbort = () => multiAbort.abort();
        signal?.addEventListener('abort', onCallerAbort, { once: true });

        let multiBytesDone = 0;
        let nextBatchIdx = 0;
        let fallbackTriggered = false;
        const workerCount = Math.min(4, batches.length);

        async function multiRangeWorker() {
          while (true) {
            if (fallbackTriggered || signal?.aborted || multiAbort.signal.aborted) return;
            const bIdx = nextBatchIdx++;
            if (bIdx >= batches.length) return;
            const batch = batches[bIdx];

            let resp;
            try {
              resp = await fetch(url, {
                headers: { Range: batch.rangeHeader },
                credentials: 'include',
                signal: multiAbort.signal,
              });
            } catch (err) {
              if (signal?.aborted) throw err;
              if (err?.name === 'AbortError' && fallbackTriggered) return;
              throw err;
            }

            if (resp.status !== 206) {
              try { await resp.body?.cancel(); } catch {}
              fallbackTriggered = true;
              multiAbort.abort();
              return;
            }

            const ct = resp.headers.get('content-type') || '';
            const boundary = extractMultipartBoundary(ct);
            const bodyBytes = new Uint8Array(await resp.arrayBuffer());

            if (boundary) {
              const parts = parseMultipartByteRanges(bodyBytes, boundary);
              if (parts.length !== batch.spans.length) {
                fallbackTriggered = true;
                multiAbort.abort();
                return;
              }
              const partByStart = new Map(parts.map((p) => [p.start, p]));
              for (const span of batch.spans) {
                const part = partByStart.get(span.start);
                if (!part || part.end !== span.end - 1) {
                  fallbackTriggered = true;
                  multiAbort.abort();
                  return;
                }
                for (const ch of span.chunks) {
                  const localStart = ch.offset - span.start;
                  tempAudioData.set(part.bytes.subarray(localStart, localStart + ch.size), ch.packedOffset);
                }
              }
              multiBytesDone += bodyBytes.byteLength;
            } else if (batch.spans.length === 1) {
              const span = batch.spans[0];
              if (bodyBytes.byteLength < span.end - span.start) {
                fallbackTriggered = true;
                multiAbort.abort();
                return;
              }
              for (const ch of span.chunks) {
                const localStart = ch.offset - span.start;
                tempAudioData.set(bodyBytes.subarray(localStart, localStart + ch.size), ch.packedOffset);
              }
              multiBytesDone += bodyBytes.byteLength;
            } else {
              fallbackTriggered = true;
              multiAbort.abort();
              return;
            }

            const dlMb = (multiBytesDone / (1024 * 1024)).toFixed(1);
            const pct = Math.min(99, Math.round((multiBytesDone / targetBytes) * 100));
            onProgress?.({
              stage: 'demux',
              loaded: multiBytesDone,
              total: targetBytes,
              percent: pct,
              message: `Multi-Range 仅拉取纯音轨 (${pct}% · 已下 ${dlMb}/${targetMb} MB，已跳过视频)...`,
            });
          }
        }

        try {
          await Promise.all(Array.from({ length: workerCount }, () => multiRangeWorker()));
        } finally {
          signal?.removeEventListener('abort', onCallerAbort);
        }

        throwIfAborted(signal);
        if (!fallbackTriggered) {
          audioData = tempAudioData;
          downloadedBytes = multiBytesDone;
          strategy = 'range-multi';
          multiSucceeded = true;
        }
      }
    }

    if (!multiSucceeded) {
      onProgress?.({
        stage: 'demux',
        percent: null,
        message: '服务器不支持 Multi-Range，已自动切换流式剥离视频帧（仅内存保留纯音轨）...',
      });
      strategy = 'streaming-strip';
      const collector = new StreamAudioChunkCollector(parsed.chunks, parsed.totalAudioBytes);
      const resp = await fetch(url, { credentials: 'include', signal });
      if (!resp.ok || !resp.body || typeof resp.body.getReader !== 'function') {
        throw new Error(`流式分离失败 (HTTP ${resp.status})`);
      }
      const reader = resp.body.getReader();
      let streamOffset = 0;
      while (true) {
        throwIfAborted(signal);
        const { value, done } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          collector.push(value, streamOffset);
          streamOffset += value.byteLength;
          downloadedBytes = streamOffset;
          const pct = totalSize > 0 ? Math.min(99, Math.round((streamOffset / totalSize) * 100)) : null;
          onProgress?.({
            stage: 'demux',
            loaded: streamOffset,
            total: totalSize,
            percent: pct,
            message:
              pct !== null
                ? `正在流式剥离视频帧 (${pct}% · 仅保留 ${(parsed.totalAudioBytes / (1024 * 1024)).toFixed(1)} MB 音轨)...`
                : `正在流式剥离视频帧 (${(streamOffset / (1024 * 1024)).toFixed(1)} MB)...`,
          });
          if (collector.isDone()) {
            try { await reader.cancel(); } catch {}
            break;
          }
        }
      }
      audioData = collector.getAudioData();
    }
  }

  const m4aBytes = buildAudioOnlyM4a({
    mvhdBytes: parsed.mvhdBytes,
    audioTrakBytes: parsed.audioTrakBytes,
    chunks: parsed.chunks,
    audioData,
  });

  return {
    m4aBytes,
    audioBytes: parsed.totalAudioBytes,
    sourceBytes: totalSize,
    downloadedBytes,
    strategy,
    durationSec: parsed.durationSec,
  };
}
