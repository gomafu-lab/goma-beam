/**
 * Goma Beam - 16x16 Color Grid Protocol & Encoder/Decoder
 *
 * Grid geometry (16x16 = 256 cells):
 * - 4 corner finder patterns (3x3 black ring + white center) + 1-cell white separator = 64 cells
 * - 16 color calibration cells (4 colors x 4 edges: top, bottom, left, right)
 * - 176 data cells x 2 bits/cell = 352 bits = 44 bytes/frame
 *
 * Frame layout (44 bytes before XOR whitening):
 *   [0]      : Magic nibble (0xA0=text, 0xB0=image) | sessionId (0x00..0x0F)
 *   [1..2]   : frameIndex (uint16 BE, 0..totalFrames-1)
 *   [3..4]   : totalFrames (uint16 BE, 1..65535)
 *   [5]      : dataLength (uint8, 0..36)
 *   [6..41]  : payload (36 bytes, zero-padded after dataLength)
 *   [42..43] : CRC-16/CCITT-FALSE over bytes [0..41] (uint16 BE)
 *
 * Image envelope (assembled payload when magic == 0xB0):
 *   [0]      : mimeCode (1=image/webp, 2=image/jpeg, 3=image/png)
 *   [1..4]   : CRC-32 (uint32 BE) over raw image bytes
 *   [5..]    : raw image bytes
 */
