/**
 * Pure 2D quantization & WLED ledmap.json generator.
 * Converts continuous normalized camera coordinates of FOUND LEDs into a
 * WLED-compatible 2D matrix ledmap.json where invisible/unfound LEDs are omitted
 * and empty grid cells contain -1.
 */

/**
 * Computes tight bounding box of found LEDs in aspect-corrected visual space.
 */
export function computeBounds(foundLeds, frameAspect = 1) {
  if (!foundLeds || foundLeds.length === 0) {
    return { minX: 0, maxX: 1, minY: 0, maxY: 1, spanX: 1, spanY: 1, aspect: 1 };
  }
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;

  for (const led of foundLeds) {
    const vx = led.x * frameAspect;
    const vy = led.y;
    if (vx < minX) minX = vx;
    if (vx > maxX) maxX = vx;
    if (vy < minY) minY = vy;
    if (vy > maxY) maxY = vy;
  }

  const spanX = Math.max(1e-6, maxX - minX);
  const spanY = Math.max(1e-6, maxY - minY);
  const aspect = spanX / spanY;

  return { minX, maxX, minY, maxY, spanX, spanY, aspect };
}

/**
 * Suggests practical WLED 2D matrix dimensions (width x height) based on
 * the number of visible LEDs and their visual bounding-box aspect ratio.
 */
export function suggestGridDimensions(foundLeds, options = {}) {
  const frameAspect = options.frameAspect || 1;
  const maxDim = options.maxDim || 64;
  const minDim = options.minDim || 4;
  const maxCells = options.maxCells || 1600;

  const count = foundLeds ? foundLeds.length : 0;
  if (count === 0) {
    return { width: 16, height: 16 };
  }
  if (count === 1) {
    return { width: 4, height: 4 };
  }

  const bounds = computeBounds(foundLeds, frameAspect);
  // Target ~3x as many grid cells as visible LEDs so a cone/tree shape has low collisions
  const targetCells = Math.min(maxCells, Math.max(count * 3.2, 36));
  const clampedAspect = Math.max(0.2, Math.min(5.0, bounds.aspect));

  let width = Math.round(Math.sqrt(targetCells * clampedAspect));
  let height = Math.round(width / clampedAspect);

  width = Math.max(minDim, Math.min(maxDim, width));
  height = Math.max(minDim, Math.min(maxDim, height));

  // Ensure grid has at least enough cells to fit every visible LED
  while (width * height < count && (width < maxDim || height < maxDim)) {
    if (width / height < clampedAspect && width < maxDim) {
      width += 1;
    } else if (height < maxDim) {
      height += 1;
    } else {
      width += 1;
    }
  }

  return { width, height };
}

/**
 * Builds a WLED 2D ledmap.json object from visible/found LEDs.
 * Unfound / hidden LEDs are intentionally omitted from the returned `map`.
 *
 * @param {Array<{physicalIndex:number, relIdx?:number, x:number, y:number}>} foundLeds
 * @param {object} config
 * @param {string} [config.name='WLED 2D Map']
 * @param {number} config.width
 * @param {number} config.height
 * @param {number} [config.frameAspect=1] Camera width/height aspect ratio
 * @param {boolean} [config.preserveAspect=true] Keep natural tree proportions inside grid
 * @param {boolean} [config.flipX=false] Mirror horizontally
 * @param {boolean} [config.flipY=false] Flip vertically
 */
