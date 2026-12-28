const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const protobuf = require('protobufjs');

const PROTO_PATH = path.join(__dirname, 'RobotMap.proto');
const protoRoot = protobuf.loadSync(PROTO_PATH);
const RobotMapType = protoRoot.lookupType('RobotMap');

// Models whose derived MD5 map key is used as raw 16-byte hex rather than uppercase middle-16 ASCII
const ENCRYPT_KEY_TYPE_HEX_MODELS = new Set([
  'v1', 'v2', 'v3', 'v13', 'v14', 'v15', 'v17', 'v18', 'v19',
  'sz02', 'tr', 'eu', 'b106', 'c101', 'c101eu', 'c103', 'c104',
  'cmv3', 'd106gl', 'v48', 'v49', 'v60', 'a2403', 'a2404', 'a2509',
]);

const MODEL_CODE_ALIASES = {
  b106bk: 'b106',
  b106eu: 'b106',
  b106tr: 'b106',
};

const POSITION_UNKNOWN = 1100;
const VIRTUALWALL_TYPE_WALL = 2;
const VIRTUALWALL_TYPE_NO_GO = 3;
const VIRTUALWALL_TYPE_NO_MOP = 6;

const ROOM_MIN = 10;
const ROOM_MAX = 59;
const SELECTED_ROOM_MIN = 60;
const SELECTED_ROOM_MAX = 109;

function modelCode(model) {
  const suffix = String(model || '').split('.').pop().toLowerCase();
  return MODEL_CODE_ALIASES[suffix] || suffix;
}

function isEncryptKeyTypeHexModel(model) {
  return ENCRYPT_KEY_TYPE_HEX_MODELS.has(modelCode(model));
}

function isZlibHeader(buf) {
  return buf && buf.length >= 2 && buf[0] === 0x78 && (buf[1] === 0x9c || buf[1] === 0x01 || buf[1] === 0xda);
}

function isBase64Text(buf) {
  if (!buf || buf.length === 0) return false;
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i];
    const ok =
      (b >= 65 && b <= 90) || // A-Z
      (b >= 97 && b <= 122) || // a-z
      (b >= 48 && b <= 57) || // 0-9
      b === 43 || b === 47 || b === 61 || // + / =
      b === 10 || b === 13 || b === 32 || b === 9; // whitespace
    if (!ok) return false;
  }
  return true;
}

function aesEcbEncryptString(dataStr, keyStr) {
  const keyBuf = Buffer.from(keyStr, 'utf8');
  const cipher = crypto.createCipheriv('aes-128-ecb', keyBuf, null);
  cipher.setAutoPadding(true);
  const enc = Buffer.concat([cipher.update(Buffer.from(dataStr, 'utf8')), cipher.final()]);
  return enc.toString('base64');
}

function genMd5Key({ wifiSn, ownerId, deviceId, model, deviceMac }) {
  const inputs = { wifiSn, ownerId, deviceId, model, deviceMac };
  for (const [k, v] of Object.entries(inputs)) {
    if (!v || typeof v !== 'string') {
      throw new Error(`Missing or invalid map decryption parameter: ${k}`);
    }
  }
  const macClean = deviceMac.toLowerCase().replace(/:/g, '');
  let tempModel = model.split('.').pop().toLowerCase();
  if (tempModel.length === 2) tempModel = '00' + tempModel;
  else if (tempModel.length === 3) tempModel = '0' + tempModel;
  else if (tempModel.length > 4) tempModel = tempModel.slice(-4);

  const tempKey = macClean + tempModel;
  if (tempKey.length !== 16) {
    throw new Error(`Unexpected intermediate AES key length (${tempKey.length}) from MAC + model`);
  }

  const tempString = [wifiSn, ownerId, deviceId].join('+');
  const aesKeyB64 = aesEcbEncryptString(tempString, tempKey);
  const md5Hex = crypto.createHash('md5').update(aesKeyB64, 'utf8').digest('hex');

  if (isEncryptKeyTypeHexModel(model)) {
    return { keyBuf: Buffer.from(md5Hex, 'hex'), keyHex: md5Hex, isHex: true };
  }
  const asciiKey = md5Hex.slice(8, -8).toUpperCase();
  return { keyBuf: Buffer.from(asciiKey, 'utf8'), keyHex: asciiKey, isHex: false };
}

