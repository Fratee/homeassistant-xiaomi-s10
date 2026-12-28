// Zero-native-dependency RGBA floorplan PNG encoder + SVG vector geometry exporter
// for Home Assistant MQTT Camera & Interactive Lovelace Card.
const zlib = require('zlib');
const { rleDecode } = require('./map-parser');

const ROOM_PALETTE = [
  [59, 130, 246],   // blue
  [16, 185, 129],   // emerald
  [168, 85, 247],   // purple
  [245, 158, 11],   // amber
  [236, 72, 153],   // pink
  [6, 182, 212],    // cyan
  [132, 204, 22],   // lime
  [249, 115, 22],   // orange
  [99, 102, 241],   // indigo
  [20, 184, 166],   // teal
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

function blendPixel(rgba, w, h, x, y, r, g, b, a) {
  const ix = Math.round(x);
  const iy = Math.round(y);
  if (ix < 0 || iy < 0 || ix >= w || iy >= h) return;
  const idx = (iy * w + ix) * 4;
  const alpha = a / 255;
  const inv = 1 - alpha;
  rgba[idx] = Math.round(r * alpha + rgba[idx] * inv);
  rgba[idx + 1] = Math.round(g * alpha + rgba[idx + 1] * inv);
  rgba[idx + 2] = Math.round(b * alpha + rgba[idx + 2] * inv);
  rgba[idx + 3] = 255;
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

// Build compact live SVG overlay payload (robot pose + downsampled segmented path)
// Stays well under Home Assistant's 16 KB attribute limit (~5 KB max for 320 points).
function buildLiveOverlay(parsedMap, { livePath = [], latestPose = null, isCharging = false, isActive = false } = {}) {
  if (!parsedMap || !parsedMap.head || !parsedMap.gridRle) {
    return { mapId: null, isCharging: !!isCharging, pose: null, path: [], updatedAt: Date.now() };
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
  const maxPts = 320;
  let sampled = srcTrail;
  if (srcTrail.length > maxPts) {
    sampled = [];
    const step = srcTrail.length / maxPts;
    for (let i = 0; i < maxPts - 1; i++) {
      sampled.push(srcTrail[Math.floor(i * step)]);
    }
    sampled.push(srcTrail[srcTrail.length - 1]);
  }

  // Encode compact [px, py, flag]: 1 = cleaning, 0 = navigating, 2 = jump/moveTo
  const path = [];
  let prev = null;
  for (const pt of sampled) {
    const p = worldToOut(pt.x, pt.y);
    const jumped = prev && Math.hypot(pt.x - prev.x, pt.y - prev.y) > 1.5;
    const flag = !prev || jumped ? 2 : pt.update !== 0 ? 1 : 0;
    path.push([p.x, p.y, flag]);
    prev = pt;
  }

  return {
    mapId: head.mapHeadId,
    isCharging: !!isCharging,
    pose,
    path,
    pointCount: srcTrail.length,
    updatedAt: Date.now(),
  };
}

// Render clean base floorplan occupancy grid PNG (rooms, walls, carpet, obstacles).
// Dynamic overlays (robot, charger, path, virtual walls, no-go/no-mop zones) are rendered
// as crisp SVG vectors in the Lovelace card so they stay razor-sharp at any zoom level.
function renderMapPng(parsedMap) {
  if (!parsedMap || !parsedMap.head || !parsedMap.gridRle) {
    const pw = 320;
    const ph = 200;
    const rgba = Buffer.alloc(pw * ph * 4);
    for (let i = 0; i < pw * ph; i++) {
      rgba[i * 4] = 15;
      rgba[i * 4 + 1] = 18;
      rgba[i * 4 + 2] = 24;
      rgba[i * 4 + 3] = 255;
    }
    return encodePng(pw, ph, rgba);
  }

  const layout = computeCropLayout(parsedMap);
  const { srcW, srcH, grid, cropMinX, cropMinY, cropMaxX, cropMaxY, scale, outW, outH } = layout;
  const rgba = Buffer.alloc(outW * outH * 4);

  // Dark slate background (#0f1218)
  for (let i = 0; i < outW * outH; i++) {
    rgba[i * 4] = 15;
    rgba[i * 4 + 1] = 18;
    rgba[i * 4 + 2] = 24;
    rgba[i * 4 + 3] = 255;
  }

  for (let cy = cropMinY; cy <= cropMaxY; cy++) {
    const iy = srcH - 1 - cy;
    const rowOff = iy * srcW;
    const dyBase = (cy - cropMinY) * scale;
    for (let ix = cropMinX; ix <= cropMaxX; ix++) {
      const px = grid[rowOff + ix];
      if (px === 0x00) continue;

      let r = 45, g = 60, b = 82, a = 230;
      if (px === 0xff) {
        r = 148; g = 163; b = 184; a = 255;
      } else if (px === 0xf7) {
        r = 245; g = 158; b = 11; a = 255;
      } else if (px === 0xfd || px === 0xfc) {
        r = 99; g = 102; b = 241; a = 180;
      } else if (px >= 10 && px <= 109) {
        const roomId = px >= 60 ? px - 50 : px;
        const base = ROOM_PALETTE[roomId % ROOM_PALETTE.length];
        r = base[0]; g = base[1]; b = base[2]; a = 115;
      }

      const dxBase = (ix - cropMinX) * scale;
      for (let sy = 0; sy < scale; sy++) {
        for (let sx = 0; sx < scale; sx++) {
          blendPixel(rgba, outW, outH, dxBase + sx, dyBase + sy, r, g, b, a);
        }
      }
    }
  }

  return encodePng(outW, outH, rgba);
}

module.exports = { encodePng, renderMapPng, getRenderGeometry, buildLiveOverlay };
