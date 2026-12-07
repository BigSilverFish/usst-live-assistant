import {
  isMasterPlaylist,
  parseMasterPlaylist,
  parseMediaPlaylist,
} from '../vendor/usst-live-core/protocol/hls-parser.js';
import { sanitizeFilename } from '../vendor/usst-live-core/protocol/live-constants.js';

async function openSaveStreamIfSupported(suggestedName, ext, mimeType) {
  if (typeof window.showSaveFilePicker !== 'function') {
    return null;
  }
  try {
    const handle = await window.showSaveFilePicker({
      suggestedName: `${suggestedName}.${ext}`,
      types: [
        {
          description: `${ext.toUpperCase()} 媒体文件`,
          accept: { [mimeType]: [`.${ext}`] },
        },
      ],
    });
    return await handle.createWritable();
  } catch (err) {
    if (err?.name === 'AbortError') {
      throw new Error('已取消保存位置选择');
    }
    return null;
  }
}

async function fallbackDownloadBlob(chunks, filename, mimeType) {
  const blob = new Blob(chunks, { type: mimeType });
  const url = URL.createObjectURL(blob);
  try {
    await chrome.runtime.sendMessage({
      type: 'OFFSCREEN_SAVE_BLOB',
      url,
      filename,
      saveAs: true,
    });
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }
}

async function fetchBufferWithRetry(url, signal, retries = 3) {
  let lastErr = null;
  for (let i = 0; i < retries; i++) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    try {
      const resp = await fetch(url, { credentials: 'include', signal });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      return await resp.arrayBuffer();
    } catch (err) {
      if (err?.name === 'AbortError') throw err;
      lastErr = err;
      await new Promise((r) => setTimeout(r, 400 * (i + 1)));
    }
  }
  throw lastErr || new Error('分片请求失败');
}

async function decryptAes128(buffer, keyUri, ivBytes, keyCache, signal) {
  let cryptoKey = keyCache.get(keyUri);
  if (!cryptoKey) {
    const rawKey = await fetchBufferWithRetry(keyUri, signal, 3);
    cryptoKey = await crypto.subtle.importKey(
      'raw',
      rawKey,
      { name: 'AES-CBC' },
      false,
      ['decrypt'],
    );
    keyCache.set(keyUri, cryptoKey);
  }
  return crypto.subtle.decrypt({ name: 'AES-CBC', iv: ivBytes }, cryptoKey, buffer);
}

export async function exportDirectMedia({ url, filenameBase, kind }) {
  const ext = kind === 'audio' ? 'm4a' : kind === 'flv' ? 'flv' : 'mp4';
  const filename = `${sanitizeFilename(filenameBase)}.${ext}`;
  const resp = await chrome.runtime.sendMessage({
    type: 'DOWNLOAD_DIRECT_URL',
    url,
    filename,
    saveAs: true,
  });
  if (resp && resp.ok === false) {
    throw new Error(resp.error || '发起浏览器下载失败');
  }
  return { filename };
}