function decryptIjaiPayload(rawBuf, cryptoParams) {
  let cipherBuf = Buffer.isBuffer(rawBuf) ? rawBuf : Buffer.from(rawBuf);
  if (!cipherBuf.length) throw new Error('IJAI map payload is empty');

  if (isBase64Text(cipherBuf)) {
    const compact = cipherBuf.toString('ascii').replace(/\s+/g, '');
    if (compact.length < 10) throw new Error('IJAI base64 map payload is too short');
    cipherBuf = Buffer.from(compact, 'base64');
  }
  if (cipherBuf.length % 16 !== 0) {
    throw new Error(`IJAI ciphertext length (${cipherBuf.length}) is not a multiple of 16 bytes`);
  }

  const { keyBuf } = genMd5Key(cryptoParams);
  const decipher = crypto.createDecipheriv('aes-128-ecb', keyBuf, null);
  decipher.setAutoPadding(true);

  let decrypted;
  try {
    decrypted = Buffer.concat([decipher.update(cipherBuf), decipher.final()]);
  } catch (err) {
    throw new Error(`IJAI map AES decryption failed (wrong key or truncated payload): ${err.message}`);
  }

  const hexStr = decrypted.toString('utf8').trim();
  if (!/^[0-9a-fA-F]+$/.test(hexStr) || hexStr.length % 2 !== 0) {
    throw new Error('IJAI decrypted map payload is not valid hex text');
  }
  return Buffer.from(hexStr, 'hex');
}

function unpackMap(rawBuf, cryptoParams) {
  const buf = Buffer.isBuffer(rawBuf) ? rawBuf : Buffer.from(rawBuf);
  if (!buf.length) throw new Error('Empty map payload');

  // Unencrypted zlib payload
  if (isZlibHeader(buf)) {
    return zlib.inflateSync(buf);
  }
  // Already-unpacked protobuf
  if (buf[0] === 0x08) {
    return buf;
  }

  const decrypted = decryptIjaiPayload(buf, cryptoParams);
  if (isZlibHeader(decrypted)) {
    return zlib.inflateSync(decrypted);
  }

  // Fallback for models that add an inner base64 layer after AES
  if (isBase64Text(decrypted)) {
    const inner = Buffer.from(decrypted.toString('ascii').replace(/\s+/g, ''), 'base64');
    if (isZlibHeader(inner)) return zlib.inflateSync(inner);
    if (inner[0] === 0x08) return inner;
  }
  return decrypted;
}

// Run-length encode grid bytes as flat [val, count, val, count, ...] for compact JSON & fast canvas decode
function rleEncode(bytes) {
  const out = [];
  if (!bytes || bytes.length === 0) return out;
  let prev = bytes[0];
  let count = 1;
  for (let i = 1; i < bytes.length; i++) {
    const cur = bytes[i];
    if (cur === prev) {
      count++;
    } else {
      out.push(prev, count);
      prev = cur;
      count = 1;
    }
  }
  out.push(prev, count);
  return out;
}

function rleDecode(rle, expectedLen) {
  const out = new Uint8Array(expectedLen);
  let offset = 0;
  for (let i = 0; i < rle.length; i += 2) {
    const val = rle[i];
    const count = rle[i + 1];
    out.fill(val, offset, offset + count);
    offset += count;
  }
  return out;
}

