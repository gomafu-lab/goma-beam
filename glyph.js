/**
 * Goma Beam - "Unknown Script" (Glyph) Optical Transfer Protocol
 *
 * - 1,024 deterministic 5x5 binary glyphs (10 bits/glyph) generated once on load:
 *     * Black dot count (weight) strictly in 9..16
 *     * No D4 symmetry duplicates (90/180/270 deg rotations & mirror reflections excluded)
 *     * Pairwise Hamming distance >= 5 (greedy selection with fixed PRNG seed)
 * - Grid sizes: 5x5, 8x8, 10x10 (default), 12x12, 16x16, 20x20
 * - Optional additive color layer: None (0), 4 colors (+2 bits), 8 colors (+3 bits)
 *     * Shape Layer independently carries 100% of blocks forward across the loop
 *     * Color Layer carries extra CRC-16 blocks backward from the end of the stream
 *     * If colors are unreadable, decoding continues seamlessly using shapes alone!
 * - Frame 0 (Meta Frame): ALWAYS fixed 10x10 monochrome, announcing mode, gridSize,
 *   colorCount, totalFrames, totalBlocks, and dataLength to the receiver.
 */
(function (root) {
  'use strict';

  const Protocol =
    typeof module !== 'undefined' && module.exports
      ? require('./protocol.js')
      : root.GomaProtocol;

  const SUPPORTED_GRID_SIZES = [5, 8, 10, 12, 16, 20];
  const SUPPORTED_COLOR_MODES = [0, 4, 8];
  const QUIET_CELLS = 1.5; // White quiet zone around glyph grid (in cell units)
  const FINDER_INSET = 0.08; // Inner white margin around 1x1 corner finder (8% each side)
  const GLYPH_INSET = 0.14; // Inner white margin around 5x5 glyph (14% each side -> 72% active)
  const CODEBOOK_SIZE = 1024;
  const MIN_WEIGHT = 9;
  const MAX_WEIGHT = 16;
  const MIN_HAMMING_DIST = 5;
  const MAX_HAMMING_THRESHOLD = 6; // Erasure threshold on receiver

  const MAGIC_MASK = 0xf0;
  const MAGIC_GLYPH_META = 0xe0;
  const MAGIC_GLYPH_DATA = 0xd0;

  const SHAPE_HEADER_BYTES = 11; // 1B magic+sid, 1B flags, 3B frameIdx, 3B totalFrames, 2B dataLen, 1B reserved
  const CRC_BYTES = 2;
  const SHAPE_OVERHEAD_BYTES = SHAPE_HEADER_BYTES + CRC_BYTES; // 13
  const COLOR_HEADER_BYTES = 3; // 3B blockIdx (uint24)
  const COLOR_OVERHEAD_BYTES = COLOR_HEADER_BYTES + CRC_BYTES; // 5

  // High-contrast ink palettes on pure White (#FFFFFF) background
  // All inks have strong contrast against White in min(R,G,B) for shape extraction
  const INK_MONO = [{ id: 0, name: '黒', hex: '#101010', rgb: [16, 16, 16] }];

  const INK_4 = [
    { id: 0, name: '黒', hex: '#101010', rgb: [16, 16, 16] },
    { id: 1, name: '赤', hex: '#DC1010', rgb: [220, 16, 16] },
    { id: 2, name: '緑', hex: '#00A020', rgb: [0, 160, 32] },
    { id: 3, name: '青', hex: '#1038E8', rgb: [16, 56, 232] },
  ];

  const INK_8 = [
    { id: 0, name: '黒', hex: '#101010', rgb: [16, 16, 16] },
    { id: 1, name: '青', hex: '#0830EB', rgb: [8, 48, 235] },
    { id: 2, name: '緑', hex: '#00A81C', rgb: [0, 168, 28] },
    { id: 3, name: 'シアン', hex: '#00B2D7', rgb: [0, 178, 215] },
    { id: 4, name: '赤', hex: '#E60E0E', rgb: [230, 14, 14] },
    { id: 5, name: 'マゼンタ', hex: '#D000C6', rgb: [208, 0, 198] },
    { id: 6, name: '黄橙', hex: '#E09800', rgb: [224, 152, 0] },
    { id: 7, name: '灰', hex: '#808080', rgb: [128, 128, 128] },
  ];

  // 16-bit popcount lookup table for ultra-fast Hamming distance
  const POP16 = new Uint8Array(65536);
  for (let i = 1; i < 65536; i++) {
    POP16[i] = POP16[i >>> 1] + (i & 1);
  }

  function popcount25(x) {
    return POP16[x & 0xffff] + POP16[(x >>> 16) & 0x1ff];
  }

  function transformGlyph5x5(p, mode) {
    let out = 0;
    for (let r = 0; r < 5; r++) {
      for (let c = 0; c < 5; c++) {
        if ((p >>> (r * 5 + c)) & 1) {
          let nr, nc;
          switch (mode) {
            case 0: nr = r; nc = c; break;
            case 1: nr = c; nc = 4 - r; break;
            case 2: nr = 4 - r; nc = 4 - c; break;
            case 3: nr = 4 - c; nc = r; break;
            case 4: nr = r; nc = 4 - c; break;
            case 5: nr = 4 - r; nc = c; break;
            case 6: nr = c; nc = r; break;
            default: nr = 4 - c; nc = 4 - r; break;
          }
          out |= 1 << (nr * 5 + nc);
        }
      }
    }
    return out;
  }

  function canonicalGlyph5x5(p) {
    let min = p;
    for (let m = 1; m < 8; m++) {
      const t = transformGlyph5x5(p, m);
      if (t < min) min = t;
    }
    return min;
  }

  // Generate 1,024-glyph deterministic codebook once on load
  const CODEBOOK = new Int32Array(CODEBOOK_SIZE);
  (function generateCodebook() {
    let seed = 0x13579bdf;
    const nextRand = () => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return seed >>> 0;
    };

    const seenCanon = new Set();
    let count = 0;
    let attempts = 0;

    while (count < CODEBOOK_SIZE && attempts < 600000) {
      attempts++;
      const cand = nextRand() & 0x1ffffff;
      const w = popcount25(cand);
      if (w < MIN_WEIGHT || w > MAX_WEIGHT) continue;

      const canon = canonicalGlyph5x5(cand);
      if (seenCanon.has(canon)) continue;

      let ok = true;
      for (let i = 0; i < count; i++) {
        if (popcount25(cand ^ CODEBOOK[i]) < MIN_HAMMING_DIST) {
          ok = false;
          break;
        }
      }
      if (ok) {
        CODEBOOK[count++] = cand;
        seenCanon.add(canon);
      }
    }

    if (count !== CODEBOOK_SIZE) {
      throw new Error('Failed to generate 1,024 glyph codebook: got ' + count);
    }
  })();

  function getPalette(colorCount) {
    if (colorCount === 8) return INK_8;
    if (colorCount === 4) return INK_4;
    return INK_MONO;
  }

  function colorModeToCode(colorCount) {
    if (colorCount === 4) return 1;
    if (colorCount === 8) return 2;
    return 0;
  }

  function codeToColorMode(code) {
    if (code === 1) return 4;
    if (code === 2) return 8;
    return 0;
  }

  function isCornerFinder(gridSize, r, c) {
    return (r === 0 || r === gridSize - 1) && (c === 0 || c === gridSize - 1);
  }

  // Build and cache Glyph Grid Specifications for all (gridSize, colorCount) pairs
  const SPEC_CACHE = new Map();

  function buildGlyphSpec(gridSize, colorCount) {
    const palette = getPalette(colorCount);
    const colorBitsPerCell = colorCount === 8 ? 3 : colorCount === 4 ? 2 : 0;

    // 4 corner 1x1 finders centered at (0.5, 0.5) .. (G-0.5, G-0.5)
    const finderCenters = [
      { x: 0.5, y: 0.5 },
      { x: gridSize - 0.5, y: 0.5 },
      { x: gridSize - 0.5, y: gridSize - 0.5 },
      { x: 0.5, y: gridSize - 0.5 },
    ];

    // Place color calibration cells along edges (excluding 4 corner finders)
    // Use 2 copies (top & bottom edges) whenever gridSize - 2 >= colorCount, else distribute around 4 edges
    const calibrationCells = [];
    if (colorCount > 0) {
      const innerLen = gridSize - 2;
      if (innerLen >= colorCount) {
        const start = 1 + Math.floor((innerLen - colorCount) / 2);
        for (let k = 0; k < colorCount; k++) {
          calibrationCells.push({ r: 0, c: start + k, color: k, copy: 0 });
        }
        for (let k = 0; k < colorCount; k++) {
          calibrationCells.push({ r: gridSize - 1, c: start + k, color: k, copy: 1 });
        }
      } else {
        // Distribute 1 copy sequentially along top, bottom, left, right inner edge slots
        const edgeSlots = [];
        for (let c = 1; c < gridSize - 1; c++) edgeSlots.push({ r: 0, c });
        for (let c = 1; c < gridSize - 1; c++) edgeSlots.push({ r: gridSize - 1, c });
        for (let r = 1; r < gridSize - 1; r++) edgeSlots.push({ r, c: 0 });
        for (let r = 1; r < gridSize - 1; r++) edgeSlots.push({ r, c: gridSize - 1 });
        for (let k = 0; k < colorCount && k < edgeSlots.length; k++) {
          calibrationCells.push({ r: edgeSlots[k].r, c: edgeSlots[k].c, color: k, copy: 0 });
        }
      }
    }

    const calibrationMap = new Map();
    for (const cell of calibrationCells) {
      calibrationMap.set(cell.r * gridSize + cell.c, cell.color);
    }

    const dataCells = [];
    for (let r = 0; r < gridSize; r++) {
      for (let c = 0; c < gridSize; c++) {
        if (isCornerFinder(gridSize, r, c)) continue;
        if (calibrationMap.has(r * gridSize + c)) continue;
        dataCells.push({ r, c });
      }
    }

    const shapeTotalBytes = Math.floor((dataCells.length * 10) / 8);
    const shapeMaxPayloadBytes = shapeTotalBytes - SHAPE_OVERHEAD_BYTES;
    const colorTotalBytes = Math.floor((dataCells.length * colorBitsPerCell) / 8);
    const colorMaxPayloadBytes = colorTotalBytes > COLOR_OVERHEAD_BYTES
      ? colorTotalBytes - COLOR_OVERHEAD_BYTES
      : 0;

    // Unified block sizing so Shape Layer & Color Layer write into the SAME block map:
    // - If color layer has >= 4 payload bytes, split each shape frame into M uniform sub-blocks of size B
    //   where B <= colorMaxPayloadBytes, so Color Layer carries 1 extra block per frame!
    // - Otherwise (colorCount == 0 or tiny 5x5 grid), M = 1, B = shapeMaxPayloadBytes.
    let blockSize = shapeMaxPayloadBytes;
    let blocksPerShapeFrame = 1;
    let colorPayloadActive = false;

    if (colorCount > 0 && colorMaxPayloadBytes >= 4 && shapeMaxPayloadBytes >= colorMaxPayloadBytes) {
      // Choose M so M * B maximizes shape utilization while B <= colorMaxPayloadBytes
      const minM = Math.ceil(shapeMaxPayloadBytes / colorMaxPayloadBytes);
      blocksPerShapeFrame = Math.max(1, minM);
      blockSize = Math.floor(shapeMaxPayloadBytes / blocksPerShapeFrame);
      if (blockSize > colorMaxPayloadBytes) blockSize = colorMaxPayloadBytes;
      colorPayloadActive = blockSize >= 4;
    }

    const shapeFramePayloadBytes = blockSize * blocksPerShapeFrame;

    // Per-spec deterministic XOR whitening masks
    const shapeMask = new Uint8Array(shapeTotalBytes);
    let sx = (0x6c8e9cf5 ^ (gridSize << 16) ^ (colorCount << 8)) >>> 0;
    for (let i = 0; i < shapeTotalBytes; i++) {
      sx ^= sx << 13;
      sx ^= sx >>> 17;
      sx ^= sx << 5;
      shapeMask[i] = (sx >>> 0) & 0xff;
    }

    const colorMask = new Uint8Array(Math.max(1, colorTotalBytes));
    let cx = (0x91e10da5 ^ (gridSize << 12) ^ (colorCount << 4)) >>> 0;
    for (let i = 0; i < colorMask.length; i++) {
      cx ^= cx << 13;
      cx ^= cx >>> 17;
      cx ^= cx << 5;
      colorMask[i] = (cx >>> 0) & 0xff;
    }

    return {
      gridSize,
      colorCount,
      palette,
      colorBitsPerCell,
      finderCenters,
      calibrationCells,
      calibrationMap,
      dataCells,
      shapeTotalBytes,
      shapeMaxPayloadBytes,
      colorTotalBytes,
      colorMaxPayloadBytes,
      blockSize,
      blocksPerShapeFrame,
      shapeFramePayloadBytes,
      colorPayloadActive,
      effectiveBytesWithColor: colorPayloadActive
        ? shapeFramePayloadBytes + blockSize
        : shapeFramePayloadBytes,
      shapeMask,
      colorMask,
    };
  }

  function getGlyphSpec(gridSize, colorCount) {
    const g = SUPPORTED_GRID_SIZES.includes(gridSize) ? gridSize : 10;
    const c = SUPPORTED_COLOR_MODES.includes(colorCount) ? colorCount : 0;
    const key = `${g}x${c}`;
    let spec = SPEC_CACHE.get(key);
    if (!spec) {
      spec = buildGlyphSpec(g, c);
      SPEC_CACHE.set(key, spec);
    }
    return spec;
  }

  for (const g of SUPPORTED_GRID_SIZES) {
    for (const c of SUPPORTED_COLOR_MODES) {
      getGlyphSpec(g, c);
    }
  }

  // Generic MSB-first bit-stream packing & unpacking
  function bytesToSymbolsGeneric(bytes, mask, symbolCount, bitsPerSymbol) {
    const out = new Uint16Array(symbolCount);
    const symMask = (1 << bitsPerSymbol) - 1;
    let bitBuf = 0;
    let bitCount = 0;
    let byteIdx = 0;

    for (let s = 0; s < symbolCount; s++) {
      while (bitCount < bitsPerSymbol) {
        const b = byteIdx < bytes.length ? bytes[byteIdx] ^ mask[byteIdx] : 0;
        byteIdx++;
        bitBuf = (bitBuf << 8) | b;
        bitCount += 8;
      }
      bitCount -= bitsPerSymbol;
      out[s] = (bitBuf >>> bitCount) & symMask;
      bitBuf &= (1 << bitCount) - 1;
    }
    return out;
  }

  function symbolsToBytesGeneric(symbols, mask, byteCount, bitsPerSymbol) {
    const out = new Uint8Array(byteCount);
    const symMask = (1 << bitsPerSymbol) - 1;
    let bitBuf = 0;
    let bitCount = 0;
    let byteIdx = 0;

    for (let s = 0; s < symbols.length && byteIdx < byteCount; s++) {
      bitBuf = (bitBuf << bitsPerSymbol) | (symbols[s] & symMask);
      bitCount += bitsPerSymbol;
      while (bitCount >= 8 && byteIdx < byteCount) {
        bitCount -= 8;
        out[byteIdx] = ((bitBuf >>> bitCount) & 0xff) ^ mask[byteIdx];
        byteIdx++;
        bitBuf &= (1 << bitCount) - 1;
      }
    }
    return out;
  }

  /**
   * Build the fixed 10x10 monochrome Meta Frame (Frame 0).
   */
  function buildMetaFrame(meta) {
    const metaSpec = getGlyphSpec(10, 0);
    const raw = new Uint8Array(metaSpec.shapeTotalBytes); // 120 bytes
    const dataModeCode = meta.payloadType === 'file' ? 1 : 0;

    raw[0] = MAGIC_GLYPH_META | (meta.sessionId & 0x0f);
    raw[1] = dataModeCode;
    raw[2] = meta.gridSize;
    raw[3] = meta.colorCount;
    raw[4] = (meta.totalDataFrames >>> 16) & 0xff;
    raw[5] = (meta.totalDataFrames >>> 8) & 0xff;
    raw[6] = meta.totalDataFrames & 0xff;
    raw[7] = (meta.totalBlocks >>> 16) & 0xff;
    raw[8] = (meta.totalBlocks >>> 8) & 0xff;
    raw[9] = meta.totalBlocks & 0xff;
    raw[10] = (meta.totalDataBytes >>> 24) & 0xff;
    raw[11] = (meta.totalDataBytes >>> 16) & 0xff;
    raw[12] = (meta.totalDataBytes >>> 8) & 0xff;
    raw[13] = meta.totalDataBytes & 0xff;
    raw[14] = (meta.blockSize >>> 8) & 0xff;
    raw[15] = meta.blockSize & 0xff;
    raw[16] = (meta.blocksPerShapeFrame >>> 8) & 0xff;
    raw[17] = meta.blocksPerShapeFrame & 0xff;

    const checksum = Protocol.crc16(raw, raw.length - CRC_BYTES);
    raw[raw.length - 2] = (checksum >>> 8) & 0xff;
    raw[raw.length - 1] = checksum & 0xff;

    const glyphIndices = bytesToSymbolsGeneric(raw, metaSpec.shapeMask, metaSpec.dataCells.length, 10);

    return {
      isMeta: true,
      gridSize: 10,
      colorCount: 0,
      sessionId: meta.sessionId,
      glyphIndices,
      colorIndices: null,
    };
  }

  /**
   * Decode 96 10-bit glyph symbols from a 10x10 monochrome frame as a Meta Frame.
   */
  function decodeMetaSymbols(glyphIndices) {
    const metaSpec = getGlyphSpec(10, 0);
    if (!glyphIndices || glyphIndices.length !== metaSpec.dataCells.length) return null;

    const raw = symbolsToBytesGeneric(glyphIndices, metaSpec.shapeMask, metaSpec.shapeTotalBytes, 10);
    if ((raw[0] & MAGIC_MASK) !== MAGIC_GLYPH_META) return null;

    const expectedCrc = (raw[raw.length - 2] << 8) | raw[raw.length - 1];
    const actualCrc = Protocol.crc16(raw, raw.length - CRC_BYTES);
    if (actualCrc !== expectedCrc) return null;

    const sessionId = raw[0] & 0x0f;
    const payloadType = raw[1] === 1 ? 'file' : raw[1] === 0 ? 'text' : null;
    const gridSize = raw[2];
    const colorCount = raw[3];
    if (!payloadType) return null;
    if (!SUPPORTED_GRID_SIZES.includes(gridSize)) return null;
    if (!SUPPORTED_COLOR_MODES.includes(colorCount)) return null;

    const totalDataFrames = (raw[4] << 16) | (raw[5] << 8) | raw[6];
    const totalBlocks = (raw[7] << 16) | (raw[8] << 8) | raw[9];
    const totalDataBytes = ((raw[10] << 24) | (raw[11] << 16) | (raw[12] << 8) | raw[13]) >>> 0;
    const blockSize = (raw[14] << 8) | raw[15];
    const blocksPerShapeFrame = (raw[16] << 8) | raw[17];

    if (totalDataFrames === 0 || totalBlocks === 0 || blockSize === 0 || blocksPerShapeFrame === 0) {
      return null;
    }

    return {
      isMeta: true,
      sessionId,
      payloadType,
      gridSize,
      colorCount,
      totalDataFrames,
      totalBlocks,
      totalDataBytes,
      blockSize,
      blocksPerShapeFrame,
    };
  }

  /**
   * Build a Data Frame (Shape Layer + optional independent Color Layer).
   */
  function buildDataFrame(allBytes, payloadType, sid, totalDataFrames, totalBlocks, dataFrameIdx, spec) {
    const { blockSize, blocksPerShapeFrame, shapeFramePayloadBytes, colorPayloadActive } = spec;

    // 1. Shape Layer carries blocks [dataFrameIdx * M .. dataFrameIdx * M + M - 1]
    const byteStart = dataFrameIdx * shapeFramePayloadBytes;
    const byteEnd = Math.min(allBytes.length, byteStart + shapeFramePayloadBytes);
    const dataLength = Math.max(0, byteEnd - byteStart);

    const shapeRaw = new Uint8Array(spec.shapeTotalBytes);
    const dataModeCode = payloadType === 'file' ? 1 : 0;
    shapeRaw[0] = MAGIC_GLYPH_DATA | (sid & 0x0f);
    shapeRaw[1] = (dataModeCode << 4) | colorModeToCode(spec.colorCount);
    shapeRaw[2] = (dataFrameIdx >>> 16) & 0xff;
    shapeRaw[3] = (dataFrameIdx >>> 8) & 0xff;
    shapeRaw[4] = dataFrameIdx & 0xff;
    shapeRaw[5] = (totalDataFrames >>> 16) & 0xff;
    shapeRaw[6] = (totalDataFrames >>> 8) & 0xff;
    shapeRaw[7] = totalDataFrames & 0xff;
    shapeRaw[8] = (dataLength >>> 8) & 0xff;
    shapeRaw[9] = dataLength & 0xff;
    shapeRaw[10] = 0;

    for (let i = 0; i < dataLength; i++) {
      shapeRaw[SHAPE_HEADER_BYTES + i] = allBytes[byteStart + i];
    }

    const shapeCrc = Protocol.crc16(shapeRaw, shapeRaw.length - CRC_BYTES);
    shapeRaw[shapeRaw.length - 2] = (shapeCrc >>> 8) & 0xff;
    shapeRaw[shapeRaw.length - 1] = shapeCrc & 0xff;

    const glyphIndices = bytesToSymbolsGeneric(
      shapeRaw,
      spec.shapeMask,
      spec.dataCells.length,
      10
    );

    // 2. Color Layer (when colorCount > 0): walks backward from the last block!
    let colorIndices = null;
    if (spec.colorCount > 0) {
      const colorRaw = new Uint8Array(spec.colorTotalBytes);
      if (colorPayloadActive) {
        const extraBlockIdx = (totalBlocks - 1 - (dataFrameIdx % totalBlocks) + totalBlocks) % totalBlocks;
        const bStart = extraBlockIdx * blockSize;
        const bEnd = Math.min(allBytes.length, bStart + blockSize);
        const bLen = Math.max(0, bEnd - bStart);

        colorRaw[0] = (extraBlockIdx >>> 16) & 0xff;
        colorRaw[1] = (extraBlockIdx >>> 8) & 0xff;
        colorRaw[2] = extraBlockIdx & 0xff;
        for (let i = 0; i < bLen; i++) {
          colorRaw[COLOR_HEADER_BYTES + i] = allBytes[bStart + i];
        }
        const colorCrc = Protocol.crc16(colorRaw, colorRaw.length - CRC_BYTES);
        colorRaw[colorRaw.length - 2] = (colorCrc >>> 8) & 0xff;
        colorRaw[colorRaw.length - 1] = colorCrc & 0xff;
      }
      colorIndices = bytesToSymbolsGeneric(
        colorRaw,
        spec.colorMask,
        spec.dataCells.length,
        spec.colorBitsPerCell
      );
    }

    return {
      isMeta: false,
      index: dataFrameIdx,
      total: totalDataFrames,
      gridSize: spec.gridSize,
      colorCount: spec.colorCount,
      sessionId: sid,
      payloadType,
      glyphIndices,
      colorIndices,
    };
  }

  /**
   * Decode Shape Layer glyph indices of a Data Frame into blocks (independent of color!).
   */
  function decodeDataShapeSymbols(glyphIndices, gridSize, colorCount) {
    const spec = getGlyphSpec(gridSize, colorCount);
    if (!glyphIndices || glyphIndices.length !== spec.dataCells.length) return null;

    const raw = symbolsToBytesGeneric(glyphIndices, spec.shapeMask, spec.shapeTotalBytes, 10);
    if ((raw[0] & MAGIC_MASK) !== MAGIC_GLYPH_DATA) return null;

    const sessionId = raw[0] & 0x0f;
    const dataModeCode = (raw[1] >>> 4) & 0x0f;
    const embeddedColorMode = codeToColorMode(raw[1] & 0x0f);
    const payloadType = dataModeCode === 1 ? 'file' : dataModeCode === 0 ? 'text' : null;
    if (!payloadType) return null;
    if (embeddedColorMode !== spec.colorCount) return null;

    const frameIndex = (raw[2] << 16) | (raw[3] << 8) | raw[4];
    const totalDataFrames = (raw[5] << 16) | (raw[6] << 8) | raw[7];
    const dataLength = (raw[8] << 8) | raw[9];

    if (totalDataFrames === 0 || frameIndex >= totalDataFrames) return null;
    if (dataLength > spec.shapeFramePayloadBytes) return null;
    if (frameIndex < totalDataFrames - 1 && dataLength !== spec.shapeFramePayloadBytes) return null;

    const expectedCrc = (raw[raw.length - 2] << 8) | raw[raw.length - 1];
    const actualCrc = Protocol.crc16(raw, raw.length - CRC_BYTES);
    if (actualCrc !== expectedCrc) return null;

    // Split into uniform sub-blocks of size spec.blockSize
    const blocks = [];
    const baseBlockIdx = frameIndex * spec.blocksPerShapeFrame;
    let offset = 0;
    for (let m = 0; m < spec.blocksPerShapeFrame; m++) {
      if (offset >= dataLength) break;
      const chunkEnd = Math.min(dataLength, offset + spec.blockSize);
      blocks.push({
        blockIndex: baseBlockIdx + m,
        bytes: raw.slice(SHAPE_HEADER_BYTES + offset, SHAPE_HEADER_BYTES + chunkEnd),
      });
      offset = chunkEnd;
    }

    return {
      isMeta: false,
      sessionId,
      payloadType,
      gridSize: spec.gridSize,
      colorCount: spec.colorCount,
      frameIndex,
      totalDataFrames,
      dataLength,
      blockSize: spec.blockSize,
      blocksPerShapeFrame: spec.blocksPerShapeFrame,
      blocks,
    };
  }

  /**
   * Decode optional Color Layer symbols into an extra CRC-16 verified block, or null.
   */
  function decodeDataColorSymbols(colorIndices, gridSize, colorCount, totalBlocks, totalDataBytes) {
    const spec = getGlyphSpec(gridSize, colorCount);
    if (!spec.colorPayloadActive || !colorIndices || colorIndices.length !== spec.dataCells.length) {
      return null;
    }

    const raw = symbolsToBytesGeneric(
      colorIndices,
      spec.colorMask,
      spec.colorTotalBytes,
      spec.colorBitsPerCell
    );

    const expectedCrc = (raw[raw.length - 2] << 8) | raw[raw.length - 1];
    const actualCrc = Protocol.crc16(raw, raw.length - CRC_BYTES);
    if (actualCrc !== expectedCrc) return null;

    const blockIndex = (raw[0] << 16) | (raw[1] << 8) | raw[2];
    if (totalBlocks && blockIndex >= totalBlocks) return null;

    // Determine exact byte length of this block (last block may be shorter)
    let len = spec.blockSize;
    if (totalDataBytes !== undefined && totalDataBytes > 0) {
      const start = blockIndex * spec.blockSize;
      if (start >= totalDataBytes) return null;
      len = Math.min(spec.blockSize, totalDataBytes - start);
    }

    return {
      blockIndex,
      bytes: raw.slice(COLOR_HEADER_BYTES, COLOR_HEADER_BYTES + len),
    };
  }

  /**
   * Create a lazy Glyph Stream whose playback sequence begins with the fixed 10x10 Meta Frame
   * followed by data frames 0..totalDataFrames-1 (re-inserting Meta Frame periodically on long streams).
   */
  function createGlyphBytesStream(allBytes, payloadType, opts) {
    const options = opts || {};
    const spec = getGlyphSpec(options.gridSize || 10, options.colorCount || 0);
    const sid = (options.sessionId !== undefined ? options.sessionId : Math.floor(Math.random() * 16)) & 0x0f;

    const totalDataBytes = allBytes.length;
    const totalBlocks = Math.max(1, Math.ceil(totalDataBytes / spec.blockSize));
    const totalDataFrames = Math.max(1, Math.ceil(totalDataBytes / spec.shapeFramePayloadBytes));

    const metaFrame = buildMetaFrame({
      sessionId: sid,
      payloadType,
      gridSize: spec.gridSize,
      colorCount: spec.colorCount,
      totalDataFrames,
      totalBlocks,
      totalDataBytes,
      blockSize: spec.blockSize,
      blocksPerShapeFrame: spec.blocksPerShapeFrame,
    });

    // Playback slots: slot 0 = Meta Frame, slots 1..totalDataFrames = Data Frames
    // For streams > 30 frames, also inject Meta Frame every 25 data frames so late receivers sync fast
    const metaPeriod = totalDataFrames > 30 ? 25 : 0;
    const extraMetas = metaPeriod > 0 ? Math.floor((totalDataFrames - 1) / metaPeriod) : 0;
    const totalPlaySlots = 1 + totalDataFrames + extraMetas;

    function getPlaySlotFrame(slotIndex) {
      if (slotIndex === 0) return metaFrame;
      if (metaPeriod === 0) {
        return buildDataFrame(allBytes, payloadType, sid, totalDataFrames, totalBlocks, slotIndex - 1, spec);
      }
      const groupLen = metaPeriod + 1;
      const offsetInGroup = (slotIndex - 1) % groupLen;
      if (offsetInGroup === metaPeriod) return metaFrame;
      const groupIdx = Math.floor((slotIndex - 1) / groupLen);
      const dataIdx = groupIdx * metaPeriod + offsetInGroup;
      return buildDataFrame(allBytes, payloadType, sid, totalDataFrames, totalBlocks, dataIdx, spec);
    }

    return {
      isGlyphStream: true,
      sessionId: sid,
      payloadType,
      gridSize: spec.gridSize,
      colorCount: spec.colorCount,
      totalBytes: totalDataBytes,
      totalDataFrames,
      totalBlocks,
      totalFrames: totalPlaySlots, // playback loop count for sender UI
      blockSize: spec.blockSize,
      blocksPerShapeFrame: spec.blocksPerShapeFrame,
      getMetaFrame: () => metaFrame,
      getDataFrame: (dataIdx) =>
        buildDataFrame(allBytes, payloadType, sid, totalDataFrames, totalBlocks, dataIdx, spec),
      getFrame: getPlaySlotFrame,
    };
  }

  function createGlyphTextStream(text, opts) {
    const allBytes = new TextEncoder().encode(text);
    return createGlyphBytesStream(allBytes, 'text', opts);
  }

  function createGlyphFileStream(fileBytes, mimeType, fileName, opts) {
    // Reuse Protocol's 0xC0 lossless file envelope format (CRC-32 + mime + filename + raw bytes)
    const encoder = new TextEncoder();
    const mimeStr = (mimeType || 'application/octet-stream').slice(0, 80);
    const nameStr = (fileName || 'image.bin').slice(0, 120);
    const mimeBytes = encoder.encode(mimeStr);
    const nameBytes = encoder.encode(nameStr);
    const checksum32 = Protocol.crc32(fileBytes);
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

    const stream = createGlyphBytesStream(envelope, 'file', opts);
    stream.fileBytesLength = fileBytes.length;
    stream.mimeType = mimeStr;
    stream.fileName = nameStr;
    return stream;
  }

  /**
   * Assemble complete blockMap (0..totalBlocks-1) into text or CRC-32 verified file.
   */
  function assembleBlocksToPayload(blockMap, totalBlocks, payloadType) {
    if (payloadType === 'file') {
      return Protocol.assembleFramesToFile(blockMap, totalBlocks);
    }
    return Protocol.assembleFramesToText(blockMap, totalBlocks);
  }

  /**
   * Render a Glyph Meta/Data Frame onto an HTML5 Canvas.
   * Each glyph is drawn as a crisp 5x5 dot matrix with clear inner cell margin.
   */
  function renderGlyphFrameToCanvas(canvas, frame) {
    const spec = getGlyphSpec(frame.gridSize, frame.colorCount);
    const { gridSize, palette, calibrationCells, dataCells } = spec;
    const totalUnits = gridSize + QUIET_CELLS * 2;
    const ctx = canvas.getContext('2d', { alpha: false });

    const size = Math.min(canvas.width, canvas.height);
    const cellPx = size / totalUnits;
    const boardPx = cellPx * totalUnits;
    const offsetX = (canvas.width - boardPx) * 0.5;
    const offsetY = (canvas.height - boardPx) * 0.5;

    // Pure white background + quiet zone
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    // 1. Draw 4 corner 1x1 black-ring finders (exact 1:1:1 B:W:B inside FINDER_INSET)
    const corners = [
      [0, 0],
      [0, gridSize - 1],
      [gridSize - 1, 0],
      [gridSize - 1, gridSize - 1],
    ];
    for (let i = 0; i < 4; i++) {
      const r = corners[i][0];
      const c = corners[i][1];
      const x0 = offsetX + (c + QUIET_CELLS + FINDER_INSET) * cellPx;
      const y0 = offsetY + (r + QUIET_CELLS + FINDER_INSET) * cellPx;
      const wOuter = cellPx * (1 - FINDER_INSET * 2);
      const bar = wOuter / 3;

      ctx.fillStyle = '#000000';
      ctx.fillRect(x0, y0, wOuter, wOuter);
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(x0 + bar, y0 + bar, bar, bar);
    }

    // 2. Draw Color Calibration Cells (solid ink square inside GLYPH_INSET)
    for (let i = 0; i < calibrationCells.length; i++) {
      const cell = calibrationCells[i];
      const x0 = offsetX + (cell.c + QUIET_CELLS + GLYPH_INSET) * cellPx;
      const y0 = offsetY + (cell.r + QUIET_CELLS + GLYPH_INSET) * cellPx;
      const inner = cellPx * (1 - GLYPH_INSET * 2);
      ctx.fillStyle = palette[cell.color].hex;
      ctx.fillRect(x0, y0, inner, inner);
    }

    // 3. Draw 5x5 Glyph Cells with clear visual margin
    const glyphIndices = frame.glyphIndices;
    const colorIndices = frame.colorIndices;
    const innerSize = cellPx * (1 - GLYPH_INSET * 2);
    const dotSize = innerSize / 5;
    // Slight 0.3px overlap prevents subpixel hairlines between adjacent black dots in same glyph
    const drawDot = dotSize + 0.35;

    for (let i = 0; i < dataCells.length; i++) {
      const { r, c } = dataCells[i];
      const pattern = CODEBOOK[glyphIndices[i] & 1023];
      const colorId = colorIndices ? colorIndices[i] : 0;
      ctx.fillStyle = palette[colorId].hex;

      const gx0 = offsetX + (c + QUIET_CELLS + GLYPH_INSET) * cellPx;
      const gy0 = offsetY + (r + QUIET_CELLS + GLYPH_INSET) * cellPx;

      for (let dr = 0; dr < 5; dr++) {
        const py = gy0 + dr * dotSize;
        const rowShift = dr * 5;
        for (let dc = 0; dc < 5; dc++) {
          if ((pattern >>> (rowShift + dc)) & 1) {
            ctx.fillRect(gx0 + dc * dotSize, py, drawDot, drawDot);
          }
        }
      }
    }
  }

  const api = {
    SUPPORTED_GRID_SIZES,
    SUPPORTED_COLOR_MODES,
    QUIET_CELLS,
    FINDER_INSET,
    GLYPH_INSET,
    CODEBOOK_SIZE,
    MAX_HAMMING_THRESHOLD,
    CODEBOOK,
    POP16,
    INK_MONO,
    INK_4,
    INK_8,
    popcount25,
    transformGlyph5x5,
    isCornerFinder,
    getGlyphSpec,
    buildMetaFrame,
    decodeMetaSymbols,
    decodeDataShapeSymbols,
    decodeDataColorSymbols,
    createGlyphTextStream,
    createGlyphFileStream,
    assembleBlocksToPayload,
    renderGlyphFrameToCanvas,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    root.GomaGlyph = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
