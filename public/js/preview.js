/**
 * Canvas renderers for:
 *  1. Live camera overlay (ROI box, live diff heatmap, detected LED dots & crosshair)
 *  2. Post-scan tree snapshot overlay
 *  3. Interactive WLED 2D matrix preview (with hover/click hit-testing & 2D wave colors)
 */

export function indexToHsl(idx, total) {
  const safeTotal = Math.max(1, total || 1);
  const hue = Math.round(((idx % safeTotal) / safeTotal) * 300);
  return `hsl(${hue}, 92%, 60%)`;
}

/**
 * Draws the live camera overlay: ROI mask, optional diff heatmap, found LEDs, and active target.
 */
export function renderCameraOverlay(canvas, state) {
  if (!canvas) return;
  const rect = canvas.getBoundingClientRect();
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const targetW = Math.max(1, Math.round(rect.width * dpr));
  const targetH = Math.max(1, Math.round(rect.height * dpr));

  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }

  const ctx = canvas.getContext('2d');
  ctx.save();
  ctx.scale(dpr, dpr);
  const w = rect.width;
  const h = rect.height;
  ctx.clearRect(0, 0, w, h);

  // Optional diff heatmap from calibration test (local Float32Array or remote PNG image)
  if (state.heatmap && state.heatmap.image && state.heatmap.image.complete) {
    ctx.drawImage(state.heatmap.image, 0, 0, w, h);
  } else if (state.heatmap && state.heatmap.delta && state.heatmap.width && state.heatmap.height) {
    const hm = state.heatmap;
    const off = document.createElement('canvas');
    off.width = hm.width;
    off.height = hm.height;
    const octx = off.getContext('2d');
    const img = octx.createImageData(hm.width, hm.height);
    const data = img.data;
    const thr = hm.threshold ?? 35;

    for (let i = 0, p = 0; i < hm.delta.length; i += 1, p += 4) {
      const v = hm.delta[i];
      if (v < 8) {
        data[p + 3] = 0;
      } else if (v >= thr) {
        data[p] = 34;
        data[p + 1] = 255;
        data[p + 2] = 136;
        data[p + 3] = Math.min(220, Math.round(80 + v * 0.7));
      } else {
        data[p] = 250;
        data[p + 1] = 160;
        data[p + 2] = 40;
        data[p + 3] = Math.min(150, Math.round(v * 3));
      }
    }
    octx.putImageData(img, 0, 0);
    ctx.drawImage(off, 0, 0, w, h);
  }

  // ROI crop overlay
  if (state.roi) {
    const rx = state.roi.x * w;
    const ry = state.roi.y * h;
    const rw = state.roi.w * w;
    const rh = state.roi.h * h;

    ctx.fillStyle = 'rgba(4, 8, 16, 0.52)';
    ctx.fillRect(0, 0, w, ry);
    ctx.fillRect(0, ry + rh, w, h - (ry + rh));
    ctx.fillRect(0, ry, rx, rh);
    ctx.fillRect(rx + rw, ry, w - (rx + rw), rh);

    ctx.strokeStyle = '#38bdf8';
    ctx.lineWidth = 2;
    ctx.setLineDash([6, 4]);
    ctx.strokeRect(rx, ry, rw, rh);
    ctx.setLineDash([]);

    ctx.fillStyle = 'rgba(14, 165, 233, 0.85)';
    ctx.font = '600 11px system-ui, sans-serif';
    ctx.fillText('SCAN ROI', rx + 8, Math.max(16, ry + 16));
  }

  // Plot all found LEDs
  const foundLeds = state.foundLeds || [];
  const totalLeds = state.totalLeds || foundLeds.length || 1;
  const showLabels = foundLeds.length <= 120;

  // Faint connecting path along consecutive found LEDs to help visualize string wrap
  if (foundLeds.length > 1) {
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.16)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    let prevIdx = -999;
    for (const led of foundLeds) {
      const px = led.x * w;
      const py = led.y * h;
      if (led.physicalIndex === prevIdx + 1) {
        ctx.lineTo(px, py);
      } else {
        ctx.moveTo(px, py);
      }
      prevIdx = led.physicalIndex;
    }
    ctx.stroke();
  }

  for (const led of foundLeds) {
    const px = led.x * w;
    const py = led.y * h;
    const isHighlighted = state.highlightPhysicalIndex === led.physicalIndex;
    const color = indexToHsl(led.relIdx ?? led.physicalIndex, totalLeds);

    ctx.beginPath();
    ctx.arc(px, py, isHighlighted ? 7 : 3.8, 0, Math.PI * 2);
    ctx.fillStyle = isHighlighted ? '#ffffff' : color;
    ctx.fill();
    ctx.lineWidth = isHighlighted ? 2.5 : 1;
    ctx.strokeStyle = isHighlighted ? '#22c55e' : 'rgba(0, 0, 0, 0.75)';
    ctx.stroke();

    if (showLabels || isHighlighted) {
      ctx.font = isHighlighted ? '700 11px monospace' : '500 9px monospace';
      ctx.fillStyle = '#ffffff';
      ctx.strokeStyle = 'rgba(0,0,0,0.85)';
      ctx.lineWidth = 2.5;
      const label = String(led.physicalIndex);
      ctx.strokeText(label, px + 6, py - 5);
      ctx.fillText(label, px + 6, py - 5);
    }
  }

  // Latest active crosshair (during live scan or calibration test)
  if (state.activeMarker && state.activeMarker.x != null && state.activeMarker.y != null) {
    const mx = state.activeMarker.x * w;
    const my = state.activeMarker.y * h;
    const ok = state.activeMarker.found !== false;
    ctx.strokeStyle = ok ? '#22c55e' : '#f43f5e';
    ctx.lineWidth = 2;

    ctx.beginPath();
    ctx.arc(mx, my, 15, 0, Math.PI * 2);
    ctx.stroke();

    ctx.beginPath();
    ctx.moveTo(mx - 22, my);
    ctx.lineTo(mx - 8, my);
    ctx.moveTo(mx + 8, my);
    ctx.lineTo(mx + 22, my);
    ctx.moveTo(mx, my - 22);
    ctx.lineTo(mx, my - 8);
    ctx.moveTo(mx, my + 8);
    ctx.lineTo(mx, my + 22);
    ctx.stroke();

    if (state.activeMarker.label) {
      ctx.font = '700 12px monospace';
      ctx.fillStyle = ok ? '#bbf7d0' : '#fecdd3';
      ctx.strokeStyle = 'rgba(0,0,0,0.9)';
      ctx.lineWidth = 3;
      ctx.strokeText(state.activeMarker.label, mx + 18, my - 12);
      ctx.fillText(state.activeMarker.label, mx + 18, my - 12);
    }
  }

  ctx.restore();
}