function parseRobotMap(protobufBuf) {
  const msg = RobotMapType.decode(protobufBuf);
  const obj = RobotMapType.toObject(msg, {
    defaults: true,
    bytes: Buffer,
  });

  const head = obj.mapHead;
  if (!head || !head.sizeX || !head.sizeY) {
    throw new Error('Incomplete IJAI map frame: missing or invalid mapHead');
  }
  const pixels = obj.mapData?.mapData;
  const expectedSize = head.sizeX * head.sizeY;
  if (!pixels || pixels.length < expectedSize) {
    throw new Error(
      `Truncated IJAI map raster: got ${pixels ? pixels.length : 0} bytes for ${head.sizeX}x${head.sizeY}`
    );
  }

  const width = head.sizeX;
  const height = head.sizeY;
  const spanX = head.maxX - head.minX;
  const spanY = head.maxY - head.minY;
  const scaleX = spanX > 0 ? width / spanX : 1 / (head.resolution || 0.05);
  const scaleY = spanY > 0 ? height / spanY : 1 / (head.resolution || 0.05);

  const imgToWorldX = (ix) => ix / scaleX + head.minX;
  const imgToWorldY = (iy) => iy / scaleY + head.minY;

  // Scan pixel grid for room bounding boxes & centroids
  const roomStats = new Map();
  const cleanedRooms = new Set();

  for (let iy = 0; iy < height; iy++) {
    const rowOff = iy * width;
    for (let ix = 0; ix < width; ix++) {
      const px = pixels[rowOff + ix];
      let roomId = null;
      if (px >= ROOM_MIN && px <= ROOM_MAX) {
        roomId = px;
      } else if (px >= SELECTED_ROOM_MIN && px <= SELECTED_ROOM_MAX) {
        roomId = px - SELECTED_ROOM_MIN + ROOM_MIN;
        cleanedRooms.add(roomId);
      }
      if (roomId !== null) {
        let st = roomStats.get(roomId);
        if (!st) {
          st = { minX: ix, minY: iy, maxX: ix, maxY: iy, sumX: 0, sumY: 0, count: 0 };
          roomStats.set(roomId, st);
        }
        if (ix < st.minX) st.minX = ix;
        if (iy < st.minY) st.minY = iy;
        if (ix > st.maxX) st.maxX = ix;
        if (iy > st.maxY) st.maxY = iy;
        st.sumX += ix;
        st.sumY += iy;
        st.count++;
      }
    }
  }

  // Merge room metadata from roomDataInfo
  const metaById = new Map();
  for (const r of obj.roomDataInfo || []) {
    metaById.set(r.roomId, r);
  }

  const rooms = [];
  const allRoomIds = new Set([...roomStats.keys(), ...metaById.keys()]);
  for (const id of Array.from(allRoomIds).sort((a, b) => a - b)) {
    const st = roomStats.get(id);
    const meta = metaById.get(id);
    const cx = st ? imgToWorldX(st.sumX / st.count) : meta?.roomNamePost?.x ?? 0;
    const cy = st ? imgToWorldY(st.sumY / st.count) : meta?.roomNamePost?.y ?? 0;
    rooms.push({
      id,
      name: (meta && meta.roomName) || `Room ${id}`,
      colorId: meta?.colorId ?? id,
      cleaned: cleanedRooms.has(id),
      pixelCount: st ? st.count : 0,
      labelX: meta?.roomNamePost?.x || cx,
      labelY: meta?.roomNamePost?.y || cy,
      centroidX: cx,
      centroidY: cy,
      bounds: st
        ? {
            minX: imgToWorldX(st.minX),
            minY: imgToWorldY(st.minY),
            maxX: imgToWorldX(st.maxX),
            maxY: imgToWorldY(st.maxY),
          }
        : null,
    });
  }

  // Virtual walls, no-go, no-mop
  const virtualWalls = [];
  const noGoAreas = [];
  const noMopAreas = [];
  for (const vw of obj.virtualWalls || []) {
    const pts = vw.points || [];
    if (pts.length < 4) continue;
    if (vw.type === VIRTUALWALL_TYPE_WALL) {
      virtualWalls.push({ x1: pts[0].x, y1: pts[0].y, x2: pts[2].x, y2: pts[2].y });
    } else if (vw.type === VIRTUALWALL_TYPE_NO_GO) {
      noGoAreas.push(pts.slice(0, 4).map((p) => ({ x: p.x, y: p.y })));
    } else if (vw.type === VIRTUALWALL_TYPE_NO_MOP) {
      noMopAreas.push(pts.slice(0, 4).map((p) => ({ x: p.x, y: p.y })));
    }
  }

  const zones = [];
  for (const area of obj.areasInfo || []) {
    const pts = area.points || [];
    if (pts.length >= 3) {
      zones.push({ x1: pts[0].x, y1: pts[0].y, x2: pts[2].x, y2: pts[2].y });
    }
  }

  let gotoPoint = null;
  for (const nav of obj.navigationPoints || []) {
    if (nav.status === 0 && nav.pointType === 1 && nav.x !== POSITION_UNKNOWN && nav.y !== POSITION_UNKNOWN) {
      gotoPoint = { x: nav.x, y: nav.y, phi: nav.phi };
      break;
    }
  }

  const charger =
    obj.chargeStation && (obj.chargeStation.x !== 0 || obj.chargeStation.y !== 0 || obj.chargeStation.phi !== 0)
      ? { x: obj.chargeStation.x, y: obj.chargeStation.y, phi: obj.chargeStation.phi }
      : null;

  const currentPose =
    obj.currentPose && (obj.currentPose.x !== 0 || obj.currentPose.y !== 0 || obj.currentPose.poseId !== 0)
      ? {
          poseId: obj.currentPose.poseId,
          update: obj.currentPose.update,
          x: obj.currentPose.x,
          y: obj.currentPose.y,
          phi: obj.currentPose.phi,
        }
      : null;

  const historyPath = (obj.historyPose?.points || []).map((p) => ({
    x: p.x,
    y: p.y,
    update: p.update,
  }));

  const gridSlice = pixels.subarray(0, expectedSize);

  return {
    version: 1,
    parsedAt: Date.now(),
    mapType: obj.mapType,
    head: {
      mapHeadId: head.mapHeadId,
      sizeX: width,
      sizeY: height,
      minX: head.minX,
      minY: head.minY,
      maxX: head.maxX,
      maxY: head.maxY,
      resolution: head.resolution || 0.05,
    },
    gridRle: rleEncode(gridSlice),
    rooms,
    charger,
    currentPose,
    historyPath,
    virtualWalls,
    noGoAreas,
    noMopAreas,
    zones,
    gotoPoint,
    mapInfo: (obj.mapInfo || []).map((m) => ({ mapHeadId: m.mapHeadId, mapName: m.mapName })),
  };
}

