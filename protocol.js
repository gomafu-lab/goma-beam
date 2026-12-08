/**
 * Goma Beam - Multi-Density & Multi-Color Optical Grid Protocol
 *
 * Supported Grid Sizes: 16x16, 24x24, 32x32
 * Supported Color Modes:
 *   - 4 colors (2 bits/cell): Red, Green, Blue, White (16 calibration cells: 4 per edge)
 *   - 8 colors (3 bits/cell): RGB cube corners K,B,G,C,R,M,Y,W (32 calibration cells: 8 per edge)
 *
 * Frame layout (before XOR whitening):
 *   [0]                 : Magic nibble (0xA0=text, 0xB0=image-v1, 0xC0=raw file/image) | sessionId (0..15)
 *   [1..3]              : frameIndex (uint24 BE, 0..totalFrames-1)
 *   [4..6]              : totalFrames (uint24 BE, 1..16777215)
 *   [7..8]              : dataLength (uint16 BE, 0..maxPayloadBytes)
 *   [9..frameBytes-3]   : payload (zero-padded after dataLength)
 *   [frameBytes-2..-1]  : CRC-16/CCITT-FALSE over bytes [0..frameBytes-3] (uint16 BE)
 *
 * Raw file/image envelope (magic == 0xC0):
 *   [0..3]              : CRC-32 (uint32 BE) over raw file bytes
 *   [4]                 : mimeLen (uint8)
 *   [5..5+mimeLen-1]    : MIME type UTF-8 bytes
 *   [5+mimeLen]         : nameLen (uint8)
 *   [..+nameLen]        : filename UTF-8 bytes
 *   [rest]              : raw file bytes (0% modification, true lossless passthrough)
 */
