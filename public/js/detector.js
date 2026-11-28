/**
 * Pure image-processing utilities for differential LED detection.
 * Works in both browser (ImageData) and Node.js unit tests.
 */

/**
 * Computes a combined luminance + max-channel brightness map from RGBA pixels.
 * Blending Rec.709 luma with max(R,G,B) ensures both white LEDs and saturated
 * single-color LEDs (red/green/blue) produce a strong detection signal.
 */
export function computeBrightnessMap(rgba, width, height) {
  const count = width * height;
  const out = new Float32Array(count);
  for (let i = 0, p = 0; i < count; i += 1, p += 4) {
    const r = rgba[p];
    const g = rgba[p + 1];
    const b = rgba[p + 2];
    const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const maxCh = r > g ? (r > b ? r : b) : (g > b ? g : b);
    out[i] = 0.5 * luma + 0.5 * maxCh;
  }
  return out;
}

/**
 * Averages an array of Float32Array brightness maps to reduce camera sensor noise.
 */
export function averageBrightnessMaps(maps) {
  if (!maps || maps.length === 0) {
    throw new Error('At least one frame is required to compute an average');
  }
  const len = maps[0].length;
  const avg = new Float32Array(len);
  const invN = 1 / maps.length;
  for (let f = 0; f < maps.length; f += 1) {
    const cur = maps[f];
    for (let i = 0; i < len; i += 1) {
      avg[i] += cur[i] * invN;
    }
  }
  return avg;
}

/**
 * Detects a single illuminated LED by subtracting a dark baseline frame,
 * applying a 3x3 spatial box filter to suppress 1px hot-pixel noise,
 * and computing an intensity-weighted sub-pixel centroid around the peak.
 *
 * @param {Float32Array} litMap
 * @param {Float32Array} darkMap
 * @param {number} width
 * @param {number} height
 * @param {object} [options]
 * @param {number} [options.threshold=35] Minimum smoothed delta (0..255) to count as found
 * @param {number} [options.minBlobPixels=2] Minimum pixels above half-peak inside peak window
 * @param {number} [options.minSnr=3.0] Minimum signal-to-noise ratio above background
 * @param {{x:number,y:number,w:number,h:number}|null} [options.roi=null] Normalized [0..1] crop box
 * @param {boolean} [options.returnDelta=false] Include raw delta array for heatmap visualization
 */