export async function exportHlsStream({
  url,
  filenameBase,
  concurrency = 4,
  onProgress,
  signal,
}) {
  const safeName = sanitizeFilename(filenameBase);
  onProgress?.({ phase: '解析 M3U8 播放列表...', completed: 0, total: 0, bytes: 0 });

  let playlistUrl = url;
  let playlistText = new TextDecoder().decode(await fetchBufferWithRetry(playlistUrl, signal));

  if (isMasterPlaylist(playlistText)) {
    const master = parseMasterPlaylist(playlistText, playlistUrl);
    if (master.variants.length === 0) {
      throw new Error('Master M3U8 中未找到有效码率流');
    }
    playlistUrl = master.variants[0].url;
    playlistText = new TextDecoder().decode(await fetchBufferWithRetry(playlistUrl, signal));
  }

  const media = parseMediaPlaylist(playlistText, playlistUrl);
  if (media.segments.length === 0) {
    throw new Error('M3U8 中未发现可下载分片（若是直播流请使用直播录制）');
  }

  const hasInitMap = Boolean(media.initMapUrl);
  const ext = hasInitMap ? 'mp4' : 'ts';
  const mimeType = hasInitMap ? 'video/mp4' : 'video/mp2t';
  const writable = await openSaveStreamIfSupported(safeName, ext, mimeType);
  const memoryChunks = writable ? null : [];
  const keyCache = new Map();
  let bytesWritten = 0;

  try {
    if (media.initMapUrl) {
      const initBuf = await fetchBufferWithRetry(media.initMapUrl, signal);
      bytesWritten += initBuf.byteLength;
      if (writable) {
        await writable.write(new Uint8Array(initBuf));
      } else {
        memoryChunks.push(initBuf);
      }
    }

    const total = media.segments.length;
    const results = new Array(total);
    let nextReadIdx = 0;
    let nextWriteIdx = 0;
    let completed = 0;

    async function flushReadySegments() {
      while (nextWriteIdx < total && results[nextWriteIdx]) {
        const buf = results[nextWriteIdx];
        results[nextWriteIdx] = null;
        if (writable) {
          await writable.write(new Uint8Array(buf));
        } else {
          memoryChunks.push(buf);
        }
        nextWriteIdx++;
      }
    }

    async function worker() {
      while (true) {
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        const idx = nextReadIdx++;
        if (idx >= total) return;

        const seg = media.segments[idx];
        let buf = await fetchBufferWithRetry(seg.url, signal);
        if (seg.key && seg.key.method === 'AES-128' && seg.key.uri) {
          buf = await decryptAes128(buf, seg.key.uri, seg.key.iv, keyCache, signal);
        }
        results[idx] = buf;
        bytesWritten += buf.byteLength;
        completed++;
        await flushReadySegments();
        onProgress?.({
          phase: `下载分片 ${completed}/${total}`,
          completed,
          total,
          bytes: bytesWritten,
        });
      }
    }

    const workers = Array.from({ length: Math.min(concurrency, total) }, () => worker());
    await Promise.all(workers);
    await flushReadySegments();

    if (writable) {
      await writable.close();
    } else {
      await fallbackDownloadBlob(memoryChunks, `${safeName}.${ext}`, mimeType);
    }

    return { filename: `${safeName}.${ext}`, bytes: bytesWritten, total };
  } catch (err) {
    if (writable) {
      await writable.abort().catch(() => {});
    }
    throw err;
  }
}

export async function recordLiveFlvStream({
  url,
  filenameBase,
  onProgress,
  signal,
}) {
  const safeName = sanitizeFilename(filenameBase);
  const writable = await openSaveStreamIfSupported(safeName, 'flv', 'video/x-flv');
  const memoryChunks = writable ? null : [];
  let bytesWritten = 0;
  const startedAt = Date.now();

  try {
    const resp = await fetch(url, { credentials: 'include', signal });
    if (!resp.ok || !resp.body) {
      throw new Error(`FLV 拉流失败: HTTP ${resp.status}`);
    }

    const reader = resp.body.getReader();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        bytesWritten += value.byteLength;
        if (writable) {
          await writable.write(value);
        } else {
          memoryChunks.push(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
        }
        onProgress?.({
          phase: `正在录制 FLV (${Math.round((Date.now() - startedAt) / 1000)}s)`,
          completed: 0,
          total: 0,
          bytes: bytesWritten,
        });
      }
    }

    if (writable) {
      await writable.close();
    } else {
      await fallbackDownloadBlob(memoryChunks, `${safeName}.flv`, 'video/x-flv');
    }
    return { filename: `${safeName}.flv`, bytes: bytesWritten };
  } catch (err) {
    if (err?.name === 'AbortError') {
      if (writable) {
        await writable.close().catch(() => {});
      } else if (memoryChunks?.length) {
        await fallbackDownloadBlob(memoryChunks, `${safeName}.flv`, 'video/x-flv');
      }
      return { filename: `${safeName}.flv`, bytes: bytesWritten, stoppedByUser: true };
    }
    if (writable) {
      await writable.abort().catch(() => {});
    }
    throw err;
  }
}
