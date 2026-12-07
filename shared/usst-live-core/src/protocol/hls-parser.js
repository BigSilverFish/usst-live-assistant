/**
 * HLS (.m3u8) Master / Media Playlist 解析器 (RFC 8216 子集)
 * 零外部依赖，可运行于 Node、Chrome 扩展、WebView
 */

export function isMasterPlaylist(text) {
  return String(text || '').includes('#EXT-X-STREAM-INF');
}

function parseAttributes(attrString) {
  const attrs = {};
  const regex = /([A-Z0-9-]+)=("([^"]*)"|[^,]*)/g;
  let match;
  while ((match = regex.exec(attrString)) !== null) {
    const key = match[1];
    const val = match[3] !== undefined ? match[3] : match[2];
    attrs[key] = val;
  }
  return attrs;
}

function resolveUrl(relativeOrAbsolute, baseUrl) {
  try {
    return new URL(relativeOrAbsolute, baseUrl).href;
  } catch {
    return relativeOrAbsolute;
  }
}

export function sequenceToIvBytes(mediaSequence) {
  const bytes = new Uint8Array(16);
  let seq = BigInt(Math.max(0, Math.trunc(Number(mediaSequence) || 0)));
  for (let i = 15; i >= 8; i--) {
    bytes[i] = Number(seq & 0xffn);
    seq >>= 8n;
  }
  return bytes;
}

export function parseHexIv(ivStr) {
  const clean = String(ivStr || '').trim().replace(/^0x/i, '').padStart(32, '0');
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    bytes[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16) || 0;
  }
  return bytes;
}

export function parseMasterPlaylist(text, baseUrl) {
  const lines = String(text || '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  const variants = [];
  const audioRenditions = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('#EXT-X-MEDIA:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-MEDIA:'.length));
      if ((attrs.TYPE || '').toUpperCase() === 'AUDIO' && attrs.URI) {
        audioRenditions.push({
          groupId: attrs['GROUP-ID'] || '',
          name: attrs.NAME || 'audio',
          language: attrs.LANGUAGE || '',
          url: resolveUrl(attrs.URI, baseUrl),
        });
      }
    } else if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-STREAM-INF:'.length));
      const nextLine = lines[i + 1];
      if (nextLine && !nextLine.startsWith('#')) {
        variants.push({
          bandwidth: Number(attrs.BANDWIDTH || attrs['AVERAGE-BANDWIDTH'] || 0) || 0,
          resolution: attrs.RESOLUTION || '',
          codecs: attrs.CODECS || '',
          audioGroup: attrs.AUDIO || '',
          url: resolveUrl(nextLine, baseUrl),
        });
        i++;
      }
    }
  }

  variants.sort((a, b) => b.bandwidth - a.bandwidth);
  return { variants, audioRenditions };
}

export function parseMediaPlaylist(text, baseUrl) {
  const lines = String(text || '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  let targetDuration = 0;
  let mediaSequence = 0;
  let isVod = false;
  let initMapUrl = null;
  let currentKey = null;
  let pendingDuration = null;
  const segments = [];

  for (const line of lines) {
    if (line.startsWith('#EXT-X-TARGETDURATION:')) {
      targetDuration = Number(line.slice('#EXT-X-TARGETDURATION:'.length)) || 0;
    } else if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      mediaSequence = parseInt(line.slice('#EXT-X-MEDIA-SEQUENCE:'.length), 10) || 0;
    } else if (line === '#EXT-X-ENDLIST') {
      isVod = true;
    } else if (line.startsWith('#EXT-X-MAP:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-MAP:'.length));
      if (attrs.URI) {
        initMapUrl = resolveUrl(attrs.URI, baseUrl);
      }
    } else if (line.startsWith('#EXT-X-KEY:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-KEY:'.length));
      const method = (attrs.METHOD || 'NONE').toUpperCase();
      if (method === 'NONE') {
        currentKey = null;
      } else {
        currentKey = {
          method,
          uri: attrs.URI ? resolveUrl(attrs.URI, baseUrl) : null,
          ivHex: attrs.IV || null,
        };
      }
    } else if (line.startsWith('#EXTINF:')) {
      const durStr = line.slice('#EXTINF:'.length).split(',')[0];
      pendingDuration = Number(durStr) || 0;
    } else if (!line.startsWith('#')) {
      const seq = mediaSequence + segments.length;
      const key = currentKey
        ? {
            method: currentKey.method,
            uri: currentKey.uri,
            iv: currentKey.ivHex ? parseHexIv(currentKey.ivHex) : sequenceToIvBytes(seq),
          }
        : null;

      segments.push({
        index: segments.length,
        sequence: seq,
        duration: pendingDuration ?? targetDuration,
        url: resolveUrl(line, baseUrl),
        key,
      });
      pendingDuration = null;
    }
  }

  return {
    targetDuration,
    mediaSequence,
    isVod,
    initMapUrl,
    segments,
    totalDuration: segments.reduce((sum, s) => sum + (s.duration || 0), 0),
  };
}
