// Zero-native-dependency RGBA rasterizer + PNG encoder for Home Assistant MQTT Camera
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

function drawCircle(rgba, w, h, cx, cy, radius, r, g, b, a = 255, outlineOnly = false, thickness = 1.5) {
  const rOut = Math.ceil(radius + thickness);
  const r2Max = radius * radius;
  const r2Min = Math.max(0, (radius - thickness) * (radius - thickness));
  for (let dy = -rOut; dy <= rOut; dy++) {
    for (let dx = -rOut; dx <= rOut; dx++) {
      const d2 = dx * dx + dy * dy;
      if (outlineOnly) {
        if (d2 <= r2Max && d2 >= r2Min) blendPixel(rgba, w, h, cx + dx, cy + dy, r, g, b, a);
      } else if (d2 <= r2Max) {
        blendPixel(rgba, w, h, cx + dx, cy + dy, r, g, b, a);
      }
    }
  }
}

function drawLine(rgba, w, h, x0, y0, x1, y1, r, g, b, a = 255, thickness = 1, dashed = false) {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const steps = Math.max(1, Math.ceil(Math.hypot(dx, dy)));
  const rad = Math.floor(thickness / 2);
  for (let i = 0; i <= steps; i++) {
    if (dashed && Math.floor(i / 5) % 2 === 1) continue;
    const x = Math.round(x0 + (dx * i) / steps);
    const y = Math.round(y0 + (dy * i) / steps);
    for (let oy = -rad; oy <= rad; oy++) {
      for (let ox = -rad; ox <= rad; ox++) {
        blendPixel(rgba, w, h, x + ox, y + oy, r, g, b, a);
      }
    }
  }
}

function getRenderGeometry(parsedMap) {
  if (!parsedMap || !parsedMap.head || !parsedMap.gridRle) return null;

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
      x: Math.round((ix - cropMinX) * scale * 10) / 10,
      y: Math.round((cy - cropMinY) * scale * 10) / 10,
    };
  };

  const rooms = (parsedMap.rooms || []).map((r) => {
    const p = worldToOut(r.labelX ?? r.centroidX ?? 0, r.labelY ?? r.centroidY ?? 0);
    return {
      id: r.id,
      name: r.name,
      px: p.x,
      py: p.y,
    };
  });

  const charger = parsedMap.charger
    ? {
        x: Math.round(parsedMap.charger.x * 1000) / 1000,
        y: Math.round(parsedMap.charger.y * 1000) / 1000,
        ...(() => {
          const p = worldToOut(parsedMap.charger.x, parsedMap.charger.y);
          return { px: p.x, py: p.y };
        })(),
      }
    : null;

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
    updatedAt: parsedMap.parsedAt || Date.now(),
  };
}