(function (root) {
  'use strict';

  const GRID_SIZE = 16;
  const QUIET_CELLS = 2;
  const FRAME_BYTES = 44;
  const HEADER_BYTES = 6;
  const CRC_BYTES = 2;
  const MAX_PAYLOAD_BYTES = FRAME_BYTES - HEADER_BYTES - CRC_BYTES; // 36
  const MAGIC_MASK = 0xf0;
  const MAGIC_TEXT = 0xa0;
  const MAGIC_IMAGE = 0xb0;
  const IMAGE_ENVELOPE_BYTES = 5; // 1B mimeCode + 4B CRC-32

  const MIME_INFO_BY_CODE = {
    1: { mimeType: 'image/webp', ext: 'webp', label: 'WebP' },
    2: { mimeType: 'image/jpeg', ext: 'jpg', label: 'JPEG' },
    3: { mimeType: 'image/png', ext: 'png', label: 'PNG' },
  };

  const MIME_CODE_BY_TYPE = {
    'image/webp': 1,
    'image/jpeg': 2,
    'image/jpg': 2,
    'image/png': 3,
  };

  // 4 maximally separated RGB colors (regular tetrahedron in RGB cube)
  // All 4 have high max(R,G,B) so only the black finder rings are dark in V=max(R,G,B).
  const PALETTE = [
    { id: 0, name: '赤', hex: '#FF0000', rgb: [255, 0, 0] },
    { id: 1, name: '緑', hex: '#00F000', rgb: [0, 240, 0] },
    { id: 2, name: '青', hex: '#0028FF', rgb: [0, 40, 255] },
    { id: 3, name: '白', hex: '#FFFFFF', rgb: [255, 255, 255] },
  ];

  const FINDER_BLACK = '#000000';
  const FINDER_WHITE = '#FFFFFF';

  // Finder center coordinates in grid cell units (cell (c,r) spans [c, c+1] x [r, r+1])
  const FINDER_CENTERS = [
    { x: 1.5, y: 1.5 },   // TL
    { x: 14.5, y: 1.5 },  // TR
    { x: 14.5, y: 14.5 }, // BR
    { x: 1.5, y: 14.5 },  // BL
  ];

  // Calibration cells: 4 edges x 4 colors = 16 cells
  const CALIBRATION_CELLS = [
    // Top edge
    { r: 0, c: 6, color: 0, edge: 'top' },
    { r: 0, c: 7, color: 1, edge: 'top' },
    { r: 0, c: 8, color: 2, edge: 'top' },
    { r: 0, c: 9, color: 3, edge: 'top' },
    // Bottom edge
    { r: 15, c: 6, color: 0, edge: 'bottom' },
    { r: 15, c: 7, color: 1, edge: 'bottom' },
    { r: 15, c: 8, color: 2, edge: 'bottom' },
    { r: 15, c: 9, color: 3, edge: 'bottom' },
    // Left edge
    { r: 6, c: 0, color: 0, edge: 'left' },
    { r: 7, c: 0, color: 1, edge: 'left' },
    { r: 8, c: 0, color: 2, edge: 'left' },
    { r: 9, c: 0, color: 3, edge: 'left' },
    // Right edge
    { r: 6, c: 15, color: 0, edge: 'right' },
    { r: 7, c: 15, color: 1, edge: 'right' },
    { r: 8, c: 15, color: 2, edge: 'right' },
    { r: 9, c: 15, color: 3, edge: 'right' },
  ];

  // Deterministic XOR whitening mask (44 bytes) to keep color distribution balanced
  const WHITENING_MASK = new Uint8Array(FRAME_BYTES);
  (function initWhiteningMask() {
    let x = 0x5a3c9617;
    for (let i = 0; i < FRAME_BYTES; i++) {
      x ^= x << 13;
      x ^= x >>> 17;
      x ^= x << 5;
      WHITENING_MASK[i] = (x >>> 0) & 0xff;
    }
  })();

  function isFinderRegion(r, c) {
    const top = r <= 3;
    const bottom = r >= GRID_SIZE - 4;
    const left = c <= 3;
    const right = c >= GRID_SIZE - 4;
    return (top || bottom) && (left || right);
  }

  function getFinderColor(r, c) {
    // Map to local 0..3 coordinate inside the corner 4x4 block
    const lr = r <= 3 ? r : GRID_SIZE - 1 - r;
    const lc = c <= 3 ? c : GRID_SIZE - 1 - c;
    // Separator row/col at index 3 -> white
    if (lr === 3 || lc === 3) return FINDER_WHITE;
    // Center of 3x3 finder at (1,1) -> white
    if (lr === 1 && lc === 1) return FINDER_WHITE;
    // Outer ring of 3x3 finder -> black
    return FINDER_BLACK;
  }

  // Build static cell classification map and ordered data cell list
  const CALIBRATION_MAP = new Map();
  for (const cell of CALIBRATION_CELLS) {
    CALIBRATION_MAP.set(cell.r * GRID_SIZE + cell.c, cell.color);
  }

  const DATA_CELLS = [];
  for (let r = 0; r < GRID_SIZE; r++) {
    for (let c = 0; c < GRID_SIZE; c++) {
      if (isFinderRegion(r, c)) continue;
      if (CALIBRATION_MAP.has(r * GRID_SIZE + c)) continue;
      DATA_CELLS.push({ r, c });
    }
  }

  // Sanity assertion: 176 data cells = 44 bytes
  if (DATA_CELLS.length !== FRAME_BYTES * 4) {
    throw new Error('Unexpected data cell count: ' + DATA_CELLS.length);
  }

  /**
   * CRC-16/CCITT-FALSE (poly 0x1021, init 0xFFFF)
   */
  function crc16(bytes, length) {
    let crc = 0xffff;
    const len = length !== undefined ? length : bytes.length;
    for (let i = 0; i < len; i++) {
      crc ^= bytes[i] << 8;
      for (let b = 0; b < 8; b++) {
        if (crc & 0x8000) {
          crc = ((crc << 1) ^ 0x1021) & 0xffff;
        } else {
          crc = (crc << 1) & 0xffff;
        }
      }
    }
    return crc;
  }

  /**
   * Standard IEEE CRC-32 (used to verify complete assembled image payloads).
   */
  const CRC32_TABLE = new Uint32Array(256);
  (function initCrc32Table() {
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) {
        c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
      CRC32_TABLE[i] = c >>> 0;
    }
  })();

  function crc32(bytes) {
    let crc = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) {
      crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  const MAX_FRAMES = 65535;
  const MAX_IMAGE_BYTES = MAX_FRAMES * MAX_PAYLOAD_BYTES - IMAGE_ENVELOPE_BYTES; // ~2.25 MB

  /**
   * Build a single encoded frame on demand (O(1) time & memory).
   */
  function buildSingleFrame(allBytes, magicValue, payloadType, sid, totalFrames, frameIndex) {
    const start = frameIndex * MAX_PAYLOAD_BYTES;
    const end = Math.min(allBytes.length, start + MAX_PAYLOAD_BYTES);
    const dataLength = end - start;

    const raw = new Uint8Array(FRAME_BYTES);
    raw[0] = magicValue | sid;
    raw[1] = (frameIndex >> 8) & 0xff;
    raw[2] = frameIndex & 0xff;
    raw[3] = (totalFrames >> 8) & 0xff;
    raw[4] = totalFrames & 0xff;
    raw[5] = dataLength;

    for (let i = 0; i < dataLength; i++) {
      raw[HEADER_BYTES + i] = allBytes[start + i];
    }

    const checksum = crc16(raw, FRAME_BYTES - CRC_BYTES);
    raw[FRAME_BYTES - 2] = (checksum >> 8) & 0xff;
    raw[FRAME_BYTES - 1] = checksum & 0xff;

    // Apply XOR whitening and unpack to 176 2-bit symbols
    const symbols = new Uint8Array(DATA_CELLS.length);
    for (let i = 0; i < FRAME_BYTES; i++) {
      const masked = raw[i] ^ WHITENING_MASK[i];
      symbols[i * 4 + 0] = (masked >> 6) & 3;
      symbols[i * 4 + 1] = (masked >> 4) & 3;
      symbols[i * 4 + 2] = (masked >> 2) & 3;
      symbols[i * 4 + 3] = masked & 3;
    }

    return {
      index: frameIndex,
      total: totalFrames,
      sessionId: sid,
      payloadType,
      dataLength,
      rawBytes: raw,
      symbols,
    };
  }

  /**
   * Create a lazy on-demand frame stream (ideal for multi-thousand-frame high-res images).
   */
  function createBytesStream(allBytes, magicValue, payloadType, sessionId) {
    const sid = (sessionId !== undefined ? sessionId : Math.floor(Math.random() * 16)) & 0x0f;
    const totalFrames = Math.max(1, Math.ceil(allBytes.length / MAX_PAYLOAD_BYTES));

    if (totalFrames > MAX_FRAMES) {
      throw new Error('データサイズが大きすぎます（最大約2.25MBまで対応）');
    }

    return {
      sessionId: sid,
      payloadType,
      totalBytes: allBytes.length,
      totalFrames,
      getFrame(frameIndex) {
        return buildSingleFrame(allBytes, magicValue, payloadType, sid, totalFrames, frameIndex);
      },
    };
  }

  function buildImageEnvelope(imageBytes, mimeType) {
    if (!imageBytes || imageBytes.length === 0) {
      throw new Error('画像データが空です。');
    }
    const mimeCode = MIME_CODE_BY_TYPE[mimeType] || 2; // default JPEG
    const checksum32 = crc32(imageBytes);

    const envelope = new Uint8Array(IMAGE_ENVELOPE_BYTES + imageBytes.length);
    envelope[0] = mimeCode;
    envelope[1] = (checksum32 >>> 24) & 0xff;
    envelope[2] = (checksum32 >>> 16) & 0xff;
    envelope[3] = (checksum32 >>> 8) & 0xff;
    envelope[4] = checksum32 & 0xff;
    envelope.set(imageBytes, IMAGE_ENVELOPE_BYTES);

    return {
      envelope,
      mimeType: (MIME_INFO_BY_CODE[mimeCode] || MIME_INFO_BY_CODE[2]).mimeType,
    };
  }

  function createTextStream(text, sessionId) {
    const encoder = new TextEncoder();
    const allBytes = encoder.encode(text);
    return createBytesStream(allBytes, MAGIC_TEXT, 'text', sessionId);
  }

  function createImageStream(imageBytes, mimeType, sessionId) {
    const { envelope, mimeType: resolvedMime } = buildImageEnvelope(imageBytes, mimeType);
    const stream = createBytesStream(envelope, MAGIC_IMAGE, 'image', sessionId);
    stream.imageBytesLength = imageBytes.length;
    stream.mimeType = resolvedMime;
    return stream;
  }

  /**
   * Shared encoder turning a byte buffer into an array of 16x16 color-grid frames.
   */
  function encodeBytesToFrames(allBytes, magicValue, payloadType, sessionId) {
    const stream = createBytesStream(allBytes, magicValue, payloadType, sessionId);
    const frames = new Array(stream.totalFrames);
    for (let i = 0; i < stream.totalFrames; i++) {
      frames[i] = stream.getFrame(i);
    }
    return {
      sessionId: stream.sessionId,
      payloadType: stream.payloadType,
      totalBytes: stream.totalBytes,
      totalFrames: stream.totalFrames,
      frames,
      getFrame: stream.getFrame,
    };
  }

  /**
   * Encode UTF-8 text into an array of frames.
   */
  function encodeTextToFrames(text, sessionId) {
    const encoder = new TextEncoder();
    const allBytes = encoder.encode(text);
    return encodeBytesToFrames(allBytes, MAGIC_TEXT, 'text', sessionId);
  }

  /**
   * Encode compressed image bytes into an array of frames with a 5-byte envelope
   * (1B MIME code + 4B CRC-32).
   */
  function encodeImageToFrames(imageBytes, mimeType, sessionId) {
    const { envelope, mimeType: resolvedMime } = buildImageEnvelope(imageBytes, mimeType);
    const encoded = encodeBytesToFrames(envelope, MAGIC_IMAGE, 'image', sessionId);
    encoded.imageBytesLength = imageBytes.length;
    encoded.mimeType = resolvedMime;
    return encoded;
  }

  /**
   * Decode 176 2-bit color symbols back into a validated frame object, or null if invalid.
   */
  function decodeSymbolsToFrame(symbols) {
    if (!symbols || symbols.length !== DATA_CELLS.length) return null;

    const raw = new Uint8Array(FRAME_BYTES);
    for (let i = 0; i < FRAME_BYTES; i++) {
      const masked =
        ((symbols[i * 4 + 0] & 3) << 6) |
        ((symbols[i * 4 + 1] & 3) << 4) |
        ((symbols[i * 4 + 2] & 3) << 2) |
        (symbols[i * 4 + 3] & 3);
      raw[i] = masked ^ WHITENING_MASK[i];
    }

    // 1. Validate magic nibble (0xA0 = text, 0xB0 = image)
    const magic = raw[0] & MAGIC_MASK;
    let payloadType = null;
    if (magic === MAGIC_TEXT) payloadType = 'text';
    else if (magic === MAGIC_IMAGE) payloadType = 'image';
    else return null;

    const sessionId = raw[0] & 0x0f;

    // 2. Validate header ranges
    const frameIndex = (raw[1] << 8) | raw[2];
    const totalFrames = (raw[3] << 8) | raw[4];
    const dataLength = raw[5];

    if (totalFrames === 0 || frameIndex >= totalFrames) return null;
    if (dataLength > MAX_PAYLOAD_BYTES) return null;
    if (frameIndex < totalFrames - 1 && dataLength !== MAX_PAYLOAD_BYTES) return null;

    // 3. Validate CRC-16
    const expectedCrc = (raw[FRAME_BYTES - 2] << 8) | raw[FRAME_BYTES - 1];
    const actualCrc = crc16(raw, FRAME_BYTES - CRC_BYTES);
    if (actualCrc !== expectedCrc) return null;

    const payload = raw.slice(HEADER_BYTES, HEADER_BYTES + dataLength);
    return {
      sessionId,
      payloadType,
      frameIndex,
      totalFrames,
      dataLength,
      payload,
      crc: actualCrc,
    };
  }

  /**
   * Assemble complete ordered frame map into a single Uint8Array.
   */
  function assembleFramesToBytes(frameMap, totalFrames) {
    let totalBytes = 0;
    for (let i = 0; i < totalFrames; i++) {
      const payload = frameMap.get(i);
      if (!payload) return null;
      totalBytes += payload.length;
    }

    const combined = new Uint8Array(totalBytes);
    let offset = 0;
    for (let i = 0; i < totalFrames; i++) {
      const payload = frameMap.get(i);
      combined.set(payload, offset);
      offset += payload.length;
    }
    return combined;
  }

  /**
   * Assemble complete ordered frame map into UTF-8 text.
   */
  function assembleFramesToText(frameMap, totalFrames) {
    const combined = assembleFramesToBytes(frameMap, totalFrames);
    if (!combined) return null;

    const decoder = new TextDecoder('utf-8');
    return {
      text: decoder.decode(combined),
      totalBytes: combined.length,
    };
  }

  /**
   * Assemble complete ordered frame map into a CRC-32 verified image payload.
   */
  function assembleFramesToImage(frameMap, totalFrames) {
    const combined = assembleFramesToBytes(frameMap, totalFrames);
    if (!combined || combined.length <= IMAGE_ENVELOPE_BYTES) return null;

    const mimeCode = combined[0];
    const mimeInfo = MIME_INFO_BY_CODE[mimeCode];
    if (!mimeInfo) return null;

    const expectedCrc32 =
      ((combined[1] << 24) | (combined[2] << 16) | (combined[3] << 8) | combined[4]) >>> 0;
    const imageBytes = combined.slice(IMAGE_ENVELOPE_BYTES);
    const actualCrc32 = crc32(imageBytes);

    if (actualCrc32 !== expectedCrc32) {
      return { error: 'crc_mismatch' };
    }

    return {
      bytes: imageBytes,
      mimeType: mimeInfo.mimeType,
      ext: mimeInfo.ext,
      label: mimeInfo.label,
      totalBytes: imageBytes.length,
      crc32: actualCrc32,
    };
  }

  /**
   * Render a frame onto an HTML5 Canvas (including white quiet zone).
   */
  function renderFrameToCanvas(canvas, frame) {
    const totalUnits = GRID_SIZE + QUIET_CELLS * 2; // 20
    const ctx = canvas.getContext('2d', { alpha: false });
    const size = Math.min(canvas.width, canvas.height);
    const cellPx = Math.floor(size / totalUnits);
    const boardPx = cellPx * totalUnits;
    const offsetX = Math.floor((canvas.width - boardPx) / 2);
    const offsetY = Math.floor((canvas.height - boardPx) / 2);

    // Fill quiet zone (pure white)
    ctx.fillStyle = FINDER_WHITE;
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    // Draw finders and calibration cells
    for (let r = 0; r < GRID_SIZE; r++) {
      for (let c = 0; c < GRID_SIZE; c++) {
        const x = offsetX + (c + QUIET_CELLS) * cellPx;
        const y = offsetY + (r + QUIET_CELLS) * cellPx;

        if (isFinderRegion(r, c)) {
          ctx.fillStyle = getFinderColor(r, c);
          ctx.fillRect(x, y, cellPx, cellPx);
        } else {
          const calColor = CALIBRATION_MAP.get(r * GRID_SIZE + c);
          if (calColor !== undefined) {
            ctx.fillStyle = PALETTE[calColor].hex;
            ctx.fillRect(x, y, cellPx, cellPx);
          }
        }
      }
    }

    // Draw data cells
    const symbols = frame.symbols;
    for (let i = 0; i < DATA_CELLS.length; i++) {
      const { r, c } = DATA_CELLS[i];
      const x = offsetX + (c + QUIET_CELLS) * cellPx;
      const y = offsetY + (r + QUIET_CELLS) * cellPx;
      ctx.fillStyle = PALETTE[symbols[i]].hex;
      ctx.fillRect(x, y, cellPx, cellPx);
    }
  }

  const api = {
    GRID_SIZE,
    QUIET_CELLS,
    FRAME_BYTES,
    HEADER_BYTES,
    CRC_BYTES,
    MAX_PAYLOAD_BYTES,
    MAX_FRAMES,
    MAX_IMAGE_BYTES,
    IMAGE_ENVELOPE_BYTES,
    PALETTE,
    FINDER_CENTERS,
    CALIBRATION_CELLS,
    DATA_CELLS,
    isFinderRegion,
    getFinderColor,
    crc16,
    crc32,
    createTextStream,
    createImageStream,
    encodeTextToFrames,
    encodeImageToFrames,
    decodeSymbolsToFrame,
    assembleFramesToBytes,
    assembleFramesToText,
    assembleFramesToImage,
    renderFrameToCanvas,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    root.GomaProtocol = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