export function detectLedInFrame(litMap, darkMap, width, height, options = {}) {
  const threshold = options.threshold ?? 35;
  const minBlobPixels = options.minBlobPixels ?? 2;
  const minSnr = options.minSnr ?? 2.5;
  const roi = options.roi || null;
  const returnDelta = Boolean(options.returnDelta);

  const count = width * height;
  const delta = new Float32Array(count);

  const minX = roi ? Math.max(1, Math.floor(roi.x * width)) : 1;
  const minY = roi ? Math.max(1, Math.floor(roi.y * height)) : 1;
  const maxX = roi ? Math.min(width - 2, Math.ceil((roi.x + roi.w) * width)) : width - 2;
  const maxY = roi ? Math.min(height - 2, Math.ceil((roi.y + roi.h) * height)) : height - 2;

  for (let y = Math.max(0, minY - 1); y <= Math.min(height - 1, maxY + 1); y += 1) {
    const rowOff = y * width;
    for (let x = Math.max(0, minX - 1); x <= Math.min(width - 1, maxX + 1); x += 1) {
      const idx = rowOff + x;
      const d = litMap[idx] - darkMap[idx];
      delta[idx] = d > 0 ? d : 0;
    }
  }

  // 3x3 box-smoothed peak search (suppresses isolated 1px sensor spikes)
  let bestSmooth = 0;
  let bestX = -1;
  let bestY = -1;

  for (let y = minY; y <= maxY; y += 1) {
    const r0 = (y - 1) * width;
    const r1 = y * width;
    const r2 = (y + 1) * width;
    for (let x = minX; x <= maxX; x += 1) {
      const sum =
        delta[r0 + x - 1] + delta[r0 + x] + delta[r0 + x + 1] +
        delta[r1 + x - 1] + delta[r1 + x] + delta[r1 + x + 1] +
        delta[r2 + x - 1] + delta[r2 + x] + delta[r2 + x + 1];
      const avg = sum / 9;
      if (avg > bestSmooth) {
        bestSmooth = avg;
        bestX = x;
        bestY = y;
      }
    }
  }

  if (bestX < 0 || bestY < 0 || bestSmooth <= 0) {
    return {
      found: false,
      x: null,
      y: null,
      pixelX: null,
      pixelY: null,
      peakDelta: 0,
      rawPeak: 0,
      noiseFloor: 0,
      snr: 0,
      blobPixels: 0,
      delta: returnDelta ? delta : null,
    };
  }

  // Estimate background noise outside an exclusion radius around the peak
  const exclRadiusSq = 14 * 14;
  const stepX = Math.max(2, Math.floor((maxX - minX) / 36));
  const stepY = Math.max(2, Math.floor((maxY - minY) / 36));
  let bgSum = 0;
  let bgSqSum = 0;
  let bgCount = 0;

  for (let y = minY; y <= maxY; y += stepY) {
    const dy = y - bestY;
    const rowOff = y * width;
    for (let x = minX; x <= maxX; x += stepX) {
      const dx = x - bestX;
      if (dx * dx + dy * dy <= exclRadiusSq) continue;
      const v = delta[rowOff + x];
      bgSum += v;
      bgSqSum += v * v;
      bgCount += 1;
    }
  }

  const bgMean = bgCount > 0 ? bgSum / bgCount : 0;
  const bgVar = bgCount > 0 ? Math.max(0, bgSqSum / bgCount - bgMean * bgMean) : 0;
  const bgStd = Math.sqrt(bgVar);
  const effectiveNoise = Math.max(1.5, bgMean + bgStd);
  const snr = (bestSmooth - bgMean) / effectiveNoise;

  // Compute sub-pixel intensity-weighted centroid in a local window around the peak
  const winRadius = 10;
  const wx0 = Math.max(minX, bestX - winRadius);
  const wx1 = Math.min(maxX, bestX + winRadius);
  const wy0 = Math.max(minY, bestY - winRadius);
  const wy1 = Math.min(maxY, bestY + winRadius);

  let rawPeak = 0;
  for (let y = wy0; y <= wy1; y += 1) {
    const rowOff = y * width;
    for (let x = wx0; x <= wx1; x += 1) {
      const v = delta[rowOff + x];
      if (v > rawPeak) rawPeak = v;
    }
  }

  const cutoff = Math.max(threshold * 0.45, rawPeak * 0.4, bgMean + 3 * bgStd);
  let sumW = 0;
  let sumWX = 0;
  let sumWY = 0;
  let blobPixels = 0;

  for (let y = wy0; y <= wy1; y += 1) {
    const rowOff = y * width;
    for (let x = wx0; x <= wx1; x += 1) {
      const v = delta[rowOff + x];
      if (v >= cutoff) {
        const w = v * v; // squared weight favors bright core over wide lens flare
        sumW += w;
        sumWX += w * x;
        sumWY += w * y;
        blobPixels += 1;
      }
    }
  }

  const cx = sumW > 0 ? sumWX / sumW : bestX;
  const cy = sumW > 0 ? sumWY / sumW : bestY;

  const found =
    bestSmooth >= threshold &&
    blobPixels >= minBlobPixels &&
    snr >= minSnr;

  return {
    found,
    x: found ? cx / width : null,
    y: found ? cy / height : null,
    pixelX: cx,
    pixelY: cy,
    peakDelta: Math.round(bestSmooth * 10) / 10,
    rawPeak: Math.round(rawPeak * 10) / 10,
    noiseFloor: Math.round(effectiveNoise * 10) / 10,
    snr: Math.round(snr * 10) / 10,
    blobPixels,
    delta: returnDelta ? delta : null,
  };
}