export function buildWledLedMap(foundLeds, config) {
  const width = Math.max(1, Math.min(256, Math.round(Number(config?.width) || 16)));
  const height = Math.max(1, Math.min(256, Math.round(Number(config?.height) || 16)));
  const name = String(config?.name || 'WLED 2D Map').trim() || 'WLED 2D Map';
  const frameAspect = Number(config?.frameAspect) || 1;
  const preserveAspect = config?.preserveAspect !== false;
  const flipX = Boolean(config?.flipX);
  const flipY = Boolean(config?.flipY);

  const totalCells = width * height;
  const map = new Array(totalCells).fill(-1);

  if (!foundLeds || foundLeds.length === 0) {
    return {
      ledmap: { n: name, width, height, map },
      placements: [],
      stats: {
        totalCells,
        mappedCount: 0,
        emptyCells: totalCells,
        collisionCount: 0,
        overflowCount: 0,
        maxDisplacement: 0,
      },
    };
  }

  const bounds = computeBounds(foundLeds, frameAspect);
  const gridMaxX = Math.max(0, width - 1);
  const gridMaxY = Math.max(0, height - 1);

  // Compute ideal continuous (gx, gy) grid coordinates for every visible LED
  const candidates = foundLeds.map((led) => {
    let normX = bounds.spanX > 1e-5 ? (led.x * frameAspect - bounds.minX) / bounds.spanX : 0.5;
    let normY = bounds.spanY > 1e-5 ? (led.y - bounds.minY) / bounds.spanY : 0.5;

    if (flipX) normX = 1 - normX;
    if (flipY) normY = 1 - normY;

    let gx;
    let gy;

    if (preserveAspect && width > 1 && height > 1) {
      const scale = Math.min(gridMaxX / bounds.spanX, gridMaxY / bounds.spanY);
      const usedW = bounds.spanX * scale;
      const usedH = bounds.spanY * scale;
      const offsetX = (gridMaxX - usedW) / 2;
      const offsetY = (gridMaxY - usedH) / 2;
      gx = offsetX + normX * usedW;
      gy = offsetY + normY * usedH;
    } else {
      gx = normX * gridMaxX;
      gy = normY * gridMaxY;
    }

    const idealCol = Math.max(0, Math.min(gridMaxX, Math.round(gx)));
    const idealRow = Math.max(0, Math.min(gridMaxY, Math.round(gy)));
    const snapDistSq = (gx - idealCol) ** 2 + (gy - idealRow) ** 2;

    return {
      led,
      gx,
      gy,
      idealCol,
      idealRow,
      snapDistSq,
    };
  });

  // Sort LEDs closest to their integer cell center first so natural positions win
  candidates.sort((a, b) => a.snapDistSq - b.snapDistSq || a.led.physicalIndex - b.led.physicalIndex);

  const placements = [];
  let collisionCount = 0;
  let overflowCount = 0;
  let maxDisplacement = 0;

  for (const item of candidates) {
    const idealIdx = item.idealRow * width + item.idealCol;
    let chosenCol = item.idealCol;
    let chosenRow = item.idealRow;
    let displaced = false;

    if (map[idealIdx] === -1) {
      map[idealIdx] = item.led.physicalIndex;
    } else {
      // Find the closest unoccupied cell in the grid to continuous (gx, gy)
      let bestDistSq = Infinity;
      let bestC = -1;
      let bestR = -1;

      // Expanding Chebyshev ring search guarantees we find the exact nearest free cell quickly
      const maxRadius = Math.max(width, height);
      for (let radius = 1; radius <= maxRadius; radius += 1) {
        // Early stop once even the closest possible point on this ring exceeds bestDistSq
        const minPossibleDist = Math.max(0, radius - 1);
        if (bestC >= 0 && minPossibleDist * minPossibleDist >= bestDistSq) {
          break;
        }

        const rMin = Math.max(0, item.idealRow - radius);
        const rMax = Math.min(height - 1, item.idealRow + radius);
        const cMin = Math.max(0, item.idealCol - radius);
        const cMax = Math.min(width - 1, item.idealCol + radius);

        for (let r = rMin; r <= rMax; r += 1) {
          for (let c = cMin; c <= cMax; c += 1) {
            if (
              r !== item.idealRow - radius &&
              r !== item.idealRow + radius &&
              c !== item.idealCol - radius &&
              c !== item.idealCol + radius
            ) {
              continue; // interior already visited in smaller rings
            }
            if (map[r * width + c] !== -1) continue;
            const dx = c - item.gx;
            const dy = r - item.gy;
            const distSq = dx * dx + dy * dy;
            if (distSq < bestDistSq) {
              bestDistSq = distSq;
              bestC = c;
              bestR = r;
            }
          }
        }
      }

      if (bestC >= 0 && bestR >= 0) {
        chosenCol = bestC;
        chosenRow = bestR;
        map[chosenRow * width + chosenCol] = item.led.physicalIndex;
        displaced = true;
        collisionCount += 1;
      } else {
        // Grid is 100% full (width * height < foundLeds.length)
        overflowCount += 1;
        continue;
      }
    }

    const displacement = Math.hypot(chosenCol - item.gx, chosenRow - item.gy);
    if (displacement > maxDisplacement) maxDisplacement = displacement;

    placements.push({
      physicalIndex: item.led.physicalIndex,
      relIdx: item.led.relIdx ?? item.led.physicalIndex,
      col: chosenCol,
      row: chosenRow,
      idealX: item.gx,
      idealY: item.gy,
      displaced,
      displacement: Math.round(displacement * 100) / 100,
    });
  }

  return {
    ledmap: {
      n: name,
      width,
      height,
      map,
    },
    placements,
    stats: {
      totalCells,
      mappedCount: placements.length,
      emptyCells: totalCells - placements.length,
      collisionCount,
      overflowCount,
      maxDisplacement: Math.round(maxDisplacement * 100) / 100,
    },
  };
}
