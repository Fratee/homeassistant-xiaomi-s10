// Zero-native-dependency RGBA floorplan PNG encoder + SVG vector geometry exporter
// for Home Assistant MQTT Camera & Interactive Lovelace Card.
const zlib = require('zlib');
const { rleDecode } = require('./map-parser');

// Home Assistant Material / Tile-inspired room palette (balanced for both light & dark themes)
const ROOM_PALETTE = [
  [3, 169, 244],    // HA primary sky blue (#03a9f4)
  [38, 166, 154],   // teal (#26a69a)
  [92, 107, 192],   // indigo (#5c6bc0)
  [255, 167, 38],   // amber (#ffa726)
  [102, 187, 106],  // green (#66bb6a)
  [171, 71, 188],   // purple (#ab47bc)
  [236, 64, 122],   // pink (#ec407a)
  [38, 198, 218],   // cyan (#26c6da)
  [255, 112, 67],   // deep orange (#ff7043)
  [156, 204, 101],  // light green (#9ccc65)
];

// Precompute CRC32 table for PNG chunks
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type, data) {
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter type None
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const compressed = zlib.deflateSync(raw, { level: 6 });

  return Buffer.concat([
    sig,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', compressed),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function setPixelRgba(rgba, w, h, x, y, r, g, b, a) {
  const ix = Math.round(x);
  const iy = Math.round(y);
  if (ix < 0 || iy < 0 || ix >= w || iy >= h) return;
  const idx = (iy * w + ix) * 4;
  rgba[idx] = r;
  rgba[idx + 1] = g;
  rgba[idx + 2] = b;
  rgba[idx + 3] = a;
}

function round1(n) {
  return Math.round(n * 10) / 10;
}

function computeCropLayout(parsedMap) {
  const head = parsedMap.head;
  const srcW = head.sizeX;
  const srcH = head.sizeY;
  const grid = rleDecode(parsedMap.gridRle, srcW * srcH);

  let minX = srcW, minY = srcH, maxX = 0, maxY = 0;
  for (let iy = 0; iy < srcH; iy++) {
    const cy = srcH - 1 - iy;
    const rowOff = iy * srcW;
    for (let ix = 0; ix < srcW; ix++) {
      if (grid[rowOff + ix] !== 0x00) {
        if (ix < minX) minX = ix;
        if (ix > maxX) maxX = ix;
        if (cy < minY) minY = cy;
        if (cy > maxY) maxY = cy;
      }
    }
  }
  if (maxX < minX || maxY < minY) {
    minX = 0; minY = 0; maxX = srcW - 1; maxY = srcH - 1;
  }

  const pad = 12;
  const cropMinX = Math.max(0, minX - pad);
  const cropMinY = Math.max(0, minY - pad);
  const cropMaxX = Math.min(srcW - 1, maxX + pad);
  const cropMaxY = Math.min(srcH - 1, maxY + pad);
  const cropW = cropMaxX - cropMinX + 1;
  const cropH = cropMaxY - cropMinY + 1;

  const maxDim = Math.max(cropW, cropH);
  const scale = maxDim <= 260 ? 3 : maxDim <= 420 ? 2 : 1;
  const outW = cropW * scale;
  const outH = cropH * scale;

  const spanX = head.maxX - head.minX || 1;
  const spanY = head.maxY - head.minY || 1;
  const worldToOut = (wx, wy) => {
    const ix = ((wx - head.minX) * srcW) / spanX;
    const iy = ((wy - head.minY) * srcH) / spanY;
    const cy = srcH - 1 - iy;
    return {
      x: round1((ix - cropMinX) * scale),
      y: round1((cy - cropMinY) * scale),
    };
  };

  return {
    head,
    srcW,
    srcH,
    grid,
    cropMinX,
    cropMinY,
    cropMaxX,
    cropMaxY,
    scale,
    outW,
    outH,
    worldToOut,
  };
}

// Export static vector geometry (rooms, charger, virtualWalls, noGoAreas, noMopAreas)
// aligned 1:1 with the rendered floorplan PNG viewBox (0..imgW, 0..imgH).
function getRenderGeometry(parsedMap) {
  if (!parsedMap || !parsedMap.head || !parsedMap.gridRle) return null;

  const layout = computeCropLayout(parsedMap);
  const { head, srcW, srcH, cropMinX, cropMinY, cropMaxX, cropMaxY, scale, outW, outH, worldToOut } = layout;

  const rooms = (parsedMap.rooms || []).map((r) => {
    const p = worldToOut(r.labelX ?? r.centroidX ?? 0, r.labelY ?? r.centroidY ?? 0);
    return { id: r.id, name: r.name, px: p.x, py: p.y };
  });

  const charger = parsedMap.charger
    ? {
        x: Math.round(parsedMap.charger.x * 1000) / 1000,
        y: Math.round(parsedMap.charger.y * 1000) / 1000,
        phi: Math.round((parsedMap.charger.phi || 0) * 1000) / 1000,
        ...(() => {
          const p = worldToOut(parsedMap.charger.x, parsedMap.charger.y);
          return { px: p.x, py: p.y };
        })(),
      }
    : null;

  const virtualWalls = (parsedMap.virtualWalls || []).map((w) => {
    const p1 = worldToOut(w.x1, w.y1);
    const p2 = worldToOut(w.x2, w.y2);
    return [p1.x, p1.y, p2.x, p2.y];
  });

  const mapPolyList = (areas) =>
    (areas || [])
      .filter((a) => Array.isArray(a) && a.length >= 3)
      .map((a) => a.map((pt) => {
        const p = worldToOut(pt.x, pt.y);
        return [p.x, p.y];
      }));

  return {
    mapId: head.mapHeadId,
    imgW: outW,
    imgH: outH,
    srcW,
    srcH,
    minX: head.minX,
    minY: head.minY,
    maxX: head.maxX,
    maxY: head.maxY,
    cropMinX,
    cropMinY,
    cropMaxX,
    cropMaxY,
    scale,
    charger,
    rooms,
    virtualWalls,
    noGoAreas: mapPolyList(parsedMap.noGoAreas),
    noMopAreas: mapPolyList(parsedMap.noMopAreas),
    updatedAt: parsedMap.parsedAt || Date.now(),
    renderedAt: Date.now(),
  };
}

function rdpSimplify(pts, epsilon) {
  if (pts.length <= 2 || epsilon <= 0) return pts;
  const epsSq = epsilon * epsilon;
  const keep = new Uint8Array(pts.length);
  keep[0] = 1;
  keep[pts.length - 1] = 1;

  // Iterative Ramer-Douglas-Peucker to avoid call-stack limits on long trails
  const stack = [[0, pts.length - 1]];
  while (stack.length > 0) {
    const [start, end] = stack.pop();
    if (end - start <= 1) continue;

    const ax = pts[start].x;
    const ay = pts[start].y;
    const dx = pts[end].x - ax;
    const dy = pts[end].y - ay;
    const lenSq = dx * dx + dy * dy;

    let maxDistSq = -1;
    let splitIdx = -1;
    for (let i = start + 1; i < end; i++) {
      const px = pts[i].x - ax;
      const py = pts[i].y - ay;
      let distSq;
      if (lenSq === 0) {
        distSq = px * px + py * py;
      } else {
        const t = Math.max(0, Math.min(1, (px * dx + py * dy) / lenSq));
        const projX = t * dx;
        const projY = t * dy;
        const ex = px - projX;
        const ey = py - projY;
        distSq = ex * ex + ey * ey;
      }
      if (distSq > maxDistSq) {
        maxDistSq = distSq;
        splitIdx = i;
      }
    }

    if (maxDistSq > epsSq && splitIdx !== -1) {
      keep[splitIdx] = 1;
      stack.push([start, splitIdx], [splitIdx, end]);
    }
  }

  const out = [];
  for (let i = 0; i < pts.length; i++) {
    if (keep[i]) out.push(pts[i]);
  }
  return out;
}

// Geometry-preserving, refresh-stable path encoder for HA MQTT attributes (< 16 KB limit).
// Splits at true jumps (>1.5m) and cleaning/navigation mode changes, then applies deterministic
// Ramer-Douglas-Peucker simplification so straight lanes & corners stay crisp and earlier
// segments never shift shape as new points stream in.
function buildStableOverlayPath(srcTrail, worldToOut, maxPts = 600) {
  if (!Array.isArray(srcTrail) || srcTrail.length === 0) return [];

  // 1. Split into contiguous same-mode runs (never dropping jumps or mode transitions)
  const runs = [];
  let curRun = null;
  let prev = null;
  for (const pt of srcTrail) {
    if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) continue;
    const mode = pt.update !== 0 ? 1 : 0;
    const jumped = !prev || Math.hypot(pt.x - prev.x, pt.y - prev.y) > 1.5;

    if (jumped) {
      if (curRun) runs.push(curRun);
      curRun = { mode, jumped: true, pts: [pt] };
    } else if (curRun.pts.length === 1) {
      // Second point of a fresh run determines this segment's mode
      curRun.mode = mode;
      curRun.pts.push(pt);
    } else if (mode !== curRun.mode) {
      runs.push(curRun);
      // Anchor new run at previous point so color transition stays visually connected
      curRun = { mode, jumped: false, pts: [prev, pt] };
    } else {
      curRun.pts.push(pt);
    }
    prev = pt;
  }
  if (curRun) runs.push(curRun);

  // 2. Simplify each run using fixed quantized RDP tolerances (keeps prefix stable across refreshes)
  const epsSteps = [0.04, 0.07, 0.11, 0.16, 0.24, 0.35, 0.5];
  const encodeRuns = (eps) => {
    const out = [];
    for (const run of runs) {
      const simp = eps > 0 ? rdpSimplify(run.pts, eps) : run.pts;
      if (simp.length === 0) continue;
      if (run.jumped) {
        const p0 = worldToOut(simp[0].x, simp[0].y);
        out.push([p0.x, p0.y, 2]);
      }
      for (let i = 1; i < simp.length; i++) {
        const p = worldToOut(simp[i].x, simp[i].y);
        const last = out[out.length - 1];
        // Skip duplicate consecutive pixel coordinates within the same run
        if (last && last[0] === p.x && last[1] === p.y && i < simp.length - 1) continue;
        out.push([p.x, p.y, run.mode]);
      }
    }
    return out;
  };

  // For short trails (<= 120 pts) emit exact points without simplification
  if (srcTrail.length <= 120) {
    return encodeRuns(0);
  }

  let best = null;
  for (const eps of epsSteps) {
    best = encodeRuns(eps);
    if (best.length <= maxPts) return best;
  }

  // Absolute safety cap for extreme marathon sessions: drop oldest completed points beyond maxPts
  // while keeping the start of the kept slice as a moveTo (flag=2) so geometry never warps
  if (best.length > maxPts) {
    const sliced = best.slice(best.length - maxPts);
    sliced[0] = [sliced[0][0], sliced[0][1], 2];
    return sliced;
  }
  return best;
}

// Build compact live SVG overlay payload (robot pose + geometry-preserving segmented path)
// Stays well under Home Assistant's 16 KB attribute limit (~8 KB max for 600 vertices).
function buildLiveOverlay(
  parsedMap,
  { livePath = [], latestPose = null, isCharging = false, isActive = false, battery = null } = {}
) {
  const batteryVal =
    battery !== null && battery !== undefined && Number.isFinite(Number(battery))
      ? Math.round(Number(battery))
      : null;
  if (!parsedMap || !parsedMap.head || !parsedMap.gridRle) {
    return {
      mapId: null,
      isCharging: !!isCharging,
      battery: batteryVal,
      pose: null,
      path: [],
      updatedAt: Date.now(),
    };
  }
  const layout = computeCropLayout(parsedMap);
  const { head, worldToOut } = layout;

  const rawPose = isCharging && parsedMap.charger
    ? parsedMap.charger
    : latestPose || parsedMap.currentPose || null;

  const pose = rawPose
    ? {
        ...(() => {
          const p = worldToOut(rawPose.x, rawPose.y);
          return { px: p.x, py: p.y };
        })(),
        phi: Math.round((rawPose.phi || 0) * 1000) / 1000,
      }
    : null;

  // During active cleaning, only show current run's livePath (never fall back to stale cloud historyPath)
  const srcTrail =
    livePath && livePath.length > 1
      ? livePath
      : isActive
      ? []
      : parsedMap.historyPath || [];
  const path = buildStableOverlayPath(srcTrail, worldToOut, 600);

  return {
    mapId: head.mapHeadId,
    isCharging: !!isCharging,
    battery: batteryVal,
    pose,
    path,
    pointCount: srcTrail.length,
    updatedAt: Date.now(),
  };
}

// Render clean base floorplan occupancy grid PNG with transparent outside background
// so it adapts seamlessly to Home Assistant Light & Dark themes.
function renderMapPng(parsedMap) {
  if (!parsedMap || !parsedMap.head || !parsedMap.gridRle) {
    const pw = 320;
    const ph = 200;
    const rgba = Buffer.alloc(pw * ph * 4); // fully transparent placeholder
    return encodePng(pw, ph, rgba);
  }

  const layout = computeCropLayout(parsedMap);
  const { srcW, srcH, grid, cropMinX, cropMinY, cropMaxX, cropMaxY, scale, outW, outH } = layout;
  // Transparent outside background (alpha = 0) so card/theme background shows through
  const rgba = Buffer.alloc(outW * outH * 4);

  for (let cy = cropMinY; cy <= cropMaxY; cy++) {
    const iy = srcH - 1 - cy;
    const rowOff = iy * srcW;
    const dyBase = (cy - cropMinY) * scale;
    for (let ix = cropMinX; ix <= cropMaxX; ix++) {
      const px = grid[rowOff + ix];
      if (px === 0x00) continue;

      let r = 144, g = 164, b = 174, a = 92; // neutral unassigned floor
      if (px === 0xff) {
        // Wall: medium slate with clean contrast on both light and dark HA themes
        r = 100; g = 116; b = 139; a = 240;
      } else if (px === 0xf7) {
        // Obstacle
        r = 245; g = 158; b = 11; a = 235;
      } else if (px === 0xfd || px === 0xfc) {
        // Carpet
        r = 92; g = 107; b = 192; a = 155;
      } else if (px >= 10 && px <= 109) {
        const roomId = px >= 60 ? px - 50 : px;
        const base = ROOM_PALETTE[roomId % ROOM_PALETTE.length];
        r = base[0]; g = base[1]; b = base[2]; a = 148;
      }

      const dxBase = (ix - cropMinX) * scale;
      for (let sy = 0; sy < scale; sy++) {
        for (let sx = 0; sx < scale; sx++) {
          setPixelRgba(rgba, outW, outH, dxBase + sx, dyBase + sy, r, g, b, a);
        }
      }
    }
  }

  return encodePng(outW, outH, rgba);
}

module.exports = { encodePng, renderMapPng, getRenderGeometry, buildLiveOverlay };
