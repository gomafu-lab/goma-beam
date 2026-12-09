/**
 * Goma Beam - "Unknown Script" (Glyph) Computer Vision Decoder
 *
 * Pipeline:
 *  1. Detect 4 corner 1x1 black-ring finders using V = max(R,G,B) + adaptive thresholding.
 *  2. Match quad spacing against candidate glyph grid sizes (5, 8, 10, 12, 16, 20).
 *  3. Solve 8-DOF homography from finder centers to camera pixels.
 *  4. Extract 5x5 dots per cell using min(R,G,B) + per-cell quantile threshold (immune to glare/vignette/ink color).
 *  5. Match each cell against all 1,024 codebook glyphs by Hamming distance; cells with minDist > 6 become erasures.
 *  6. Decode fixed 10x10 Meta Frame (Frame 0) OR Shape Layer Data Frame (CRC-16 verified).
 *  7. When color mode (4/8) is enabled, sample ink-dot RGB + calibration cells; if color confidence is low or
 *     Color Layer CRC fails, gracefully fall back to shape-only decoding without losing progress.
 */
(function (root) {
  'use strict';

  const Vision =
    typeof module !== 'undefined' && module.exports
      ? require('./vision.js')
      : root.GomaVision;

  const Glyph =
    typeof module !== 'undefined' && module.exports
      ? require('./glyph.js')
      : root.GomaGlyph;

  // Each 1x1 corner finder has outer width (1 - 2*FINDER_INSET) = 0.84 cells -> 1:1:1 bar = 0.28 cells
  const FINDER_BAR_IN_CELLS = (1 - 2 * Glyph.FINDER_INSET) / 3; // 0.28
  const GLYPH_INNER_SPAN = 1 - 2 * Glyph.GLYPH_INSET; // 0.72
  const DOT_STEP = GLYPH_INNER_SPAN / 5; // 0.144

  let cachedW = 0;
  let cachedH = 0;
  let valBuf = null;
  let integralBuf = null;
  let darkBuf = null;

  function ensureBuffers(w, h) {
    if (w === cachedW && h === cachedH) return;
    cachedW = w;
    cachedH = h;
    valBuf = new Uint8Array(w * h);
    integralBuf = new Int32Array((w + 1) * (h + 1));
    darkBuf = new Uint8Array(w * h);
  }

  function computeMaxValAndIntegral(rgba, w, h) {
    ensureBuffers(w, h);
    const iw = w + 1;
    integralBuf.fill(0, 0, iw);

    for (let y = 0; y < h; y++) {
      let rowSum = 0;
      const yOff = y * w;
      const iCur = (y + 1) * iw;
      const iPrev = y * iw;
      integralBuf[iCur] = 0;

      for (let x = 0; x < w; x++) {
        const p = (yOff + x) << 2;
        const r = rgba[p];
        const g = rgba[p + 1];
        const b = rgba[p + 2];
        const v = r >= g ? (r >= b ? r : b) : g >= b ? g : b;
        valBuf[yOff + x] = v;
        rowSum += v;
        integralBuf[iCur + x + 1] = integralBuf[iPrev + x + 1] + rowSum;
      }
    }
  }

  function adaptiveBinarize(w, h, ratio, minDiff) {
    const rad = Math.max(8, Math.round(Math.min(w, h) / 13));
    const iw = w + 1;

    for (let y = 0; y < h; y++) {
      const y1 = y - rad < 0 ? 0 : y - rad;
      const y2 = y + rad >= h ? h - 1 : y + rad;
      const r1 = y1 * iw;
      const r2 = (y2 + 1) * iw;
      const yOff = y * w;

      for (let x = 0; x < w; x++) {
        const x1 = x - rad < 0 ? 0 : x - rad;
        const x2 = x + rad >= w ? w - 1 : x + rad;
        const area = (x2 - x1 + 1) * (y2 - y1 + 1);
        const sum =
          integralBuf[r2 + x2 + 1] -
          integralBuf[r1 + x2 + 1] -
          integralBuf[r2 + x1] +
          integralBuf[r1 + x1];
        const mean = sum / area;
        const v = valBuf[yOff + x];
        darkBuf[yOff + x] = v < mean * ratio && mean - v > minDiff ? 1 : 0;
      }
    }
  }

  function check111Ratio(b1, w1, b2, minUnit, maxUnit) {
    const total = b1 + w1 + b2;
    const unit = total / 3;
    if (unit < minUnit || unit > maxUnit) return false;
    const tol = unit * 0.68;
    return (
      Math.abs(b1 - unit) <= tol &&
      Math.abs(w1 - unit) <= tol &&
      Math.abs(b2 - unit) <= tol
    );
  }

  function verifyVerticalAndRefine(cx, startY, hTotal, w, h, minUnit, maxUnit) {
    const ix = Math.round(cx);
    if (ix < 1 || ix >= w - 1 || darkBuf[startY * w + ix] !== 0) return null;

    let yTop = startY;
    while (yTop >= 0 && darkBuf[yTop * w + ix] === 0) yTop--;
    let yBot = startY;
    while (yBot < h && darkBuf[yBot * w + ix] === 0) yBot++;
    if (yTop < 0 || yBot >= h) return null;

    const vw = yBot - yTop - 1;
    let yBTop = yTop;
    while (yBTop >= 0 && darkBuf[yBTop * w + ix] === 1) yBTop--;
    const bUp = yTop - yBTop;
    let yBBot = yBot;
    while (yBBot < h && darkBuf[yBBot * w + ix] === 1) yBBot++;
    const bDown = yBBot - yBot;
    if (yBTop < 0 || yBBot >= h || bUp < 1 || bDown < 1) return null;

    if (!check111Ratio(bUp, vw, bDown, minUnit, maxUnit)) return null;
    const vTotal = bUp + vw + bDown;
    const ratioHV = vTotal / hTotal;
    if (ratioHV < 0.52 || ratioHV > 1.9) return null;

    const vUnit = vTotal / 3;
    const minOuter = Math.max(1, Math.floor(vUnit * 0.25));
    let wUp = 0;
    for (let y = yBTop; y >= 0 && darkBuf[y * w + ix] === 0 && wUp < minOuter; y--) wUp++;
    let wDown = 0;
    for (let y = yBBot; y < h && darkBuf[y * w + ix] === 0 && wDown < minOuter; y++) wDown++;
    if (wUp < minOuter || wDown < minOuter) return null;

    const cy = (yTop + yBot) * 0.5;
    const iy = Math.round(cy);
    if (iy < 1 || iy >= h - 1 || darkBuf[iy * w + ix] !== 0) return null;

    let xLeft = ix;
    while (xLeft >= 0 && darkBuf[iy * w + xLeft] === 0) xLeft--;
    let xRight = ix;
    while (xRight < w && darkBuf[iy * w + xRight] === 0) xRight++;
    if (xLeft < 0 || xRight >= w) return null;

    const hw = xRight - xLeft - 1;
    let xBLeft = xLeft;
    while (xBLeft >= 0 && darkBuf[iy * w + xBLeft] === 1) xBLeft--;
    const bLeft = xLeft - xBLeft;
    let xBRight = xRight;
    while (xBRight < w && darkBuf[iy * w + xBRight] === 1) xBRight++;
    const bRight = xBRight - xRight;
    if (xBLeft < 0 || xBRight >= w) return null;
    if (!check111Ratio(bLeft, hw, bRight, minUnit, maxUnit)) return null;

    const refinedCx = (xLeft + xRight) * 0.5;
    const refinedHTotal = bLeft + hw + bRight;
    const modSize = (refinedHTotal + vTotal) / 6;

    // Solid ring perimeter & white-center check (rejects 5x5 glyph false positives!)
    const ringPts = [
      [0, -1], [1, -1], [1, 0], [1, 1],
      [0, 1], [-1, 1], [-1, 0], [-1, -1],
    ];
    let ringDark = 0;
    for (let i = 0; i < 8; i++) {
      const px = Math.round(refinedCx + ringPts[i][0] * modSize);
      const py = Math.round(cy + ringPts[i][1] * modSize);
      if (px >= 0 && px < w && py >= 0 && py < h && darkBuf[py * w + px] === 1) {
        ringDark++;
      }
    }
    if (ringDark < 7) return null;

    // White center interior must be cleanly bright
    const cOff = Math.max(0.5, modSize * 0.22);
    const centerPts = [
      [0, 0], [-cOff, -cOff], [cOff, -cOff], [-cOff, cOff], [cOff, cOff],
    ];
    let centerWhite = 0;
    for (let i = 0; i < 5; i++) {
      const px = Math.round(refinedCx + centerPts[i][0]);
      const py = Math.round(cy + centerPts[i][1]);
      if (px >= 0 && px < w && py >= 0 && py < h && darkBuf[py * w + px] === 0) {
        centerWhite++;
      }
    }
    if (centerWhite < 4) return null;

    // 4-ray diagonal ring closure check
    const dirs = [[1, 1], [-1, -1], [1, -1], [-1, 1]];
    const rix = Math.round(refinedCx);
    const maxSteps = Math.ceil(modSize * 3.8);
    let diagPass = 0;
    for (let d = 0; d < 4; d++) {
      const dx = dirs[d][0];
      const dy = dirs[d][1];
      let step = 1;
      let wSteps = 0;
      let bSteps = 0;
      let state = 0;
      while (step <= maxSteps) {
        const px = rix + dx * step;
        const py = iy + dy * step;
        if (px < 0 || px >= w || py < 0 || py >= h) break;
        const isDark = darkBuf[py * w + px] === 1;
        if (state === 0) {
          if (!isDark) wSteps++;
          else { state = 1; bSteps = 1; }
        } else if (state === 1) {
          if (isDark) bSteps++;
          else { state = 2; break; }
        }
        step++;
      }
      if (
        state === 2 &&
        wSteps <= modSize * 1.45 &&
        bSteps >= Math.max(1, modSize * 0.3) &&
        bSteps <= modSize * 2.5
      ) {
        diagPass++;
      }
    }
    if (diagPass < 3) return null;

    return { x: refinedCx, y: cy, modSize };
  }

  function detectFinderClusters(w, h) {
    const minDim = Math.min(w, h);
    const minUnit = Math.max(1.6, minDim / 220);
    const maxUnit = minDim / 5.0;
    const rowStep = minDim >= 300 ? 2 : 1;

    const clusters = [];
    const runColor = new Uint8Array(w);
    const runLen = new Int16Array(w);
    const runStart = new Int16Array(w);

    for (let y = 2; y < h - 2; y += rowStep) {
      const yOff = y * w;
      let numRuns = 0;
      let curColor = darkBuf[yOff];
      let startX = 0;

      for (let x = 1; x < w; x++) {
        const c = darkBuf[yOff + x];
        if (c !== curColor) {
          runColor[numRuns] = curColor;
          runLen[numRuns] = x - startX;
          runStart[numRuns] = startX;
          numRuns++;
          curColor = c;
          startX = x;
        }
      }
      runColor[numRuns] = curColor;
      runLen[numRuns] = w - startX;
      runStart[numRuns] = startX;
      numRuns++;

      for (let i = 0; i <= numRuns - 5; i++) {
        if (
          runColor[i] !== 0 ||
          runColor[i + 1] !== 1 ||
          runColor[i + 2] !== 0 ||
          runColor[i + 3] !== 1 ||
          runColor[i + 4] !== 0
        ) {
          continue;
        }

        const b1 = runLen[i + 1];
        const wCenter = runLen[i + 2];
        const b2 = runLen[i + 3];
        if (!check111Ratio(b1, wCenter, b2, minUnit, maxUnit)) continue;

        const hTotal = b1 + wCenter + b2;
        const unit = hTotal / 3;
        const minOuter = Math.max(1, unit * 0.25);
        if (runLen[i] < minOuter || runLen[i + 4] < minOuter) continue;

        const cx = runStart[i + 2] + wCenter * 0.5;
        const candidate = verifyVerticalAndRefine(cx, y, hTotal, w, h, minUnit, maxUnit);
        if (!candidate) continue;

        let merged = false;
        for (let k = 0; k < clusters.length; k++) {
          const cl = clusters[k];
          const mergeRad = Math.max(cl.modSize, candidate.modSize) * 1.4;
          if (
            Math.abs(cl.x - candidate.x) <= mergeRad &&
            Math.abs(cl.y - candidate.y) <= mergeRad
          ) {
            cl.count++;
            cl.sumX += candidate.x;
            cl.sumY += candidate.y;
            cl.sumMod += candidate.modSize;
            cl.x = cl.sumX / cl.count;
            cl.y = cl.sumY / cl.count;
            cl.modSize = cl.sumMod / cl.count;
            merged = true;
            break;
          }
        }

        if (!merged) {
          clusters.push({
            x: candidate.x,
            y: candidate.y,
            modSize: candidate.modSize,
            sumX: candidate.x,
            sumY: candidate.y,
            sumMod: candidate.modSize,
            count: 1,
          });
        }
      }
    }

    clusters.sort((a, b) => b.count - a.count);
    return clusters.slice(0, 14);
  }

  function dist(a, b) {
    return Math.hypot(a.x - b.x, a.y - b.y);
  }

  function cross(o, a, b) {
    return (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  }

  function quadArea(q) {
    return (
      Math.abs(
        q[0].x * q[1].y - q[1].x * q[0].y +
        q[1].x * q[2].y - q[2].x * q[1].y +
        q[2].x * q[3].y - q[3].x * q[2].y +
        q[3].x * q[0].y - q[0].x * q[3].y
      ) * 0.5
    );
  }

  function orderQuadClockwise(pts) {
    let mx = 0, my = 0;
    for (let i = 0; i < 4; i++) { mx += pts[i].x; my += pts[i].y; }
    mx *= 0.25; my *= 0.25;

    const sorted = pts.slice().sort(
      (a, b) => Math.atan2(a.y - my, a.x - mx) - Math.atan2(b.y - my, b.x - mx)
    );
    for (let i = 0; i < 4; i++) {
      if (cross(sorted[i], sorted[(i + 1) % 4], sorted[(i + 2) % 4]) <= 0) return null;
    }

    let tlIdx = 0, bestSum = Infinity;
    for (let i = 0; i < 4; i++) {
      const s = sorted[i].x + sorted[i].y;
      if (s < bestSum) { bestSum = s; tlIdx = i; }
    }
    return [
      sorted[tlIdx],
      sorted[(tlIdx + 1) % 4],
      sorted[(tlIdx + 2) % 4],
      sorted[(tlIdx + 3) % 4],
    ];
  }

  function selectBestGlyphQuads(clusters, allowedSizes, preferredSize) {
    if (clusters.length < 4) return [];
    const n = Math.min(clusters.length, 12);
    const quads = [];

    for (let i = 0; i < n - 3; i++) {
      for (let j = i + 1; j < n - 2; j++) {
        for (let k = j + 1; k < n - 1; k++) {
          for (let l = k + 1; l < n; l++) {
            const raw = [clusters[i], clusters[j], clusters[k], clusters[l]];
            const minMod = Math.min(raw[0].modSize, raw[1].modSize, raw[2].modSize, raw[3].modSize);
            const maxMod = Math.max(raw[0].modSize, raw[1].modSize, raw[2].modSize, raw[3].modSize);
            if (maxMod / minMod > 2.4) continue;

            const ordered = orderQuadClockwise(raw);
            if (!ordered) continue;

            const s0 = dist(ordered[0], ordered[1]);
            const s1 = dist(ordered[1], ordered[2]);
            const s2 = dist(ordered[2], ordered[3]);
            const s3 = dist(ordered[3], ordered[0]);
            if (Math.max(s0, s2) / Math.min(s0, s2) > 2.1) continue;
            if (Math.max(s1, s3) / Math.min(s1, s3) > 2.1) continue;

            const avgMod = (raw[0].modSize + raw[1].modSize + raw[2].modSize + raw[3].modSize) * 0.25;
            const sides = [s0, s1, s2, s3];

            const matched = [];
            for (let gIdx = 0; gIdx < allowedSizes.length; gIdx++) {
              const g = allowedSizes[gIdx];
              const expectedSide = ((g - 1) / FINDER_BAR_IN_CELLS) * avgMod;
              let geomErr = 0;
              let ok = true;
              for (let s = 0; s < 4; s++) {
                const ratio = sides[s] / expectedSide;
                if (ratio < 0.62 || ratio > 1.55) {
                  ok = false;
                  break;
                }
                geomErr += Math.abs(ratio - 1.0);
              }
              if (ok) matched.push({ gridSize: g, geomErr });
            }
            if (matched.length === 0) continue;

            matched.sort((a, b) => {
              const ab = preferredSize === a.gridSize ? -0.15 : 0;
              const bb = preferredSize === b.gridSize ? -0.15 : 0;
              return a.geomErr + ab - (b.geomErr + bb);
            });

            // Cap per-corner vote contribution so exact outer corner geometry dominates
            const votes =
              Math.min(raw[0].count, 10) +
              Math.min(raw[1].count, 10) +
              Math.min(raw[2].count, 10) +
              Math.min(raw[3].count, 10);
            const modSpread = (maxMod - minMod) / avgMod;
            const oppErr =
              Math.abs(s0 - s2) / Math.max(1, s0 + s2) +
              Math.abs(s1 - s3) / Math.max(1, s1 + s3);
            const areaBonus = Math.sqrt(quadArea(ordered)) * 0.08;
            const score =
              votes * 0.8 +
              areaBonus -
              matched[0].geomErr * 28.0 -
              oppErr * 25.0 -
              modSpread * 12.0;
            quads.push({
              corners: ordered,
              candidateGridSizes: matched.map((m) => m.gridSize),
              score,
            });
          }
        }
      }
    }

    quads.sort((a, b) => b.score - a.score);
    return quads.slice(0, 6);
  }

  function medianOfArray(arr) {
    const copy = arr.slice().sort((a, b) => a - b);
    const mid = copy.length >> 1;
    return copy.length & 1 ? copy[mid] : (copy[mid - 1] + copy[mid]) * 0.5;
  }

  function sampleRGBAt(rgba, w, h, H, gx, gy) {
    const denom = H[6] * gx + H[7] * gy + 1.0;
    let px = Math.round((H[0] * gx + H[1] * gy + H[2]) / denom);
    let py = Math.round((H[3] * gx + H[4] * gy + H[5]) / denom);
    if (px < 0) px = 0; else if (px >= w) px = w - 1;
    if (py < 0) py = 0; else if (py >= h) py = h - 1;
    const idx = (py * w + px) << 2;
    return [rgba[idx], rgba[idx + 1], rgba[idx + 2]];
  }

  function sampleMinChannelDot(rgba, w, h, H, gx, gy) {
    // Sample 3 micro-points (center + 2 tiny offsets) and take median min(R,G,B)
    const eps = DOT_STEP * 0.18;
    const pts = [
      [gx, gy],
      [gx - eps, gy - eps],
      [gx + eps, gy + eps],
    ];
    let v0, v1, v2;
    for (let i = 0; i < 3; i++) {
      const denom = H[6] * pts[i][0] + H[7] * pts[i][1] + 1.0;
      let px = Math.round((H[0] * pts[i][0] + H[1] * pts[i][1] + H[2]) / denom);
      let py = Math.round((H[3] * pts[i][0] + H[4] * pts[i][1] + H[5]) / denom);
      if (px < 0) px = 0; else if (px >= w) px = w - 1;
      if (py < 0) py = 0; else if (py >= h) py = h - 1;
      const idx = (py * w + px) << 2;
      const r = rgba[idx], g = rgba[idx + 1], b = rgba[idx + 2];
      const mn = r <= g ? (r <= b ? r : b) : (g <= b ? g : b);
      if (i === 0) v0 = mn;
      else if (i === 1) v1 = mn;
      else v2 = mn;
    }
    // Median of 3
    if (v0 > v1) { const t = v0; v0 = v1; v1 = t; }
    if (v1 > v2) { const t = v1; v1 = v2; v2 = t; }
    if (v0 > v1) return v0;
    return v1;
  }

  /**
   * Extract a 25-bit binary pattern from cell (c, r) using per-cell quantile thresholding.
   * Returns { bits25, valid } where valid=false if cell contrast is completely flat.
   */
  function extractCellBits25(rgba, w, h, H, c, r) {
    const vals = new Uint8Array(25);
    const sorted = new Uint8Array(25);
    const xBase = c + Glyph.GLYPH_INSET;
    const yBase = r + Glyph.GLYPH_INSET;

    for (let dr = 0; dr < 5; dr++) {
      const gy = yBase + (dr + 0.5) * DOT_STEP;
      const rowOff = dr * 5;
      for (let dc = 0; dc < 5; dc++) {
        const gx = xBase + (dc + 0.5) * DOT_STEP;
        const v = sampleMinChannelDot(rgba, w, h, H, gx, gy);
        vals[rowOff + dc] = v;
        sorted[rowOff + dc] = v;
      }
    }

    sorted.sort();
    // Every codebook glyph has 9..16 ink dots and 9..16 paper dots -> sorted[5] is ink, sorted[19] is paper
    const contrast = sorted[19] - sorted[5];
    if (contrast < 16) {
      return { bits25: 0, valid: false };
    }
    const thresh = (sorted[5] + sorted[19]) * 0.5;
    let bits25 = 0;
    for (let k = 0; k < 25; k++) {
      if (vals[k] < thresh) bits25 |= 1 << k;
    }
    return { bits25, valid: true };
  }

  /**
   * Template-match a 25-bit pattern against all 1,024 codebook glyphs.
   */
  function matchGlyphCodebook(bits25) {
    const codebook = Glyph.CODEBOOK;
    const pop16 = Glyph.POP16;
    let bestIdx = 0;
    let minDist = 26;

    for (let i = 0; i < 1024; i++) {
      const diff = bits25 ^ codebook[i];
      const d = pop16[diff & 0xffff] + pop16[(diff >>> 16) & 0x1ff];
      if (d < minDist) {
        minDist = d;
        bestIdx = i;
        if (d === 0) break;
      }
    }

    return { index: bestIdx, dist: minDist };
  }

  function rotateCoord(gridSize, r, c, rot) {
    const max = gridSize - 1;
    if (rot === 0) return [r, c];
    if (rot === 1) return [c, max - r];
    if (rot === 2) return [max - r, max - c];
    return [max - c, r];
  }

  // Inverse 5x5 dot rotation when mapping physical camera cell -> logical upright glyph
  function unrotateBits25(bits25, rot) {
    if (rot === 0) return bits25;
    // rot=1 maps logical(r,c)->phys(c, max-r) (90 CW), so inverse is 270 CW (mode 3)
    if (rot === 1) return Glyph.transformGlyph5x5(bits25, 3);
    if (rot === 2) return Glyph.transformGlyph5x5(bits25, 2);
    return Glyph.transformGlyph5x5(bits25, 1);
  }

  function sampleSolidCellRGB(rgba, w, h, H, c, r) {
    const offsets = [
      [0.5, 0.5],
      [0.36, 0.36],
      [0.64, 0.36],
      [0.36, 0.64],
      [0.64, 0.64],
    ];
    const rs = [], gs = [], bs = [];
    for (let i = 0; i < offsets.length; i++) {
      const rgb = sampleRGBAt(rgba, w, h, H, c + offsets[i][0], r + offsets[i][1]);
      rs.push(rgb[0]); gs.push(rgb[1]); bs.push(rgb[2]);
    }
    return [medianOfArray(rs), medianOfArray(gs), medianOfArray(bs)];
  }

  /**
   * Sample ink-only RGB of a glyph cell using its matched 25-bit dot mask (excludes white paper!).
   */
  function sampleGlyphInkRGB(rgba, w, h, H, c, r, physBits25) {
    const xBase = c + Glyph.GLYPH_INSET;
    const yBase = r + Glyph.GLYPH_INSET;
    const rs = [], gs = [], bs = [];

    for (let dr = 0; dr < 5; dr++) {
      const gy = yBase + (dr + 0.5) * DOT_STEP;
      const rowOff = dr * 5;
      for (let dc = 0; dc < 5; dc++) {
        if ((physBits25 >>> (rowOff + dc)) & 1) {
          const gx = xBase + (dc + 0.5) * DOT_STEP;
          const rgb = sampleRGBAt(rgba, w, h, H, gx, gy);
          rs.push(rgb[0]); gs.push(rgb[1]); bs.push(rgb[2]);
        }
      }
    }

    if (rs.length === 0) return [16, 16, 16];
    return [medianOfArray(rs), medianOfArray(gs), medianOfArray(bs)];
  }

  function distSqRGB(a, b) {
    const dr = a[0] - b[0];
    const dg = a[1] - b[1];
    const db = a[2] - b[2];
    return dr * dr + dg * dg + db * db;
  }

  /**
   * Attempt to decode the additive Color Layer; returns { block, fallback, confidence }.
   */
  function decodeColorLayer(rgba, w, h, H, spec, rot, glyphIndices, totalBlocks, totalDataBytes) {
    if (!spec.colorPayloadActive) {
      return { block: null, fallback: false, confidence: 1 };
    }

    const K = spec.colorCount;
    const calBuckets = new Array(K);
    for (let k = 0; k < K; k++) calBuckets[k] = [];

    for (let i = 0; i < spec.calibrationCells.length; i++) {
      const cell = spec.calibrationCells[i];
      const [gr, gc] = rotateCoord(spec.gridSize, cell.r, cell.c, rot);
      calBuckets[cell.color].push(sampleSolidCellRGB(rgba, w, h, H, gc, gr));
    }

    const protos = new Array(K);
    let minR = 255, maxR = 0, minG = 255, maxG = 0, minB = 255, maxB = 0;
    for (let k = 0; k < K; k++) {
      const b = calBuckets[k];
      const r = medianOfArray(b.map((x) => x[0]));
      const g = medianOfArray(b.map((x) => x[1]));
      const bl = medianOfArray(b.map((x) => x[2]));
      protos[k] = [r, g, bl];
      if (r < minR) minR = r; if (r > maxR) maxR = r;
      if (g < minG) minG = g; if (g > maxG) maxG = g;
      if (bl < minB) minB = bl; if (bl > maxB) maxB = bl;
    }

    // Color prototype separation confidence check
    let minSepSq = Infinity;
    for (let a = 0; a < K; a++) {
      for (let b = a + 1; b < K; b++) {
        const d = distSqRGB(protos[a], protos[b]);
        if (d < minSepSq) minSepSq = d;
      }
    }
    if (minSepSq < 784) { // < 28 RGB units apart -> colors unreliable, fallback cleanly to shape-only!
      return { block: null, fallback: true, confidence: 0 };
    }

    // Sample ink-only RGB for each data glyph
    const n = spec.dataCells.length;
    const inkSamples = new Array(n);
    for (let i = 0; i < n; i++) {
      const [gr, gc] = rotateCoord(spec.gridSize, spec.dataCells[i].r, spec.dataCells[i].c, rot);
      const logicalPattern = Glyph.CODEBOOK[glyphIndices[i] & 1023];
      const physPattern = rot === 0 ? logicalPattern : Glyph.transformGlyph5x5(logicalPattern, rot);
      inkSamples[i] = sampleGlyphInkRGB(rgba, w, h, H, gc, gr, physPattern);
    }

    // Helper to classify against prototypes and attempt CRC-16 decode
    function tryClassify(samples, refs) {
      const colorIndices = new Uint16Array(n);
      let ratioSum = 0;
      for (let i = 0; i < n; i++) {
        const s = samples[i];
        let bestK = 0, bestD = Infinity, secondD = Infinity;
        for (let k = 0; k < K; k++) {
          const d = distSqRGB(s, refs[k]);
          if (d < bestD) {
            secondD = bestD;
            bestD = d;
            bestK = k;
          } else if (d < secondD) {
            secondD = d;
          }
        }
        colorIndices[i] = bestK;
        ratioSum += secondD > 0 ? bestD / secondD : 1;
      }
      const confidence = Math.max(0, 1 - ratioSum / n);
      const block = Glyph.decodeDataColorSymbols(
        colorIndices,
        spec.gridSize,
        spec.colorCount,
        totalBlocks,
        totalDataBytes
      );
      return { block, confidence };
    }

    // Attempt 1: Raw RGB calibration prototypes
    const att1 = tryClassify(inkSamples, protos);
    if (att1.block) return { block: att1.block, fallback: false, confidence: att1.confidence };

    // Attempt 2: Per-channel min-max normalized RGB (cancels glare/white-balance cast)
    const spanR = Math.max(20, maxR - minR);
    const spanG = Math.max(20, maxG - minG);
    const spanB = Math.max(20, maxB - minB);
    const norm = (rgb) => [
      ((rgb[0] - minR) / spanR) * 255,
      ((rgb[1] - minG) / spanG) * 255,
      ((rgb[2] - minB) / spanB) * 255,
    ];
    const att2 = tryClassify(inkSamples.map(norm), protos.map(norm));
    if (att2.block) return { block: att2.block, fallback: false, confidence: att2.confidence };

    return { block: null, fallback: true, confidence: Math.max(att1.confidence, att2.confidence) };
  }

  function decodeGlyphBoard(rgba, w, h, H, gridSize, options) {
    const opts = options || {};
    const lockedMeta = opts.lockedMeta || null;

    // Extract raw 25-bit pattern for every non-finder cell ONCE
    const rawCells = new Array(gridSize * gridSize);
    for (let r = 0; r < gridSize; r++) {
      for (let c = 0; c < gridSize; c++) {
        if (Glyph.isCornerFinder(gridSize, r, c)) continue;
        rawCells[r * gridSize + c] = extractCellBits25(rgba, w, h, H, c, r);
      }
    }

    // Determine which color specs to test for this gridSize
    const colorCandidates = [];
    if (lockedMeta && lockedMeta.gridSize === gridSize) {
      colorCandidates.push(lockedMeta.colorCount);
    }
    if (gridSize === 10 && !colorCandidates.includes(0)) {
      colorCandidates.push(0); // Meta Frame is ALWAYS 10x10 monochrome!
    }
    for (const c of Glyph.SUPPORTED_COLOR_MODES) {
      if (!colorCandidates.includes(c)) colorCandidates.push(c);
    }

    const rotOrder = [0, 1, 2, 3];
    if (opts.hintRotation >= 1 && opts.hintRotation <= 3) {
      rotOrder.splice(rotOrder.indexOf(opts.hintRotation), 1);
      rotOrder.unshift(opts.hintRotation);
    }

    let bestErasureCount = Infinity;

    for (let cIdx = 0; cIdx < colorCandidates.length; cIdx++) {
      const colorCount = colorCandidates[cIdx];
      const spec = Glyph.getGlyphSpec(gridSize, colorCount);

      for (let rIdx = 0; rIdx < rotOrder.length; rIdx++) {
        const rot = rotOrder[rIdx];
        const glyphIndices = new Uint16Array(spec.dataCells.length);
        let erasures = 0;

        for (let i = 0; i < spec.dataCells.length; i++) {
          const [gr, gc] = rotateCoord(gridSize, spec.dataCells[i].r, spec.dataCells[i].c, rot);
          const cell = rawCells[gr * gridSize + gc];
          if (!cell || !cell.valid) {
            erasures++;
            continue;
          }
          const bits = unrotateBits25(cell.bits25, rot);
          const match = matchGlyphCodebook(bits);
          if (match.dist > Glyph.MAX_HAMMING_THRESHOLD) {
            erasures++;
          } else {
            glyphIndices[i] = match.index;
          }
        }

        if (erasures < bestErasureCount) bestErasureCount = erasures;
        if (erasures > 0) continue; // Unreadable cell(s) -> rely on loop re-transmission

        // 1. Check fixed 10x10 monochrome Meta Frame first
        if (gridSize === 10 && colorCount === 0) {
          const meta = Glyph.decodeMetaSymbols(glyphIndices);
          if (meta) {
            return {
              meta,
              shapeFrame: null,
              colorBlock: null,
              colorFallback: false,
              erasureCount: 0,
              rotation: rot,
            };
          }
        }

        // 2. Check Data Frame Shape Layer (independent of color!)
        const shapeFrame = Glyph.decodeDataShapeSymbols(glyphIndices, gridSize, colorCount);
        if (shapeFrame) {
          let colorBlock = null;
          let colorFallback = false;
          if (colorCount > 0 && spec.colorPayloadActive) {
            const totalBlocks = lockedMeta ? lockedMeta.totalBlocks : undefined;
            const totalDataBytes = lockedMeta ? lockedMeta.totalDataBytes : undefined;
            const colorRes = decodeColorLayer(
              rgba,
              w,
              h,
              H,
              spec,
              rot,
              glyphIndices,
              totalBlocks,
              totalDataBytes
            );
            colorBlock = colorRes.block;
            colorFallback = colorRes.fallback;
          }
          return {
            meta: null,
            shapeFrame,
            colorBlock,
            colorFallback,
            erasureCount: 0,
            rotation: rot,
          };
        }
      }
    }

    return {
      meta: null,
      shapeFrame: null,
      colorBlock: null,
      colorFallback: false,
      erasureCount: bestErasureCount === Infinity ? 0 : bestErasureCount,
      rotation: null,
    };
  }

  /**
   * Analyze a camera RGBA frame for Unknown Script (Glyph) mode.
   * options:
   *   - manualGridSize: number | null (5, 8, 10, 12, 16, 20 or null for auto)
   *   - lockedMeta: decoded Meta Frame object | null
   *   - hintRotation: 0..3 | null
   */
  function analyzeGlyphImageRGBA(rgba, width, height, options) {
    const opts = options || {};
    computeMaxValAndIntegral(rgba, width, height);

    // Determine allowed grid sizes to test against detected finder quads
    const allowedSet = new Set();
    if (opts.manualGridSize) {
      allowedSet.add(opts.manualGridSize);
      allowedSet.add(10); // Still allow 10x10 Meta Frame if present
    } else if (opts.lockedMeta) {
      allowedSet.add(opts.lockedMeta.gridSize);
      allowedSet.add(10);
    } else {
      // Auto mode: prioritize 10x10 (Meta Frame + default) and allow all supported sizes
      for (const g of Glyph.SUPPORTED_GRID_SIZES) allowedSet.add(g);
    }
    const allowedSizes = Array.from(allowedSet);
    const preferredSize = opts.manualGridSize || (opts.lockedMeta ? opts.lockedMeta.gridSize : 10);

    const passes = [
      { ratio: 0.78, minDiff: 14 },
      { ratio: 0.86, minDiff: 8 },
    ];

    let bestDetected = null;
    let bestErasures = 0;

    for (let p = 0; p < passes.length; p++) {
      adaptiveBinarize(width, height, passes[p].ratio, passes[p].minDiff);
      const clusters = detectFinderClusters(width, height);
      const quads = selectBestGlyphQuads(clusters, allowedSizes, preferredSize);
      if (quads.length === 0) continue;

      for (let q = 0; q < quads.length; q++) {
        const quad = quads[q];
        const corners = quad.corners;

        for (let gIdx = 0; gIdx < quad.candidateGridSizes.length; gIdx++) {
          const gridSize = quad.candidateGridSizes[gIdx];
          const spec = Glyph.getGlyphSpec(gridSize, 0);
          const H = Vision.solveHomography(spec.finderCenters, corners);
          if (!H) continue;

          const boardCorners = [
            Vision.projectPoint(H, 0, 0),
            Vision.projectPoint(H, gridSize, 0),
            Vision.projectPoint(H, gridSize, gridSize),
            Vision.projectPoint(H, 0, gridSize),
          ];

          let inBounds = true;
          for (let b = 0; b < 4; b++) {
            if (
              boardCorners[b].x < -width * 0.12 ||
              boardCorners[b].x > width * 1.12 ||
              boardCorners[b].y < -height * 0.12 ||
              boardCorners[b].y > height * 1.12
            ) {
              inBounds = false;
              break;
            }
          }
          if (!inBounds) continue;

          const decoded = decodeGlyphBoard(rgba, width, height, H, gridSize, opts);

          if (!bestDetected) {
            bestDetected = { corners, boardCorners, gridSize };
            bestErasures = decoded.erasureCount;
          } else if (decoded.erasureCount < bestErasures) {
            bestErasures = decoded.erasureCount;
          }

          if (decoded.meta || decoded.shapeFrame) {
            return {
              detected: true,
              corners,
              boardCorners,
              gridSize,
              meta: decoded.meta,
              shapeFrame: decoded.shapeFrame,
              colorBlock: decoded.colorBlock,
              colorFallback: decoded.colorFallback,
              erasureCount: 0,
              rotation: decoded.rotation,
            };
          }
        }
      }

      if (bestDetected) break;
    }

    if (bestDetected) {
      return {
        detected: true,
        corners: bestDetected.corners,
        boardCorners: bestDetected.boardCorners,
        gridSize: bestDetected.gridSize,
        meta: null,
        shapeFrame: null,
        colorBlock: null,
        colorFallback: false,
        erasureCount: bestErasures,
        rotation: null,
      };
    }

    return {
      detected: false,
      corners: null,
      boardCorners: null,
      gridSize: null,
      meta: null,
      shapeFrame: null,
      colorBlock: null,
      colorFallback: false,
      erasureCount: 0,
      rotation: null,
    };
  }

  const api = {
    analyzeGlyphImageRGBA,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    root.GomaGlyphVision = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
