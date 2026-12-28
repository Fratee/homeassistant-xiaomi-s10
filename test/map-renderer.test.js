const assert = require('assert');
const { rleEncode } = require('../src/map-parser');
const { renderMapPng, getRenderGeometry, buildLiveOverlay } = require('../src/map-renderer');

const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

// 1. Placeholder PNG when no map is cached
const placeholder = renderMapPng(null);
assert.strictEqual(Buffer.compare(placeholder.subarray(0, 8), PNG_SIG), 0, 'Placeholder must be valid PNG');
assert.strictEqual(placeholder.readUInt32BE(16), 320);
assert.strictEqual(placeholder.readUInt32BE(20), 200);

// 2. Synthetic floorplan with rooms, walls, charger, live cleaning + nav path, robot pose
const w = 60;
const h = 50;
const grid = new Uint8Array(w * h);
for (let y = 10; y <= 39; y++) {
  for (let x = 10; x <= 49; x++) {
    const border = y === 10 || y === 39 || x === 10 || x === 49;
    grid[y * w + x] = border ? 0xff : x < 30 ? 10 : 11;
  }
}

const map = {
  head: { mapHeadId: 1, sizeX: w, sizeY: h, minX: -3, minY: -2.5, maxX: 3, maxY: 2.5, resolution: 0.1 },
  gridRle: rleEncode(grid),
  rooms: [
    { id: 10, name: 'Toilet' },
    { id: 11, name: 'Kitchen' },
  ],
  charger: { x: -1.0, y: 0.0, phi: 0 },
  virtualWalls: [{ x1: 0, y1: -1, x2: 0, y2: 1 }],
  noGoAreas: [[{ x: -1, y: -1 }, { x: 0, y: -1 }, { x: 0, y: 0 }, { x: -1, y: 0 }]],
  noMopAreas: [[{ x: 0.5, y: 0.5 }, { x: 1.5, y: 0.5 }, { x: 1.5, y: 1.5 }, { x: 0.5, y: 1.5 }]],
};

const livePath = [
  { x: -1.0, y: 0.0, update: 0 },
  { x: 0.0, y: 0.0, update: 0 },
  { x: 0.5, y: 0.5, update: 1 },
  { x: 1.0, y: 0.5, update: 1 },
];

const png = renderMapPng(map, { livePath, latestPose: { x: 1.0, y: 0.5, phi: 1.57 }, isCharging: false });
assert.strictEqual(Buffer.compare(png.subarray(0, 8), PNG_SIG), 0, 'Rendered map must be valid PNG');
assert.ok(png.readUInt32BE(16) > 50, 'PNG width > 50');
assert.ok(png.readUInt32BE(20) > 50, 'PNG height > 50');
assert.ok(png.length > 500, 'PNG has meaningful payload');

const pngCharging = renderMapPng(map, { livePath, latestPose: { x: 1.0, y: 0.5, phi: 1.57 }, isCharging: true });
assert.strictEqual(Buffer.compare(pngCharging.subarray(0, 8), PNG_SIG), 0, 'Charging PNG valid');

// 3. Verify getRenderGeometry matches PNG dimensions & pixelToWorld inverse math
const geom = getRenderGeometry(map);
assert.strictEqual(geom.imgW, png.readUInt32BE(16), 'geom.imgW matches PNG width');
assert.strictEqual(geom.imgH, png.readUInt32BE(20), 'geom.imgH matches PNG height');
assert.strictEqual(geom.rooms.length, 2, 'geom includes both rooms');

// Invert charger pixel -> world (same formula as lovelace/xiaomi-s10-card.js)
const spanX = geom.maxX - geom.minX;
const spanY = geom.maxY - geom.minY;
const ix = geom.charger.px / geom.scale + geom.cropMinX;
const cy = geom.charger.py / geom.scale + geom.cropMinY;
const iy = geom.srcH - 1 - cy;
const backX = (ix * spanX) / geom.srcW + geom.minX;
const backY = (iy * spanY) / geom.srcH + geom.minY;
assert.ok(Math.abs(backX - map.charger.x) < 0.02, `backX mismatch: ${backX} vs ${map.charger.x}`);
assert.ok(Math.abs(backY - map.charger.y) < 0.02, `backY mismatch: ${backY} vs ${map.charger.y}`);
assert.strictEqual(geom.virtualWalls.length, 1, 'geom exports virtualWalls');
assert.strictEqual(geom.noGoAreas.length, 1, 'geom exports noGoAreas');
assert.strictEqual(geom.noMopAreas.length, 1, 'geom exports noMopAreas');

// 4. Verify live vector overlay payload (pose, segmented path, charging snap, <16KB)
const overlayActive = buildLiveOverlay(map, { livePath, latestPose: { x: 1.0, y: 0.5, phi: 1.57 }, isCharging: false });
assert.strictEqual(overlayActive.path.length, 4);
assert.strictEqual(overlayActive.path[0][2], 2, 'first point is moveTo');
assert.strictEqual(overlayActive.path[1][2], 0, 'nav segment flag=0');
assert.strictEqual(overlayActive.path[2][2], 1, 'clean segment flag=1');
assert.ok(JSON.stringify(overlayActive).length < 16000, 'overlay fits easily in HA attribute limit');

const overlayCharging = buildLiveOverlay(map, { livePath, latestPose: { x: 1.0, y: 0.5, phi: 1.57 }, isCharging: true });
assert.strictEqual(overlayCharging.pose.px, geom.charger.px, 'charging pose snaps to charger px');
assert.strictEqual(overlayCharging.pose.py, geom.charger.py, 'charging pose snaps to charger py');

console.log(`ALL MAP RENDERER TESTS PASSED! (rendered ${png.readUInt32BE(16)}x${png.readUInt32BE(20)}, ${png.length} bytes)`);
