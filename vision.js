/**
 * Goma Beam - Computer Vision Decoder (Finder Detection, Homography, Color Calibration)
 *
 * Pipeline per frame (downsampled to ~360-400px for mobile performance):
 *  1. Compute V(x,y) = max(R,G,B) so all 4 RGBW data colors are bright and only black finder rings are dark.
 *  2. Integral image -> adaptive local thresholding.
 *  3. Horizontal + vertical + diagonal 1:1:1 (B:W:B) scanline detection for 3x3 finder rings.
 *  4. Cluster finder centers and select the best geometrically valid 4-corner quad (13-module spacing).
 *  5. Solve 8-DOF projective homography from finder centers to camera pixels.
 *  6. Sample 5-point median RGB inside each calibration & data cell.
 *  7. Classify 176 data cells using live per-frame calibration (median, IDW local, chroma-luma) + CRC-16 check.
 */
(function (root) {
  'use strict';

  const Protocol =
    typeof module !== 'undefined' && module.exports
      ? require('./protocol.js')
      : root.GomaProtocol;

  // Reusable buffers to avoid GC pressure on mobile Chrome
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

  function computeValueAndIntegral(rgba, w, h) {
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
    const rad = Math.max(8, Math.round(Math.min(w, h) / 11));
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
    if (ix < 1 || ix >= w - 1) return null;
    if (darkBuf[startY * w + ix] !== 0) return null;

    // White center vertically
    let yTop = startY;
    while (yTop >= 0 && darkBuf[yTop * w + ix] === 0) yTop--;
    let yBot = startY;
    while (yBot < h && darkBuf[yBot * w + ix] === 0) yBot++;
    if (yTop < 0 || yBot >= h) return null;

    const vw = yBot - yTop - 1;

    // Top black bar
    let yBTop = yTop;
    while (yBTop >= 0 && darkBuf[yBTop * w + ix] === 1) yBTop--;
    const bUp = yTop - yBTop;
    if (yBTop < 0 || bUp < 1) return null;

    // Bottom black bar
    let yBBot = yBot;
    while (yBBot < h && darkBuf[yBBot * w + ix] === 1) yBBot++;
    const bDown = yBBot - yBot;
    if (yBBot >= h || bDown < 1) return null;

    if (!check111Ratio(bUp, vw, bDown, minUnit, maxUnit)) return null;

    const vTotal = bUp + vw + bDown;
    const ratioHV = vTotal / hTotal;
    if (ratioHV < 0.52 || ratioHV > 1.9) return null;

    // Check outer white margin above and below
    const vUnit = vTotal / 3;
    const minOuter = Math.max(1, Math.floor(vUnit * 0.3));
    let wUp = 0;
    for (let y = yBTop; y >= 0 && darkBuf[y * w + ix] === 0 && wUp < minOuter; y--) wUp++;
    let wDown = 0;
    for (let y = yBBot; y < h && darkBuf[y * w + ix] === 0 && wDown < minOuter; y++) wDown++;
    if (wUp < minOuter || wDown < minOuter) return null;

    const cy = (yTop + yBot) * 0.5;
    const iy = Math.round(cy);
    if (iy < 1 || iy >= h - 1 || darkBuf[iy * w + ix] !== 0) return null;

    // Refine horizontal center at iy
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

    // Diagonal cross-check in all 4 diagonal directions to confirm closed black square ring
    const dirs = [
      [1, 1],
      [-1, -1],
      [1, -1],
      [-1, 1],
    ];
    const rix = Math.round(refinedCx);
    const maxSteps = Math.ceil(modSize * 3.8);
    let diagPass = 0;
    for (let d = 0; d < 4; d++) {
      const dx = dirs[d][0];
      const dy = dirs[d][1];
      let step = 1;
      let wSteps = 0;
      let bSteps = 0;
      let state = 0; // 0: white center, 1: black ring, 2: emerged to outer white
      while (step <= maxSteps) {
        const px = rix + dx * step;
        const py = iy + dy * step;
        if (px < 0 || px >= w || py < 0 || py >= h) break;
        const isDark = darkBuf[py * w + px] === 1;
        if (state === 0) {
          if (!isDark) {
            wSteps++;
          } else {
            state = 1;
            bSteps = 1;
          }
        } else if (state === 1) {
          if (isDark) {
            bSteps++;
          } else {
            state = 2;
            break;
          }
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

    return {
      x: refinedCx,
      y: cy,
      modSize,
    };
  }

  function detectFinderClusters(w, h) {
    const minDim = Math.min(w, h);
    const minUnit = Math.max(2.0, minDim / 140);
    const maxUnit = minDim / 5.5;
    const rowStep = minDim >= 240 ? 2 : 1;

    const clusters = [];

    // Reusable per-row run arrays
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

      // Look for White(0) - Black(1) - White(0) - Black(1) - White(0)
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
        const minOuter = Math.max(1, unit * 0.3);
        if (runLen[i] < minOuter || runLen[i + 4] < minOuter) continue;

        const cx = runStart[i + 2] + wCenter * 0.5;
        const candidate = verifyVerticalAndRefine(cx, y, hTotal, w, h, minUnit, maxUnit);
        if (!candidate) continue;

        // Merge into existing cluster if close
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

    // Filter out weak 1-hit noise if we have stronger candidates
    clusters.sort((a, b) => b.count - a.count);
    return clusters.slice(0, 12);
  }

  function dist(a, b) {
    const dx = a.x - b.x;
    const dy = a.y - b.y;
    return Math.sqrt(dx * dx + dy * dy);
  }

  function cross(o, a, b) {
    return (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  }

  /**
   * Order 4 points clockwise in screen coordinates (y-down) starting at top-leftmost.
   */
  function orderQuadClockwise(pts) {
    let mx = 0;
    let my = 0;
    for (let i = 0; i < 4; i++) {
      mx += pts[i].x;
      my += pts[i].y;
    }
    mx *= 0.25;
    my *= 0.25;

    // Sort by angle in screen coords (y-down): atan2 increasing goes clockwise (TR -> BR -> BL -> TL)
    const sorted = pts.slice().sort(
      (a, b) => Math.atan2(a.y - my, a.x - mx) - Math.atan2(b.y - my, b.x - mx)
    );

    // Ensure strict convexity (all cross products positive in y-down clockwise order)
    for (let i = 0; i < 4; i++) {
      const o = sorted[i];
      const a = sorted[(i + 1) % 4];
      const b = sorted[(i + 2) % 4];
      if (cross(o, a, b) <= 0) return null;
    }

    // Rotate so index 0 is closest to top-left (minimum x + y)
    let tlIdx = 0;
    let bestSum = Infinity;
    for (let i = 0; i < 4; i++) {
      const s = sorted[i].x + sorted[i].y;
      if (s < bestSum) {
        bestSum = s;
        tlIdx = i;
      }
    }

    return [
      sorted[tlIdx],
      sorted[(tlIdx + 1) % 4],
      sorted[(tlIdx + 2) % 4],
      sorted[(tlIdx + 3) % 4],
    ];
  }

  function selectBestQuads(clusters) {
    if (clusters.length < 4) return [];
    const n = Math.min(clusters.length, 10);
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
            const avgMod = (raw[0].modSize + raw[1].modSize + raw[2].modSize + raw[3].modSize) * 0.25;

            // Finder centers are 13.0 modules apart (1.5 to 14.5)
            const expectedSide = 13.0 * avgMod;
            const sides = [s0, s1, s2, s3];
            let geomErr = 0;
            let valid = true;
            for (let s = 0; s < 4; s++) {
              const ratio = sides[s] / expectedSide;
              if (ratio < 0.55 || ratio > 1.75) {
                valid = false;
                break;
              }
              geomErr += Math.abs(ratio - 1.0);
            }
            if (!valid) continue;

            // Opposite sides shouldn't diverge too wildly
            if (Math.max(s0, s2) / Math.min(s0, s2) > 2.1) continue;
            if (Math.max(s1, s3) / Math.min(s1, s3) > 2.1) continue;

            const votes = raw[0].count + raw[1].count + raw[2].count + raw[3].count;
            const modSpread = (maxMod - minMod) / avgMod;
            const score = votes * 2.0 - geomErr * 10.0 - modSpread * 6.0;

            quads.push({ corners: ordered, score, avgMod });
          }
        }
      }
    }

    quads.sort((a, b) => b.score - a.score);
    return quads.slice(0, 3);
  }

  /**
   * Solve 3x3 projective homography H mapping 4 src points -> 4 dst points.
   * Returns Float64Array(9) with H[8] = 1, or null if singular.
   */
  function solveHomography(src, dst) {
    // 8x9 augmented matrix for Ah = b
    const A = [];
    for (let i = 0; i < 4; i++) {
      const sx = src[i].x;
      const sy = src[i].y;
      const dx = dst[i].x;
      const dy = dst[i].y;
      A.push([sx, sy, 1, 0, 0, 0, -dx * sx, -dx * sy, dx]);
      A.push([0, 0, 0, sx, sy, 1, -dy * sx, -dy * sy, dy]);
    }

    // Gaussian elimination with partial pivoting
    for (let col = 0; col < 8; col++) {
      let pivotRow = col;
      let maxVal = Math.abs(A[col][col]);
      for (let row = col + 1; row < 8; row++) {
        const v = Math.abs(A[row][col]);
        if (v > maxVal) {
          maxVal = v;
          pivotRow = row;
        }
      }
      if (maxVal < 1e-10) return null;

      if (pivotRow !== col) {
        const tmp = A[col];
        A[col] = A[pivotRow];
        A[pivotRow] = tmp;
      }

      const pivot = A[col][col];
      for (let j = col; j <= 8; j++) A[col][j] /= pivot;

      for (let row = 0; row < 8; row++) {
        if (row === col) continue;
        const factor = A[row][col];
        if (factor === 0) continue;
        for (let j = col; j <= 8; j++) {
          A[row][j] -= factor * A[col][j];
        }
      }
    }

    const H = new Float64Array(9);
    for (let i = 0; i < 8; i++) H[i] = A[i][8];
    H[8] = 1.0;
    return H;
  }

  function projectPoint(H, gx, gy) {
    const denom = H[6] * gx + H[7] * gy + 1.0;
    return {
      x: (H[0] * gx + H[1] * gy + H[2]) / denom,
      y: (H[3] * gx + H[4] * gy + H[5]) / denom,
    };
  }

  function median5(a, b, c, d, e) {
    // Fast sorting network for 5 elements -> return middle element
    let t;
    if (a > b) { t = a; a = b; b = t; }
    if (c > d) { t = c; c = d; d = t; }
    if (a > c) { t = a; a = c; c = t; t = b; b = d; d = t; }
    if (b > e) { t = b; b = e; e = t; }
    if (b > c) {
      if (c > e) return c;
      return b < e ? b : e;
    } else {
      if (b > d) return b;
      return c < d ? c : d;
    }
  }

  function median4(a, b, c, d) {
    let t;
    if (a > b) { t = a; a = b; b = t; }
    if (c > d) { t = c; c = d; d = t; }
    const low = a > c ? a : c;
    const high = b < d ? b : d;
    return (low + high) * 0.5;
  }

  /**
   * Sample 5 points inside the inner 32% of grid cell (c, r) and return channel-wise median [r, g, b].
   */
  const SAMPLE_OFFSETS = [
    [0.5, 0.5],
    [0.36, 0.36],
    [0.64, 0.36],
    [0.36, 0.64],
    [0.64, 0.64],
  ];

  function sampleCellRGB(rgba, w, h, H, c, r) {
    const rs = [0, 0, 0, 0, 0];
    const gs = [0, 0, 0, 0, 0];
    const bs = [0, 0, 0, 0, 0];

    for (let i = 0; i < 5; i++) {
      const gx = c + SAMPLE_OFFSETS[i][0];
      const gy = r + SAMPLE_OFFSETS[i][1];
      const denom = H[6] * gx + H[7] * gy + 1.0;
      let px = Math.round((H[0] * gx + H[1] * gy + H[2]) / denom);
      let py = Math.round((H[3] * gx + H[4] * gy + H[5]) / denom);
      if (px < 0) px = 0;
      else if (px >= w) px = w - 1;
      if (py < 0) py = 0;
      else if (py >= h) py = h - 1;

      const idx = (py * w + px) << 2;
      rs[i] = rgba[idx];
      gs[i] = rgba[idx + 1];
      bs[i] = rgba[idx + 2];
    }

    return [
      median5(rs[0], rs[1], rs[2], rs[3], rs[4]),
      median5(gs[0], gs[1], gs[2], gs[3], gs[4]),
      median5(bs[0], bs[1], bs[2], bs[3], bs[4]),
    ];
  }

  function rotateCoord(r, c, rot) {
    const max = Protocol.GRID_SIZE - 1;
    if (rot === 0) return [r, c];
    if (rot === 1) return [c, max - r];
    if (rot === 2) return [max - r, max - c];
    return [max - c, r];
  }

  function distSqRGB(a, b) {
    const dr = a[0] - b[0];
    const dg = a[1] - b[1];
    const db = a[2] - b[2];
    return dr * dr + dg * dg + db * db;
  }

  function toChromaLuma(rgb) {
    const sum = rgb[0] + rgb[1] + rgb[2] + 36;
    return [
      (rgb[0] / sum) * 255,
      (rgb[1] / sum) * 255,
      (rgb[2] / sum) * 255,
      (sum / 3) * 0.65,
    ];
  }

  function distSq4(a, b) {
    const d0 = a[0] - b[0];
    const d1 = a[1] - b[1];
    const d2 = a[2] - b[2];
    const d3 = a[3] - b[3];
    return d0 * d0 + d1 * d1 + d2 * d2 + d3 * d3;
  }

  function classifyAndDecodeWithAmbiguityFlip(samples, getPrototypesFn, useChromaLuma) {
    const n = samples.length;
    const symbols = new Uint8Array(n);
    let worstIdx = -1;
    let worstRatio = 0;
    let worstSecond = 0;

    for (let i = 0; i < n; i++) {
      const sample = samples[i];
      const protos = getPrototypesFn(i);
      const feat = useChromaLuma ? toChromaLuma(sample) : sample;

      let bestK = 0;
      let bestD = Infinity;
      let secondK = 0;
      let secondD = Infinity;

      for (let k = 0; k < 4; k++) {
        const d = useChromaLuma ? distSq4(feat, protos[k]) : distSqRGB(feat, protos[k]);
        if (d < bestD) {
          secondD = bestD;
          secondK = bestK;
          bestD = d;
          bestK = k;
        } else if (d < secondD) {
          secondD = d;
          secondK = k;
        }
      }

      symbols[i] = bestK;
      const ratio = secondD > 0 ? bestD / secondD : 1;
      if (ratio > worstRatio) {
        worstRatio = ratio;
        worstIdx = i;
        worstSecond = secondK;
      }
    }

    const decoded = Protocol.decodeSymbolsToFrame(symbols);
    if (decoded) return decoded;

    // If a single cell was right on the boundary, try flipping only that one cell
    if (worstIdx >= 0 && worstRatio > 0.65) {
      symbols[worstIdx] = worstSecond;
      const retry = Protocol.decodeSymbolsToFrame(symbols);
      if (retry) return retry;
    }

    return null;
  }

  function decodeFromHomography(rgba, w, h, H) {
    // Pre-sample all 16x16 cell colors once (only 192 cells actually needed: 16 cal + 176 data)
    const gridRGB = new Array(256);
    for (let r = 0; r < 16; r++) {
      for (let c = 0; c < 16; c++) {
        if (Protocol.isFinderRegion(r, c)) continue;
        gridRGB[r * 16 + c] = sampleCellRGB(rgba, w, h, H, c, r);
      }
    }

    const calCells = Protocol.CALIBRATION_CELLS;
    const dataCells = Protocol.DATA_CELLS;

    // Try rotation 0 first (normal upright), then 90 / 180 / 270 degrees
    for (let rot = 0; rot < 4; rot++) {
      // Collect 4 calibration samples per color
      const calSamples = [[], [], [], []];
      const calCoords = [[], [], [], []];

      for (let i = 0; i < calCells.length; i++) {
        const cell = calCells[i];
        const [gr, gc] = rotateCoord(cell.r, cell.c, rot);
        calSamples[cell.color].push(gridRGB[gr * 16 + gc]);
        calCoords[cell.color].push([cell.r, cell.c]);
      }

      // Compute global median prototypes for the 4 colors
      const medianProtos = new Array(4);
      for (let k = 0; k < 4; k++) {
        const s = calSamples[k];
        medianProtos[k] = [
          median4(s[0][0], s[1][0], s[2][0], s[3][0]),
          median4(s[0][1], s[1][1], s[2][1], s[3][1]),
          median4(s[0][2], s[1][2], s[2][2], s[3][2]),
        ];
      }

      // Sanity check: prototypes should be reasonably distinct
      let minSepSq = Infinity;
      for (let a = 0; a < 4; a++) {
        for (let b = a + 1; b < 4; b++) {
          const d = distSqRGB(medianProtos[a], medianProtos[b]);
          if (d < minSepSq) minSepSq = d;
        }
      }
      if (minSepSq < 400) continue; // prototypes collapsed (<20 RGB units apart)

      // Gather rotated data cell samples
      const dataSamples = new Array(dataCells.length);
      for (let i = 0; i < dataCells.length; i++) {
        const [gr, gc] = rotateCoord(dataCells[i].r, dataCells[i].c, rot);
        dataSamples[i] = gridRGB[gr * 16 + gc];
      }

      // Attempt 1: Global median RGB prototypes
      let decoded = classifyAndDecodeWithAmbiguityFlip(
        dataSamples,
        () => medianProtos,
        false
      );
      if (decoded) return { frame: decoded, rotation: rot, mode: 'median' };

      // Attempt 2: Inverse-Distance Weighted (IDW) local prototypes (compensates spatial lighting/glare gradients)
      decoded = classifyAndDecodeWithAmbiguityFlip(
        dataSamples,
        (i) => {
          const drCell = dataCells[i].r;
          const dcCell = dataCells[i].c;
          const localProtos = new Array(4);
          for (let k = 0; k < 4; k++) {
            let wSum = 0;
            let rSum = 0;
            let gSum = 0;
            let bSum = 0;
            for (let m = 0; m < 4; m++) {
              const cr = calCoords[k][m][0];
              const cc = calCoords[k][m][1];
              const dSq = (drCell - cr) * (drCell - cr) + (dcCell - cc) * (dcCell - cc);
              const weight = 1.0 / (dSq + 12.0);
              const rgb = calSamples[k][m];
              wSum += weight;
              rSum += rgb[0] * weight;
              gSum += rgb[1] * weight;
              bSum += rgb[2] * weight;
            }
            localProtos[k] = [rSum / wSum, gSum / wSum, bSum / wSum];
          }
          return localProtos;
        },
        false
      );
      if (decoded) return { frame: decoded, rotation: rot, mode: 'idw' };

      // Attempt 3: Normalized chromaticity + luma prototypes (handles uneven brightness/exposure)
      const chromaProtos = medianProtos.map(toChromaLuma);
      decoded = classifyAndDecodeWithAmbiguityFlip(
        dataSamples,
        () => chromaProtos,
        true
      );
      if (decoded) return { frame: decoded, rotation: rot, mode: 'chroma' };
    }

    return null;
  }

  /**
   * Analyze a downsampled ImageData-like RGBA buffer.
   * Returns:
   *   {
   *     detected: boolean,
   *     corners: [{x,y}, {x,y}, {x,y}, {x,y}] | null,  // finder centers (TL,TR,BR,BL)
   *     boardCorners: [{x,y} x4] | null,               // outer grid corners (0,0)-(16,16)
   *     frame: DecodedFrame | null,
   *     rotation: number | null,
   *   }
   */
  function analyzeImageRGBA(rgba, width, height) {
    computeValueAndIntegral(rgba, width, height);

    // Primary threshold pass (works for normal lighting), plus glare/low-contrast fallback pass
    const passes = [
      { ratio: 0.78, minDiff: 14 },
      { ratio: 0.86, minDiff: 8 },
    ];

    let bestDetected = null;

    for (let p = 0; p < passes.length; p++) {
      adaptiveBinarize(width, height, passes[p].ratio, passes[p].minDiff);
      const clusters = detectFinderClusters(width, height);
      const quads = selectBestQuads(clusters);
      if (quads.length === 0) continue;

      for (let q = 0; q < quads.length; q++) {
        const corners = quads[q].corners;
        const H = solveHomography(Protocol.FINDER_CENTERS, corners);
        if (!H) continue;

        const boardCorners = [
          projectPoint(H, 0, 0),
          projectPoint(H, 16, 0),
          projectPoint(H, 16, 16),
          projectPoint(H, 0, 16),
        ];

        // Ensure interior sampling region is inside the image
        let inBounds = true;
        for (let b = 0; b < 4; b++) {
          if (
            boardCorners[b].x < -width * 0.1 ||
            boardCorners[b].x > width * 1.1 ||
            boardCorners[b].y < -height * 0.1 ||
            boardCorners[b].y > height * 1.1
          ) {
            inBounds = false;
            break;
          }
        }
        if (!inBounds) continue;

        if (!bestDetected) {
          bestDetected = { corners, boardCorners };
        }

        const result = decodeFromHomography(rgba, width, height, H);
        if (result) {
          return {
            detected: true,
            corners,
            boardCorners,
            frame: result.frame,
            rotation: result.rotation,
            mode: result.mode,
          };
        }
      }

      // If we already found a strong quad in pass 0 (even if CRC failed e.g. mid-transition),
      // skip expensive pass 1 when finder detection clearly succeeded.
      if (bestDetected) break;
    }

    if (bestDetected) {
      return {
        detected: true,
        corners: bestDetected.corners,
        boardCorners: bestDetected.boardCorners,
        frame: null,
        rotation: null,
        mode: null,
      };
    }

    return {
      detected: false,
      corners: null,
      boardCorners: null,
      frame: null,
      rotation: null,
      mode: null,
    };
  }

  const api = {
    analyzeImageRGBA,
    solveHomography,
    projectPoint,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    root.GomaVision = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