function decodeAndParseMap(rawBuf, cryptoParams) {
  const protoBuf = unpackMap(rawBuf, cryptoParams);
  return parseRobotMap(protoBuf);
}

// Local map cache helpers (strictly confined to data/maps/)
const SAFE_MAP_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

function sanitizeMapId(mapId) {
  const idStr = String(mapId ?? '').trim();
  if (!SAFE_MAP_ID_RE.test(idStr)) return null;
  return idStr;
}

function getMapsDir(dataDir) {
  const mapsDir = path.resolve(dataDir, 'maps');
  const rawDir = path.resolve(mapsDir, 'raw');
  fs.mkdirSync(rawDir, { recursive: true });
  return { mapsDir, rawDir };
}

function saveCachedMap(dataDir, mapId, parsedMap, rawBuf = null) {
  const { mapsDir, rawDir } = getMapsDir(dataDir);
  const idStr = sanitizeMapId(mapId || parsedMap.head?.mapHeadId || 'current');
  if (!idStr) {
    throw new Error('Invalid mapId: only alphanumeric, underscore, and hyphen characters are allowed');
  }
  const jsonPath = path.resolve(mapsDir, `${idStr}.json`);
  if (!jsonPath.startsWith(mapsDir + path.sep)) {
    throw new Error('Invalid map path');
  }
  fs.writeFileSync(jsonPath, JSON.stringify(parsedMap), 'utf8');
  if (rawBuf) {
    const rawPath = path.resolve(rawDir, `${idStr}.bin`);
    if (!rawPath.startsWith(rawDir + path.sep)) {
      throw new Error('Invalid raw map path');
    }
    fs.writeFileSync(rawPath, rawBuf);
  }
  return jsonPath;
}

function loadCachedMap(dataDir, mapId) {
  const idStr = sanitizeMapId(mapId);
  if (!idStr) return null;
  const { mapsDir } = getMapsDir(dataDir);
  const jsonPath = path.resolve(mapsDir, `${idStr}.json`);
  if (!jsonPath.startsWith(mapsDir + path.sep)) return null;
  if (!fs.existsSync(jsonPath)) return null;
  return JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
}

function listCachedMaps(dataDir) {
  const { mapsDir } = getMapsDir(dataDir);
  if (!fs.existsSync(mapsDir)) return [];
  return fs
    .readdirSync(mapsDir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => f.replace(/\.json$/, ''));
}

function deleteCachedMap(dataDir, mapId) {
  const idStr = sanitizeMapId(mapId);
  if (!idStr) return false;
  const { mapsDir, rawDir } = getMapsDir(dataDir);
  const jsonPath = path.resolve(mapsDir, `${idStr}.json`);
  const rawPath = path.resolve(rawDir, `${idStr}.bin`);
  let deleted = false;
  if (jsonPath.startsWith(mapsDir + path.sep) && fs.existsSync(jsonPath)) {
    fs.unlinkSync(jsonPath);
    deleted = true;
  }
  if (rawPath.startsWith(rawDir + path.sep) && fs.existsSync(rawPath)) {
    fs.unlinkSync(rawPath);
  }
  return deleted;
}

module.exports = {
  RobotMapType,
  genMd5Key,
  aesEcbEncryptString,
  decryptIjaiPayload,
  unpackMap,
  parseRobotMap,
  decodeAndParseMap,
  rleEncode,
  rleDecode,
  saveCachedMap,
  loadCachedMap,
  listCachedMaps,
  deleteCachedMap,
  sanitizeMapId,
  isEncryptKeyTypeHexModel,
};