/**
 * Draws the post-scan snapshot background + mapped LED overlay.
 */
export function renderReviewSnapshot(canvas, snapshotImg, foundLeds, totalLeds, highlightPhysicalIndex) {
  if (!canvas) return;
  const rect = canvas.getBoundingClientRect();
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const targetW = Math.max(1, Math.round(rect.width * dpr));
  const targetH = Math.max(1, Math.round(rect.height * dpr));
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }

  const ctx = canvas.getContext('2d');
  ctx.save();
  ctx.scale(dpr, dpr);
  const w = rect.width;
  const h = rect.height;

  ctx.fillStyle = '#090d16';
  ctx.fillRect(0, 0, w, h);

  let drawX = 0;
  let drawY = 0;
  let drawW = w;
  let drawH = h;

  if (snapshotImg && snapshotImg.complete && snapshotImg.naturalWidth > 0) {
    const imgAspect = snapshotImg.naturalWidth / snapshotImg.naturalHeight;
    const boxAspect = w / h;
    if (imgAspect > boxAspect) {
      drawW = w;
      drawH = w / imgAspect;
      drawY = (h - drawH) / 2;
    } else {
      drawH = h;
      drawW = h * imgAspect;
      drawX = (w - drawW) / 2;
    }
    ctx.globalAlpha = 0.72;
    ctx.drawImage(snapshotImg, drawX, drawY, drawW, drawH);
    ctx.globalAlpha = 1;
  }

  // Draw dots
  for (const led of foundLeds || []) {
    const px = drawX + led.x * drawW;
    const py = drawY + led.y * drawH;
    const isHi = highlightPhysicalIndex === led.physicalIndex;
    ctx.beginPath();
    ctx.arc(px, py, isHi ? 7.5 : 4, 0, Math.PI * 2);
    ctx.fillStyle = isHi ? '#ffffff' : indexToHsl(led.relIdx ?? led.physicalIndex, totalLeds);
    ctx.fill();
    ctx.lineWidth = isHi ? 2.5 : 1;
    ctx.strokeStyle = isHi ? '#38bdf8' : 'rgba(0,0,0,0.8)';
    ctx.stroke();

    if (isHi) {
      ctx.font = '700 11px monospace';
      ctx.fillStyle = '#ffffff';
      ctx.strokeStyle = '#000';
      ctx.lineWidth = 3;
      const txt = `#${led.physicalIndex}`;
      ctx.strokeText(txt, px + 10, py - 6);
      ctx.fillText(txt, px + 10, py - 6);
    }
  }

  ctx.restore();
}

/**
 * Computes layout metrics for the 2D WLED matrix canvas (shared between draw and hit-test).
 */
