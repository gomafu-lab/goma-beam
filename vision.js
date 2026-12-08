/**
 * Goma Beam - Multi-Density (16/24/32) & Multi-Color (4/8) Computer Vision Decoder
 *
 * Automatically detects grid size (16x16, 24x24, 32x32) and color count (4 or 8 colors)
 * from the camera image with zero manual configuration required on the receiver.
 */
(function (root) {
  'use strict';

  const Protocol =
    typeof module !== 'undefined' && module.exports
      ? require('./protocol.js')
      : root.GomaProtocol;

  const GRID_SPANS = Protocol.SUPPORTED_GRID_SIZES.map((g) => ({
    gridSize: g,
    span: g - 3, // 13, 21, 29
  }));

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
    const rad = Math.max(8, Math.round(Math.min(w, h) / 12));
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

    let yTop = startY;
    while (yTop >= 0 && darkBuf[yTop * w + ix] === 0) yTop--;
    let yBot = startY;
    while (yBot < h && darkBuf[yBot * w + ix] === 0) yBot++;
    if (yTop < 0 || yBot >= h) return null;

    const vw = yBot - yTop - 1;

    let yBTop = yTop;
    while (yBTop >= 0 && darkBuf[yBTop * w + ix] === 1) yBTop--;
    const bUp = yTop - yBTop;
    if (yBTop < 0 || bUp < 1) return null;

    let yBBot = yBot;
    while (yBBot < h && darkBuf[yBBot * w + ix] === 1) yBBot++;
    const bDown = yBBot - yBot;
    if (yBBot >= h || bDown < 1) return null;

    if (!check111Ratio(bUp, vw, bDown, minUnit, maxUnit)) return null;

    const vTotal = bUp + vw + bDown;
    const ratioHV = vTotal / hTotal;
    if (ratioHV < 0.52 || ratioHV > 1.9) return null;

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

    // Diagonal cross-check along 4 rays to confirm closed black square ring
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
      let state = 0;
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

    return { x: refinedCx, y: cy, modSize };
  }

  function detectFinderClusters(w, h) {
    const minDim = Math.min(w, h);
    const minUnit = Math.max(1.8, minDim / 185);
    const maxUnit = minDim / 5.5;
    const rowStep = minDim >= 260 ? 2 : 1;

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
        const minOuter = Math.max(1, unit * 0.3);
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
    const dx = a.x - b.x;
    const dy = a.y - b.y;
    return Math.sqrt(dx * dx + dy * dy);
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
    let mx = 0;
    let my = 0;
    for (let i = 0; i < 4; i++) {
      mx += pts[i].x;
      my += pts[i].y;
    }
    mx *= 0.25;
    my *= 0.25;

    const sorted = pts.slice().sort(
      (a, b) => Math.atan2(a.y - my, a.x - mx) - Math.atan2(b.y - my, b.x - mx)
    );

    for (let i = 0; i < 4; i++) {
      const o = sorted[i];
      const a = sorted[(i + 1) % 4];
      const b = sorted[(i + 2) % 4];
      if (cross(o, a, b) <= 0) return null;
    }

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

  /**
   * Select top geometrically valid 4-corner quads across 16x16, 24x24, and 32x32 spans.
   */
  function selectBestQuads(clusters, hint) {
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

            // Match against supported grid spans (13, 21, 29 modules)
            const matchedSizes = [];
            for (let gIdx = 0; gIdx < GRID_SPANS.length; gIdx++) {
              const { gridSize, span } = GRID_SPANS[gIdx];
              const expectedSide = span * avgMod;
              let geomErr = 0;
              let ok = true;
              for (let s = 0; s < 4; s++) {
                const ratio = sides[s] / expectedSide;
                if (ratio < 0.62 || ratio > 1.52) {
                  ok = false;
                  break;
                }
                geomErr += Math.abs(ratio - 1.0);
              }
              if (ok) {
                matchedSizes.push({ gridSize, geomErr });
              }
            }
            if (matchedSizes.length === 0) continue;

            matchedSizes.sort((a, b) => {
              // Slight tie-breaker preference for previously locked gridSize
              const aBonus = hint && hint.gridSize === a.gridSize ? -0.15 : 0;
              const bBonus = hint && hint.gridSize === b.gridSize ? -0.15 : 0;
              return a.geomErr + aBonus - (b.geomErr + bBonus);
            });

            const bestErr = matchedSizes[0].geomErr;
            const votes = raw[0].count + raw[1].count + raw[2].count + raw[3].count;
            const modSpread = (maxMod - minMod) / avgMod;
            const areaBonus = Math.sqrt(quadArea(ordered)) * 0.04;
            const score = votes * 2.0 + areaBonus - bestErr * 12.0 - modSpread * 6.0;

            quads.push({
              corners: ordered,
              candidateGridSizes: matchedSizes.map((m) => m.gridSize),
              score,
              avgMod,
            });
          }
        }
      }
    }

    quads.sort((a, b) => b.score - a.score);
    return quads.slice(0, 4);
  }

  function solveHomography(src, dst) {
    const A = [];
    for (let i = 0; i < 4; i++) {
      const sx = src[i].x;
      const sy = src[i].y;
      const dx = dst[i].x;
      const dy = dst[i].y;
      A.push([sx, sy, 1, 0, 0, 0, -dx * sx, -dx * sy, dx]);
      A.push([0, 0, 0, sx, sy, 1, -dy * sx, -dy * sy, dy]);
    }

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

  const SAMPLE_OFFSETS = [
    [0.5, 0.5],
    [0.37, 0.37],
    [0.63, 0.37],
    [0.37, 0.63],
    [0.63, 0.63],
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

  function rotateCoord(gridSize, r, c, rot) {
    const max = gridSize - 1;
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

  function classifyAndDecode(samples, getPrototypesFn, spec, featureTransform, use4D) {
    const n = samples.length;
    const K = spec.colorCount;
    const symbols = new Uint8Array(n);
    let worstIdx = -1;
    let worstRatio = 0;
    let worstSecond = 0;

    for (let i = 0; i < n; i++) {
      const feat = featureTransform ? featureTransform(samples[i]) : samples[i];
      const protos = getPrototypesFn(i);

      let bestK = 0;
      let bestD = Infinity;
      let secondK = 0;
      let secondD = Infinity;

      for (let k = 0; k < K; k++) {
        const d = use4D ? distSq4(feat, protos[k]) : distSqRGB(feat, protos[k]);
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

    const decoded = Protocol.decodeSymbolsToFrame(symbols, spec.gridSize, spec.colorCount);
    if (decoded) return decoded;

    // Single-most-ambiguous boundary cell retry (only 1 extra CRC check)
    if (worstIdx >= 0 && worstRatio > 0.65) {
      symbols[worstIdx] = worstSecond;
      const retry = Protocol.decodeSymbolsToFrame(symbols, spec.gridSize, spec.colorCount);
      if (retry) return retry;
    }

    return null;
  }

  function decodeForSpecAndRotation(gridRGB, spec, rot) {
    const { gridSize, colorCount, calibrationCells, dataCells } = spec;
    const calSamples = new Array(colorCount);
    const calCoords = new Array(colorCount);
    for (let k = 0; k < colorCount; k++) {
      calSamples[k] = [];
      calCoords[k] = [];
    }

    for (let i = 0; i < calibrationCells.length; i++) {
      const cell = calibrationCells[i];
      const [gr, gc] = rotateCoord(gridSize, cell.r, cell.c, rot);
      calSamples[cell.color].push(gridRGB[gr * gridSize + gc]);
      calCoords[cell.color].push([cell.r, cell.c]);
    }

    const medianProtos = new Array(colorCount);
    let minR = 255, maxR = 0;
    let minG = 255, maxG = 0;
    let minB = 255, maxB = 0;

    for (let k = 0; k < colorCount; k++) {
      const s = calSamples[k];
      const p = [
        median4(s[0][0], s[1][0], s[2][0], s[3][0]),
        median4(s[0][1], s[1][1], s[2][1], s[3][1]),
        median4(s[0][2], s[1][2], s[2][2], s[3][2]),
      ];
      medianProtos[k] = p;
      if (p[0] < minR) minR = p[0];
      if (p[0] > maxR) maxR = p[0];
      if (p[1] < minG) minG = p[1];
      if (p[1] > maxG) maxG = p[1];
      if (p[2] < minB) minB = p[2];
      if (p[2] > maxB) maxB = p[2];
    }

    // Reject collapsed calibration prototypes
    let minSepSq = Infinity;
    for (let a = 0; a < colorCount; a++) {
      for (let b = a + 1; b < colorCount; b++) {
        const d = distSqRGB(medianProtos[a], medianProtos[b]);
        if (d < minSepSq) minSepSq = d;
      }
    }
    if (minSepSq < 225) return null;

    // Gather data samples in this rotation
    const dataSamples = new Array(dataCells.length);
    for (let i = 0; i < dataCells.length; i++) {
      const [gr, gc] = rotateCoord(gridSize, dataCells[i].r, dataCells[i].c, rot);
      dataSamples[i] = gridRGB[gr * gridSize + gc];
    }

    // Attempt 1: Global median RGB prototypes
    let decoded = classifyAndDecode(dataSamples, () => medianProtos, spec, null, false);
    if (decoded) return { frame: decoded, mode: 'median' };

    // Attempt 2: Inverse-Distance Weighted (IDW) local prototypes (compensates spatial glare/vignette)
    const idwSoft = gridSize * 0.8;
    decoded = classifyAndDecode(
      dataSamples,
      (i) => {
        const drCell = dataCells[i].r;
        const dcCell = dataCells[i].c;
        const localProtos = new Array(colorCount);
        for (let k = 0; k < colorCount; k++) {
          let wSum = 0, rSum = 0, gSum = 0, bSum = 0;
          const coordsK = calCoords[k];
          const samplesK = calSamples[k];
          for (let m = 0; m < 4; m++) {
            const cr = coordsK[m][0];
            const cc = coordsK[m][1];
            const dSq = (drCell - cr) * (drCell - cr) + (dcCell - cc) * (dcCell - cc);
            const weight = 1.0 / (dSq + idwSoft);
            const rgb = samplesK[m];
            wSum += weight;
            rSum += rgb[0] * weight;
            gSum += rgb[1] * weight;
            bSum += rgb[2] * weight;
          }
          localProtos[k] = [rSum / wSum, gSum / wSum, bSum / wSum];
        }
        return localProtos;
      },
      spec,
      null,
      false
    );
    if (decoded) return { frame: decoded, mode: 'idw' };

    // Attempt 3: Per-channel min-max normalized RGB (cancels glare offset, gain, and white-balance cast)
    const spanR = Math.max(20, maxR - minR);
    const spanG = Math.max(20, maxG - minG);
    const spanB = Math.max(20, maxB - minB);
    const normFn = (rgb) => [
      ((rgb[0] - minR) / spanR) * 255,
      ((rgb[1] - minG) / spanG) * 255,
      ((rgb[2] - minB) / spanB) * 255,
    ];
    const normProtos = medianProtos.map(normFn);
    decoded = classifyAndDecode(dataSamples, () => normProtos, spec, normFn, false);
    if (decoded) return { frame: decoded, mode: 'minmax' };

    // Attempt 4 (4-color): Normalized chromaticity + luma
    if (colorCount === 4) {
      const chromaProtos = medianProtos.map(toChromaLuma);
      decoded = classifyAndDecode(dataSamples, () => chromaProtos, spec, toChromaLuma, true);
      if (decoded) return { frame: decoded, mode: 'chroma' };
    }

    return null;
  }

  function decodeFromHomography(rgba, w, h, H, gridSize, hint) {
    // Sample all non-finder cells once for this gridSize
    const gridRGB = new Array(gridSize * gridSize);
    for (let r = 0; r < gridSize; r++) {
      for (let c = 0; c < gridSize; c++) {
        if (Protocol.isFinderRegionFor(gridSize, r, c)) continue;
        gridRGB[r * gridSize + c] = sampleCellRGB(rgba, w, h, H, c, r);
      }
    }

    // Order color counts to test (honor locked session hint first, else inspect 8-color Black slot)
    let colorOrder = [4, 8];
    if (hint && hint.gridSize === gridSize && (hint.colorCount === 4 || hint.colorCount === 8)) {
      colorOrder = hint.colorCount === 8 ? [8, 4] : [4, 8];
    } else {
      const cal8Start = Math.floor((gridSize - 8) / 2);
      const topSlot0 = gridRGB[cal8Start];
      const topSlot7 = gridRGB[cal8Start + 7];
      if (topSlot0 && topSlot7) {
        const v0 = Math.max(topSlot0[0], topSlot0[1], topSlot0[2]);
        const v7 = Math.max(topSlot7[0], topSlot7[1], topSlot7[2]);
        if (v0 < v7 * 0.52) colorOrder = [8, 4];
      }
    }

    // Order rotations to test (honor locked rotation hint first)
    const rotOrder = [0, 1, 2, 3];
    if (hint && hint.rotation >= 1 && hint.rotation <= 3) {
      rotOrder.splice(rotOrder.indexOf(hint.rotation), 1);
      rotOrder.unshift(hint.rotation);
    }

    for (let cIdx = 0; cIdx < colorOrder.length; cIdx++) {
      const colorCount = colorOrder[cIdx];
      const spec = Protocol.getGridSpec(gridSize, colorCount);

      for (let rIdx = 0; rIdx < rotOrder.length; rIdx++) {
        const rot = rotOrder[rIdx];
        const decoded = decodeForSpecAndRotation(gridRGB, spec, rot);
        if (decoded) {
          return {
            frame: decoded.frame,
            gridSize,
            colorCount,
            rotation: rot,
            mode: decoded.mode,
          };
        }
      }
    }

    return null;
  }

  /**
   * Analyze a downsampled ImageData RGBA buffer.
   * Optional `hint` = { gridSize, colorCount, rotation } accelerates decoding once locked on.
   */
  function analyzeImageRGBA(rgba, width, height, hint) {
    computeValueAndIntegral(rgba, width, height);

    const passes = [
      { ratio: 0.78, minDiff: 14 },
      { ratio: 0.86, minDiff: 8 },
    ];

    let bestDetected = null;

    for (let p = 0; p < passes.length; p++) {
      adaptiveBinarize(width, height, passes[p].ratio, passes[p].minDiff);
      const clusters = detectFinderClusters(width, height);
      const quads = selectBestQuads(clusters, hint);
      if (quads.length === 0) continue;

      for (let q = 0; q < quads.length; q++) {
        const quad = quads[q];
        const corners = quad.corners;

        for (let gIdx = 0; gIdx < quad.candidateGridSizes.length; gIdx++) {
          const gridSize = quad.candidateGridSizes[gIdx];
          const spec = Protocol.getGridSpec(gridSize, 4);
          const H = solveHomography(spec.finderCenters, corners);
          if (!H) continue;

          const boardCorners = [
            projectPoint(H, 0, 0),
            projectPoint(H, gridSize, 0),
            projectPoint(H, gridSize, gridSize),
            projectPoint(H, 0, gridSize),
          ];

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
            bestDetected = { corners, boardCorners, gridSize };
          }

          const result = decodeFromHomography(rgba, width, height, H, gridSize, hint);
          if (result) {
            return {
              detected: true,
              corners,
              boardCorners,
              frame: result.frame,
              gridSize: result.gridSize,
              colorCount: result.colorCount,
              rotation: result.rotation,
              mode: result.mode,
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
        frame: null,
        gridSize: bestDetected.gridSize,
        colorCount: null,
        rotation: null,
        mode: null,
      };
    }

    return {
      detected: false,
      corners: null,
      boardCorners: null,
      frame: null,
      gridSize: null,
      colorCount: null,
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