(function (root) {
  'use strict';

  const QUIET_CELLS = 2;
  const HEADER_BYTES = 9; // 1B magic+sid + 3B frameIdx + 3B totalFrames + 2B dataLen
  const CRC_BYTES = 2;
  const OVERHEAD_BYTES = HEADER_BYTES + CRC_BYTES; // 11
  const MAX_FRAMES = 16777215; // uint24 max

  const MAGIC_MASK = 0xf0;
  const MAGIC_TEXT = 0xa0;
  const MAGIC_IMAGE_V1 = 0xb0;
  const MAGIC_FILE = 0xc0;

  const SUPPORTED_GRID_SIZES = [16, 24, 32];
  const SUPPORTED_COLOR_COUNTS = [4, 8];

  const PALETTE_4 = [
    { id: 0, name: '赤', hex: '#FF0000', rgb: [255, 0, 0] },
    { id: 1, name: '緑', hex: '#00F000', rgb: [0, 240, 0] },
    { id: 2, name: '青', hex: '#0028FF', rgb: [0, 40, 255] },
    { id: 3, name: '白', hex: '#FFFFFF', rgb: [255, 255, 255] },
  ];

  // 8 corners of the RGB cube: bit2=R, bit1=G, bit0=B
  const PALETTE_8 = [
    { id: 0, name: '黒', hex: '#080808', rgb: [8, 8, 8] },
    { id: 1, name: '青', hex: '#0030FF', rgb: [0, 48, 255] },
    { id: 2, name: '緑', hex: '#00E800', rgb: [0, 232, 0] },
    { id: 3, name: 'シアン', hex: '#00F0FF', rgb: [0, 240, 255] },
    { id: 4, name: '赤', hex: '#FF0000', rgb: [255, 0, 0] },
    { id: 5, name: 'マゼンタ', hex: '#FF00EE', rgb: [255, 0, 238] },
    { id: 6, name: '黄', hex: '#FFEE00', rgb: [255, 238, 0] },
    { id: 7, name: '白', hex: '#FFFFFF', rgb: [255, 255, 255] },
  ];

  const FINDER_BLACK = '#000000';
  const FINDER_WHITE = '#FFFFFF';

  const MIME_INFO_BY_CODE = {
    1: { mimeType: 'image/webp', ext: 'webp', label: 'WebP' },
    2: { mimeType: 'image/jpeg', ext: 'jpg', label: 'JPEG' },
    3: { mimeType: 'image/png', ext: 'png', label: 'PNG' },
  };

  function isFinderRegionFor(gridSize, r, c) {
    const top = r <= 3;
    const bottom = r >= gridSize - 4;
    const left = c <= 3;
    const right = c >= gridSize - 4;
    return (top || bottom) && (left || right);
  }

  function getFinderColorFor(gridSize, r, c) {
    const lr = r <= 3 ? r : gridSize - 1 - r;
    const lc = c <= 3 ? c : gridSize - 1 - c;
    if (lr === 3 || lc === 3) return FINDER_WHITE;
    if (lr === 1 && lc === 1) return FINDER_WHITE;
    return FINDER_BLACK;
  }

  // Build and cache complete grid specifications for every (gridSize, colorCount) pair
  const SPEC_CACHE = new Map();

  function buildGridSpec(gridSize, colorCount) {
    const bitsPerCell = colorCount === 8 ? 3 : 2;
    const palette = colorCount === 8 ? PALETTE_8 : PALETTE_4;
    const finderSpan = gridSize - 3; // 13, 21, 29
    const finderCenters = [
      { x: 1.5, y: 1.5 },
      { x: gridSize - 1.5, y: 1.5 },
      { x: gridSize - 1.5, y: gridSize - 1.5 },
      { x: 1.5, y: gridSize - 1.5 },
    ];

    // Place `colorCount` calibration cells centered on each of the 4 edges
    const calStart = Math.floor((gridSize - colorCount) / 2);
    const calibrationCells = [];
    for (let k = 0; k < colorCount; k++) {
      calibrationCells.push({ r: 0, c: calStart + k, color: k, edge: 'top' });
    }
    for (let k = 0; k < colorCount; k++) {
      calibrationCells.push({ r: gridSize - 1, c: calStart + k, color: k, edge: 'bottom' });
    }
    for (let k = 0; k < colorCount; k++) {
      calibrationCells.push({ r: calStart + k, c: 0, color: k, edge: 'left' });
    }
    for (let k = 0; k < colorCount; k++) {
      calibrationCells.push({ r: calStart + k, c: gridSize - 1, color: k, edge: 'right' });
    }

    const calibrationMap = new Map();
    for (const cell of calibrationCells) {
      calibrationMap.set(cell.r * gridSize + cell.c, cell.color);
    }

    const dataCells = [];
    for (let r = 0; r < gridSize; r++) {
      for (let c = 0; c < gridSize; c++) {
        if (isFinderRegionFor(gridSize, r, c)) continue;
        if (calibrationMap.has(r * gridSize + c)) continue;
        dataCells.push({ r, c });
      }
    }

    const totalBits = dataCells.length * bitsPerCell;
    if (totalBits % 8 !== 0) {
      throw new Error(`Data bits not byte-aligned for ${gridSize}x${gridSize} ${colorCount}c: ${totalBits}`);
    }
    const frameBytes = totalBits / 8;
    const maxPayloadBytes = frameBytes - OVERHEAD_BYTES;

    // Deterministic per-mode XOR whitening mask
    const whiteningMask = new Uint8Array(frameBytes);
    let x = (0x5a3c9617 ^ (gridSize << 16) ^ (colorCount << 8)) >>> 0;
    for (let i = 0; i < frameBytes; i++) {
      x ^= x << 13;
      x ^= x >>> 17;
      x ^= x << 5;
      whiteningMask[i] = (x >>> 0) & 0xff;
    }

    return {
      gridSize,
      colorCount,
      bitsPerCell,
      palette,
      finderSpan,
      finderCenters,
      calibrationCells,
      calibrationMap,
      dataCells,
      frameBytes,
      maxPayloadBytes,
      whiteningMask,
    };
  }

  function getGridSpec(gridSize, colorCount) {
    const g = SUPPORTED_GRID_SIZES.includes(gridSize) ? gridSize : 16;
    const c = SUPPORTED_COLOR_COUNTS.includes(colorCount) ? colorCount : 4;
    const key = `${g}x${c}`;
    let spec = SPEC_CACHE.get(key);
    if (!spec) {
      spec = buildGridSpec(g, c);
      SPEC_CACHE.set(key, spec);
    }
    return spec;
  }

  // Pre-build all 6 specs
  for (const g of SUPPORTED_GRID_SIZES) {
    for (const c of SUPPORTED_COLOR_COUNTS) {
      getGridSpec(g, c);
    }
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
   * Standard IEEE CRC-32 (verifies complete assembled image/file payloads).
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

  /**
   * Unpack whitened raw frame bytes into cell color symbols (2-bit or 3-bit).
   */
  function bytesToSymbols(raw, spec) {
    const { frameBytes, bitsPerCell, whiteningMask, dataCells } = spec;
    const symbols = new Uint8Array(dataCells.length);

    if (bitsPerCell === 2) {
      for (let i = 0; i < frameBytes; i++) {
        const m = raw[i] ^ whiteningMask[i];
        symbols[i * 4 + 0] = (m >> 6) & 3;
        symbols[i * 4 + 1] = (m >> 4) & 3;
        symbols[i * 4 + 2] = (m >> 2) & 3;
        symbols[i * 4 + 3] = m & 3;
      }
    } else {
      // 3 bytes (24 bits) -> 8 symbols (3 bits each)
      let sIdx = 0;
      for (let i = 0; i < frameBytes; i += 3) {
        const b0 = raw[i] ^ whiteningMask[i];
        const b1 = raw[i + 1] ^ whiteningMask[i + 1];
        const b2 = raw[i + 2] ^ whiteningMask[i + 2];
        const word = (b0 << 16) | (b1 << 8) | b2;
        symbols[sIdx++] = (word >>> 21) & 7;
        symbols[sIdx++] = (word >>> 18) & 7;
        symbols[sIdx++] = (word >>> 15) & 7;
        symbols[sIdx++] = (word >>> 12) & 7;
        symbols[sIdx++] = (word >>> 9) & 7;
        symbols[sIdx++] = (word >>> 6) & 7;
        symbols[sIdx++] = (word >>> 3) & 7;
        symbols[sIdx++] = word & 7;
      }
    }

    return symbols;
  }

  /**
   * Pack cell color symbols (2-bit or 3-bit) back into un-whitened raw frame bytes.
   */
  function symbolsToBytes(symbols, spec) {
    const { frameBytes, bitsPerCell, whiteningMask } = spec;
    const raw = new Uint8Array(frameBytes);

    if (bitsPerCell === 2) {
      for (let i = 0; i < frameBytes; i++) {
        const m =
          ((symbols[i * 4 + 0] & 3) << 6) |
          ((symbols[i * 4 + 1] & 3) << 4) |
          ((symbols[i * 4 + 2] & 3) << 2) |
          (symbols[i * 4 + 3] & 3);
        raw[i] = m ^ whiteningMask[i];
      }
    } else {
      let sIdx = 0;
      for (let i = 0; i < frameBytes; i += 3) {
        const word =
          ((symbols[sIdx++] & 7) << 21) |
          ((symbols[sIdx++] & 7) << 18) |
          ((symbols[sIdx++] & 7) << 15) |
          ((symbols[sIdx++] & 7) << 12) |
          ((symbols[sIdx++] & 7) << 9) |
          ((symbols[sIdx++] & 7) << 6) |
          ((symbols[sIdx++] & 7) << 3) |
          (symbols[sIdx++] & 7);
        raw[i] = ((word >>> 16) & 0xff) ^ whiteningMask[i];
        raw[i + 1] = ((word >>> 8) & 0xff) ^ whiteningMask[i + 1];
        raw[i + 2] = (word & 0xff) ^ whiteningMask[i + 2];
      }
    }

    return raw;
  }

  /**
   * Build a single encoded frame on demand (O(1) time & memory).
   */
  function buildSingleFrame(allBytes, magicValue, payloadType, sid, totalFrames, frameIndex, spec) {
    const start = frameIndex * spec.maxPayloadBytes;
    const end = Math.min(allBytes.length, start + spec.maxPayloadBytes);
    const dataLength = end - start;

    const raw = new Uint8Array(spec.frameBytes);
    raw[0] = magicValue | sid;
    raw[1] = (frameIndex >>> 16) & 0xff;
    raw[2] = (frameIndex >>> 8) & 0xff;
    raw[3] = frameIndex & 0xff;
    raw[4] = (totalFrames >>> 16) & 0xff;
    raw[5] = (totalFrames >>> 8) & 0xff;
    raw[6] = totalFrames & 0xff;
    raw[7] = (dataLength >>> 8) & 0xff;
    raw[8] = dataLength & 0xff;

    for (let i = 0; i < dataLength; i++) {
      raw[HEADER_BYTES + i] = allBytes[start + i];
    }

    const checksum = crc16(raw, spec.frameBytes - CRC_BYTES);
    raw[spec.frameBytes - 2] = (checksum >>> 8) & 0xff;
    raw[spec.frameBytes - 1] = checksum & 0xff;

    const symbols = bytesToSymbols(raw, spec);

    return {
      index: frameIndex,
      total: totalFrames,
      sessionId: sid,
      payloadType,
      gridSize: spec.gridSize,
      colorCount: spec.colorCount,
      dataLength,
      rawBytes: raw,
      symbols,
    };
  }

  /**
   * Create a lazy on-demand frame stream for any gridSize & colorCount.
   */
  function createBytesStream(allBytes, magicValue, payloadType, opts) {
    const options = opts || {};
    const spec = getGridSpec(options.gridSize || 16, options.colorCount || 4);
    const sid = (options.sessionId !== undefined ? options.sessionId : Math.floor(Math.random() * 16)) & 0x0f;
    const totalFrames = Math.max(1, Math.ceil(allBytes.length / spec.maxPayloadBytes));

    if (totalFrames > MAX_FRAMES) {
      throw new Error('データサイズがプロトコル上限を超えています。');
    }

    return {
      sessionId: sid,
      payloadType,
      gridSize: spec.gridSize,
      colorCount: spec.colorCount,
      maxPayloadBytes: spec.maxPayloadBytes,
      totalBytes: allBytes.length,
      totalFrames,
      getFrame(frameIndex) {
        return buildSingleFrame(allBytes, magicValue, payloadType, sid, totalFrames, frameIndex, spec);
      },
    };
  }

  function createTextStream(text, opts) {
    const encoder = new TextEncoder();
    const allBytes = encoder.encode(text);
    return createBytesStream(allBytes, MAGIC_TEXT, 'text', opts);
  }

  /**
   * Build universal lossless file/image envelope (magic 0xC0):
   * [0..3] CRC-32 | [4] mimeLen | mime | [5+mimeLen] nameLen | name | raw bytes
   */
  function buildFileEnvelope(fileBytes, mimeType, fileName) {
    if (!fileBytes || fileBytes.length === 0) {
      throw new Error('ファイルデータが空です。');
    }
    const encoder = new TextEncoder();
    const mimeStr = (mimeType || 'application/octet-stream').slice(0, 80);
    const nameStr = (fileName || 'image.bin').slice(0, 120);
    const mimeBytes = encoder.encode(mimeStr);
    const nameBytes = encoder.encode(nameStr);
    const checksum32 = crc32(fileBytes);

    const headerLen = 4 + 1 + mimeBytes.length + 1 + nameBytes.length;
    const envelope = new Uint8Array(headerLen + fileBytes.length);
    envelope[0] = (checksum32 >>> 24) & 0xff;
    envelope[1] = (checksum32 >>> 16) & 0xff;
    envelope[2] = (checksum32 >>> 8) & 0xff;
    envelope[3] = checksum32 & 0xff;
    envelope[4] = mimeBytes.length;
    envelope.set(mimeBytes, 5);
    envelope[5 + mimeBytes.length] = nameBytes.length;
    envelope.set(nameBytes, 6 + mimeBytes.length);
    envelope.set(fileBytes, headerLen);

    return { envelope, headerLen, mimeType: mimeStr, fileName: nameStr };
  }

  function estimateFileEnvelopeOverhead(mimeType, fileName) {
    const encoder = new TextEncoder();
    const mimeLen = encoder.encode((mimeType || 'application/octet-stream').slice(0, 80)).length;
    const nameLen = encoder.encode((fileName || 'image.bin').slice(0, 120)).length;
    return 4 + 1 + mimeLen + 1 + nameLen;
  }

  function createFileStream(fileBytes, mimeType, fileName, opts) {
    const { envelope, mimeType: resolvedMime, fileName: resolvedName } =
      buildFileEnvelope(fileBytes, mimeType, fileName);
    const stream = createBytesStream(envelope, MAGIC_FILE, 'file', opts);
    stream.fileBytesLength = fileBytes.length;
    stream.mimeType = resolvedMime;
    stream.fileName = resolvedName;
    return stream;
  }

  /**
   * Convenience array-returning encoders (for testing & backward compatibility).
   */
  function encodeTextToFrames(text, sessionIdOrOpts) {
    const opts = typeof sessionIdOrOpts === 'number' ? { sessionId: sessionIdOrOpts } : (sessionIdOrOpts || {});
    const stream = createTextStream(text, opts);
    const frames = new Array(stream.totalFrames);
    for (let i = 0; i < stream.totalFrames; i++) frames[i] = stream.getFrame(i);
    return Object.assign({}, stream, { frames });
  }

  function encodeFileToFrames(fileBytes, mimeType, fileName, sessionIdOrOpts) {
    const opts = typeof sessionIdOrOpts === 'number' ? { sessionId: sessionIdOrOpts } : (sessionIdOrOpts || {});
    const stream = createFileStream(fileBytes, mimeType, fileName, opts);
    const frames = new Array(stream.totalFrames);
    for (let i = 0; i < stream.totalFrames; i++) frames[i] = stream.getFrame(i);
    return Object.assign({}, stream, { frames });
  }

  /**
   * Decode cell color symbols for a given (gridSize, colorCount) into a validated frame, or null.
   */
  function decodeSymbolsToFrame(symbols, gridSize, colorCount) {
    const spec = getGridSpec(gridSize || 16, colorCount || 4);
    if (!symbols || symbols.length !== spec.dataCells.length) return null;

    const raw = symbolsToBytes(symbols, spec);

    // 1. Validate magic nibble
    const magic = raw[0] & MAGIC_MASK;
    let payloadType = null;
    if (magic === MAGIC_TEXT) payloadType = 'text';
    else if (magic === MAGIC_FILE) payloadType = 'file';
    else if (magic === MAGIC_IMAGE_V1) payloadType = 'image_v1';
    else return null;

    const sessionId = raw[0] & 0x0f;

    // 2. Validate header ranges
    const frameIndex = (raw[1] << 16) | (raw[2] << 8) | raw[3];
    const totalFrames = (raw[4] << 16) | (raw[5] << 8) | raw[6];
    const dataLength = (raw[7] << 8) | raw[8];

    if (totalFrames === 0 || frameIndex >= totalFrames) return null;
    if (dataLength > spec.maxPayloadBytes) return null;
    if (frameIndex < totalFrames - 1 && dataLength !== spec.maxPayloadBytes) return null;

    // 3. Validate CRC-16
    const expectedCrc = (raw[spec.frameBytes - 2] << 8) | raw[spec.frameBytes - 1];
    const actualCrc = crc16(raw, spec.frameBytes - CRC_BYTES);
    if (actualCrc !== expectedCrc) return null;

    const payload = raw.slice(HEADER_BYTES, HEADER_BYTES + dataLength);
    return {
      sessionId,
      payloadType,
      gridSize: spec.gridSize,
      colorCount: spec.colorCount,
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
   * Assemble complete ordered frame map into a CRC-32 verified file/image object (magic 0xC0).
   */
  function assembleFramesToFile(frameMap, totalFrames) {
    const combined = assembleFramesToBytes(frameMap, totalFrames);
    if (!combined || combined.length < 7) return null;

    const expectedCrc32 =
      ((combined[0] << 24) | (combined[1] << 16) | (combined[2] << 8) | combined[3]) >>> 0;
    const mimeLen = combined[4];
    const nameLenPos = 5 + mimeLen;
    if (nameLenPos >= combined.length) return null;
    const nameLen = combined[nameLenPos];
    const dataStart = nameLenPos + 1 + nameLen;
    if (dataStart > combined.length) return null;

    const decoder = new TextDecoder('utf-8');
    const mimeType = decoder.decode(combined.slice(5, 5 + mimeLen)) || 'application/octet-stream';
    const fileName = decoder.decode(combined.slice(nameLenPos + 1, dataStart)) || 'received.bin';
    const fileBytes = combined.slice(dataStart);
    const actualCrc32 = crc32(fileBytes);

    if (actualCrc32 !== expectedCrc32) {
      return { error: 'crc_mismatch' };
    }

    return {
      bytes: fileBytes,
      mimeType,
      fileName,
      totalBytes: fileBytes.length,
      crc32: actualCrc32,
    };
  }

  /**
   * Render a frame onto an HTML5 Canvas (including white quiet zone).
   * Automatically adapts cell size for 16x16, 24x24, or 32x32.
   */
  function renderFrameToCanvas(canvas, frame) {
    const spec = getGridSpec(frame.gridSize || 16, frame.colorCount || 4);
    const { gridSize, palette, calibrationMap, dataCells } = spec;
    const totalUnits = gridSize + QUIET_CELLS * 2;
    const ctx = canvas.getContext('2d', { alpha: false });

    // Choose crisp integer cell pixel size so every cell has identical exact width/height
    const size = Math.min(canvas.width, canvas.height);
    const cellPx = Math.max(1, Math.floor(size / totalUnits));
    const boardPx = cellPx * totalUnits;
    const offsetX = Math.floor((canvas.width - boardPx) / 2);
    const offsetY = Math.floor((canvas.height - boardPx) / 2);

    ctx.fillStyle = FINDER_WHITE;
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    // Draw finders and calibration cells
    for (let r = 0; r < gridSize; r++) {
      for (let c = 0; c < gridSize; c++) {
        const x = offsetX + (c + QUIET_CELLS) * cellPx;
        const y = offsetY + (r + QUIET_CELLS) * cellPx;

        if (isFinderRegionFor(gridSize, r, c)) {
          ctx.fillStyle = getFinderColorFor(gridSize, r, c);
          ctx.fillRect(x, y, cellPx, cellPx);
        } else {
          const calColor = calibrationMap.get(r * gridSize + c);
          if (calColor !== undefined) {
            ctx.fillStyle = palette[calColor].hex;
            ctx.fillRect(x, y, cellPx, cellPx);
          }
        }
      }
    }

    // Draw data cells
    const symbols = frame.symbols;
    for (let i = 0; i < dataCells.length; i++) {
      const { r, c } = dataCells[i];
      const x = offsetX + (c + QUIET_CELLS) * cellPx;
      const y = offsetY + (r + QUIET_CELLS) * cellPx;
      ctx.fillStyle = palette[symbols[i]].hex;
      ctx.fillRect(x, y, cellPx, cellPx);
    }
  }

  const defaultSpec = getGridSpec(16, 4);

  const api = {
    QUIET_CELLS,
    HEADER_BYTES,
    CRC_BYTES,
    OVERHEAD_BYTES,
    MAX_FRAMES,
    SUPPORTED_GRID_SIZES,
    SUPPORTED_COLOR_COUNTS,
    PALETTE_4,
    PALETTE_8,
    MIME_INFO_BY_CODE,
    // Backward-compatible 16x16/4c defaults
    GRID_SIZE: defaultSpec.gridSize,
    FRAME_BYTES: defaultSpec.frameBytes,
    MAX_PAYLOAD_BYTES: defaultSpec.maxPayloadBytes,
    PALETTE: defaultSpec.palette,
    FINDER_CENTERS: defaultSpec.finderCenters,
    CALIBRATION_CELLS: defaultSpec.calibrationCells,
    DATA_CELLS: defaultSpec.dataCells,
    isFinderRegion: (r, c) => isFinderRegionFor(16, r, c),
    getFinderColor: (r, c) => getFinderColorFor(16, r, c),
    isFinderRegionFor,
    getFinderColorFor,
    getGridSpec,
    crc16,
    crc32,
    estimateFileEnvelopeOverhead,
    createTextStream,
    createFileStream,
    encodeTextToFrames,
    encodeFileToFrames,
    decodeSymbolsToFrame,
    assembleFramesToBytes,
    assembleFramesToText,
    assembleFramesToFile,
    renderFrameToCanvas,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    root.GomaProtocol = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