export function computeMatrixLayout(canvasWidth, canvasHeight, cols, rows) {
  const pad = 14;
  const availW = Math.max(10, canvasWidth - pad * 2);
  const availH = Math.max(10, canvasHeight - pad * 2);
  const cellSize = Math.max(3, Math.floor(Math.min(availW / Math.max(1, cols), availH / Math.max(1, rows))));
  const gridW = cellSize * cols;
  const gridH = cellSize * rows;
  const originX = Math.floor((canvasWidth - gridW) / 2);
  const originY = Math.floor((canvasHeight - gridH) / 2);
  return { originX, originY, cellSize, gridW, gridH };
}

/**
 * Renders the quantized WLED 2D matrix (width x height) with empty (-1) cells,
 * mapped LEDs, collision indicators, hover highlight, and optional live 2D test colors.
 */
export function renderMatrixPreview(canvas, builtMap, options = {}) {
  if (!canvas || !builtMap?.ledmap) return null;
  const { width: cols, height: rows, map } = builtMap.ledmap;
  const placements = builtMap.placements || [];

  const rect = canvas.getBoundingClientRect();
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const targetW = Math.max(1, Math.round(rect.width * dpr));
  const targetH = Math.max(1, Math.round(rect.height * dpr));
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }

  const ctx = canvas.getContext('2d');
  ctx.save();
  ctx.scale(dpr, dpr);
  const w = rect.width;
  const h = rect.height;

  ctx.fillStyle = '#090d16';
  ctx.fillRect(0, 0, w, h);

  const layout = computeMatrixLayout(w, h, cols, rows);
  const { originX, originY, cellSize } = layout;

  const displacedSet = new Set(placements.filter((p) => p.displaced).map((p) => p.physicalIndex));
  const totalLeds = options.totalLeds || placements.length || 1;
  const highlightIdx = options.highlightPhysicalIndex ?? null;
  const liveColors = options.liveColors || null; // Map<physicalIndex, [r,g,b]>

  const gap = cellSize >= 10 ? 1.5 : cellSize >= 6 ? 1 : 0.4;
  const radius = cellSize >= 12 ? 3 : cellSize >= 6 ? 1.5 : 0;

  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      const phys = map[r * cols + c];
      const x = originX + c * cellSize + gap / 2;
      const y = originY + r * cellSize + gap / 2;
      const sz = Math.max(1, cellSize - gap);

      if (phys === -1) {
        ctx.fillStyle = 'rgba(148, 163, 184, 0.08)';
        ctx.fillRect(x, y, sz, sz);
        continue;
      }

      const isHi = highlightIdx === phys;
      const isDisp = displacedSet.has(phys);

      let fill = indexToHsl(phys, totalLeds);
      if (liveColors && liveColors.has(phys)) {
        const [cr, cg, cb] = liveColors.get(phys);
        fill = `rgb(${cr}, ${cg}, ${cb})`;
      } else if (isHi) {
        fill = '#ffffff';
      }

      ctx.fillStyle = fill;
      if (radius > 0 && ctx.roundRect) {
        ctx.beginPath();
        ctx.roundRect(x, y, sz, sz, radius);
        ctx.fill();
      } else {
        ctx.fillRect(x, y, sz, sz);
      }

      if (isHi) {
        ctx.strokeStyle = '#38bdf8';
        ctx.lineWidth = 2;
        ctx.strokeRect(x - 1, y - 1, sz + 2, sz + 2);
      } else if (isDisp && options.showCollisions !== false) {
        ctx.strokeStyle = '#f59e0b';
        ctx.lineWidth = 1.25;
        ctx.strokeRect(x + 0.5, y + 0.5, sz - 1, sz - 1);
      }

      if (cellSize >= 20) {
        ctx.fillStyle = 'rgba(0, 0, 0, 0.85)';
        ctx.font = `700 ${Math.min(11, Math.floor(cellSize * 0.42))}px monospace`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(String(phys), x + sz / 2, y + sz / 2 + 0.5);
      }
    }
  }

  ctx.restore();
  return layout;
}

/**
 * Returns the { col, row, physicalIndex } under a pointer event on the 2D matrix canvas.
 */
export function hitTestMatrixCell(canvas, clientX, clientY, builtMap) {
  if (!canvas || !builtMap?.ledmap) return null;
  const { width: cols, height: rows, map } = builtMap.ledmap;
  const rect = canvas.getBoundingClientRect();
  const x = clientX - rect.left;
  const y = clientY - rect.top;
  const layout = computeMatrixLayout(rect.width, rect.height, cols, rows);

  const col = Math.floor((x - layout.originX) / layout.cellSize);
  const row = Math.floor((y - layout.originY) / layout.cellSize);
  if (col < 0 || col >= cols || row < 0 || row >= rows) return null;

  const physicalIndex = map[row * cols + col];
  return { col, row, physicalIndex };
}