function renderMapPng(parsedMap, { livePath = [], latestPose = null, isCharging = false } = {}) {
  if (!parsedMap || !parsedMap.head || !parsedMap.gridRle) {
    // Return a minimal dark 320x200 placeholder PNG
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

  const head = parsedMap.head;
  const srcW = head.sizeX;
  const srcH = head.sizeY;
  const grid = rleDecode(parsedMap.gridRle, srcW * srcH);

  // Find tight bounding box of non-outside pixels (in canvas Y-flipped coordinates)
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

  // Choose clean integer scale (2x or 3x up to ~840px) for crisp pixel art
  const maxDim = Math.max(cropW, cropH);
  const scale = maxDim <= 260 ? 3 : maxDim <= 420 ? 2 : 1;
  const outW = cropW * scale;
  const outH = cropH * scale;
  const rgba = Buffer.alloc(outW * outH * 4);

  // Dark slate background (#0f1218)
  for (let i = 0; i < outW * outH; i++) {
    rgba[i * 4] = 15;
    rgba[i * 4 + 1] = 18;
    rgba[i * 4 + 2] = 24;
    rgba[i * 4 + 3] = 255;
  }

  // 1. Paint occupancy grid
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

  const spanX = head.maxX - head.minX || 1;
  const spanY = head.maxY - head.minY || 1;
  const worldToOut = (wx, wy) => {
    const ix = ((wx - head.minX) * srcW) / spanX;
    const iy = ((wy - head.minY) * srcH) / spanY;
    const cy = srcH - 1 - iy;
    return {
      x: (ix - cropMinX) * scale,
      y: (cy - cropMinY) * scale,
    };
  };

  // 2. Virtual walls & no-go areas
  for (const wall of parsedMap.virtualWalls || []) {
    const p1 = worldToOut(wall.x1, wall.y1);
    const p2 = worldToOut(wall.x2, wall.y2);
    drawLine(rgba, outW, outH, p1.x, p1.y, p2.x, p2.y, 239, 68, 68, 230, 2, true);
  }
  for (const area of parsedMap.noGoAreas || []) {
    if (area.length < 4) continue;
    for (let i = 0; i < 4; i++) {
      const a = worldToOut(area[i].x, area[i].y);
      const b = worldToOut(area[(i + 1) % 4].x, area[(i + 1) % 4].y);
      drawLine(rgba, outW, outH, a.x, a.y, b.x, b.y, 239, 68, 68, 220, 2, false);
    }
  }

  // 3. Path (live LAN path color-coded by cleaning vs navigating, or saved history fallback)
  const trail = livePath && livePath.length > 1 ? livePath : parsedMap.historyPath || [];
  let prev = null;
  for (const pt of trail) {
    if (prev && Math.hypot(pt.x - prev.x, pt.y - prev.y) <= 1.5) {
      const a = worldToOut(prev.x, prev.y);
      const b = worldToOut(pt.x, pt.y);
      const isClean = pt.update !== 0;
      if (isClean) {
        drawLine(rgba, outW, outH, a.x, a.y, b.x, b.y, 56, 189, 248, 240, 2, false);
      } else {
        drawLine(rgba, outW, outH, a.x, a.y, b.x, b.y, 251, 191, 36, 200, 1, true);
      }
    }
    prev = pt;
  }

  // 4. Minimal charger dock badge
  if (parsedMap.charger) {
    const c = worldToOut(parsedMap.charger.x, parsedMap.charger.y);
    drawCircle(rgba, outW, outH, c.x, c.y, 9, 15, 23, 42, 255, false);
    drawCircle(rgba, outW, outH, c.x, c.y, 9, 52, 211, 153, 255, true, 2);
    // Minimal bolt
    drawLine(rgba, outW, outH, c.x + 1, c.y - 4, c.x - 2, c.y, 52, 211, 153, 255, 2);
    drawLine(rgba, outW, outH, c.x - 2, c.y, c.x + 2, c.y, 52, 211, 153, 255, 2);
    drawLine(rgba, outW, outH, c.x + 2, c.y, c.x - 1, c.y + 4, 52, 211, 153, 255, 2);
  }

  // 5. Robot marker (snap to charger when charging)
  const pose = isCharging && parsedMap.charger ? parsedMap.charger : latestPose || parsedMap.currentPose;
  if (pose) {
    const r = worldToOut(pose.x, pose.y);
    if (isCharging) {
      drawCircle(rgba, outW, outH, r.x, r.y, 13, 34, 197, 94, 85, false);
    } else {
      drawCircle(rgba, outW, outH, r.x, r.y, 13, 59, 130, 246, 80, false);
    }
    drawCircle(rgba, outW, outH, r.x, r.y, 8, 59, 130, 246, 255, false);
    drawCircle(
      rgba,
      outW,
      outH,
      r.x,
      r.y,
      8,
      isCharging ? 74 : 255,
      isCharging ? 222 : 255,
      isCharging ? 128 : 255,
      255,
      true,
      2
    );
    // Heading indicator dot/tick
    const phi = -(pose.phi || 0);
    const hx = r.x + Math.cos(phi) * 5;
    const hy = r.y + Math.sin(phi) * 5;
    drawLine(rgba, outW, outH, r.x, r.y, hx, hy, 255, 255, 255, 255, 2);
  }

  return encodePng(outW, outH, rgba);
}

module.exports = { encodePng, renderMapPng, getRenderGeometry };
