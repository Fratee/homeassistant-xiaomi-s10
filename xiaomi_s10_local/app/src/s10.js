// High-level MIoT driver for Xiaomi Robot Vacuum S10 (ijai.vacuum.v17)
// Spec: urn:miot-spec-v2:device:vacuum:0000A006:ijai-v17:2

const STATUS_MAP = {
  0: 'Sleep',
  1: 'Idle',
  2: 'Paused',
  3: 'Returning to Dock',
  4: 'Charging',
  5: 'Sweeping',
  6: 'Sweeping & Mopping',
  7: 'Mopping',
  8: 'Upgrading',
};

const ACTIVE_STATUSES = new Set([3, 5, 6, 7]);

const MODE_MAP = {
  0: 'Sweep',
  1: 'Sweep & Mop',
  2: 'Mop',
};

const SWEEP_TYPE_MAP = {
  0: 'Global',
  1: 'Mop',
  2: 'Edge',
  3: 'Area',
  4: 'Point',
  5: 'Remote',
  6: 'Explore',
  7: 'Room',
  8: 'Floor',
};

const SUCTION_MAP = {
  0: 'Silent',
  1: 'Standard',
  2: 'Medium',
  3: 'Turbo',
};

const WATER_MAP = {
  0: 'Low',
  1: 'Medium',
  2: 'High',
};

const MOP_ROUTE_MAP = {
  0: 'S-Pattern',
  1: 'Y-Pattern',
};

const DOOR_STATE_MAP = {
  0: 'None',
  1: 'Dust Box',
  2: 'Water Tank',
  3: '2-in-1 Tank',
};

const CLOTH_STATE_MAP = {
  0: 'Not Attached',
  1: 'Attached',
};

const INFO_FAULT_CODES = {
  0: 'OK',
  2100: 'OK',
  2101: 'Active',
  2102: 'Returning to Dock',
  2103: 'Charging',
  2104: 'Paused',
  2105: 'Fully Charged',
};

const ERROR_FAULT_CODES = {
  500: 'LiDAR / radar error',
  501: 'Wheels suspended or stuck',
  502: 'Low battery',
  503: 'Dust box / tank not installed',
  507: 'Uneven floor / tilt error',
  508: 'Cliff sensor triggered',
  509: 'Bumper stuck',
  510: 'Unable to return to dock',
  511: 'Inside restricted area',
  512: 'Mop pad / bracket error',
  513: 'Laser sensor blocked',
  514: 'Side brush entangled',
  515: 'Main brush entangled',
  516: 'Filter clogged',
  521: 'Water tank empty',
};

const CONSUMABLE_INDEX = {
  main: 1,
  side: 2,
  hepa: 3,
  mop: 4,
};

const DIRECTION_MAP = {
  forward: 1,
  left: 2,
  right: 3,
  back: 4,
  stop: 5,
  exit: 10,
};

const STATUS_PROPERTIES = [
  { key: 'status', siid: 2, piid: 1 },
  { key: 'fault', siid: 2, piid: 2 },
  { key: 'mode', siid: 2, piid: 4 },
  { key: 'sweepType', siid: 2, piid: 8 },
  { key: 'battery', siid: 3, piid: 1 },
  { key: 'alarm', siid: 4, piid: 1 },
  { key: 'volume', siid: 4, piid: 2 },
  { key: 'repeatClean', siid: 7, piid: 1 },
  { key: 'doorState', siid: 7, piid: 3 },
  { key: 'clothState', siid: 7, piid: 4 },
  { key: 'suction', siid: 7, piid: 5 },
  { key: 'waterLevel', siid: 7, piid: 6 },
  { key: 'mopRoute', siid: 7, piid: 7 },
  { key: 'sideBrushLife', siid: 7, piid: 8 },
  { key: 'sideBrushHours', siid: 7, piid: 9 },
  { key: 'mainBrushLife', siid: 7, piid: 10 },
  { key: 'mainBrushHours', siid: 7, piid: 11 },
  { key: 'hepaLife', siid: 7, piid: 12 },
  { key: 'hepaHours', siid: 7, piid: 13 },
  { key: 'mopLife', siid: 7, piid: 14 },
  { key: 'mopHours', siid: 7, piid: 15 },
  { key: 'cleaningTime', siid: 7, piid: 22 },
  { key: 'cleaningArea', siid: 7, piid: 23 },
  { key: 'curLang', siid: 7, piid: 21 },
  { key: 'carpetBoost', siid: 7, piid: 44 },
  { key: 'multiPropVacuum', siid: 7, piid: 45 },
  { key: 'carpetAvoid', siid: 7, piid: 47 },
  { key: 'mapEncrypt', siid: 7, piid: 55 },
  { key: 'rememberMap', siid: 10, piid: 1 },
  { key: 'curMapId', siid: 10, piid: 2 },
  { key: 'mapNum', siid: 10, piid: 3 },
  { key: 'buildMapState', siid: 10, piid: 14 },
  { key: 'hasNewMap', siid: 10, piid: 19 },
  { key: 'dndEnable', siid: 12, piid: 1 },
  { key: 'dndStartHour', siid: 12, piid: 2 },
  { key: 'dndStartMinute', siid: 12, piid: 3 },
  { key: 'dndEndHour', siid: 12, piid: 4 },
  { key: 'dndEndMinute', siid: 12, piid: 5 },
];

function decodeFault(code) {
  if (code === null || code === undefined) return { isError: false, text: 'OK' };
  if (INFO_FAULT_CODES[code]) return { isError: false, text: INFO_FAULT_CODES[code] };
  if (ERROR_FAULT_CODES[code]) return { isError: true, text: ERROR_FAULT_CODES[code] };
  if (code >= 2100 && code < 2200) return { isError: false, text: `Status ${code}` };
  return { isError: true, text: `Error ${code}` };
}

function parseJsonOutValue(actionRes, expectedPiid) {
  const out = actionRes?.out;
  if (!Array.isArray(out)) return null;
  const entry = expectedPiid ? out.find((o) => o.piid === expectedPiid) : out[0];
  if (!entry || typeof entry.value !== 'string') return null;
  try {
    return JSON.parse(entry.value);
  } catch (_) {
    return null;
  }
}

// Extract wifi_info_sn and owner_id from P7.45 (e.g. "..., \"000000SD0000A00000;1000000001\", ...")
function parseMultiPropWifiOwner(rawStr) {
  if (typeof rawStr !== 'string') return { wifiSn: null, ownerId: null };
  try {
    const arr = JSON.parse(rawStr);
    if (Array.isArray(arr)) {
      for (const item of arr) {
        if (typeof item === 'string' && item.includes(';')) {
          const [sn, owner] = item.split(';');
          if (sn && owner && /^\d+$/.test(owner)) {
            return { wifiSn: sn.trim(), ownerId: owner.trim() };
          }
        }
      }
    }
  } catch (_) {
    // ignore parse failure
  }
  return { wifiSn: null, ownerId: null };
}

// Parse A10.12 get-cur-path output: "[first_poseid_or_ts, x, y, phi, update, ...]"
function parseCurPathArray(rawVal, startIndex = 0) {
  let arr = rawVal;
  if (typeof rawVal === 'string') {
    try {
      arr = JSON.parse(rawVal);
    } catch (_) {
      return { firstPoseId: 0, points: [] };
    }
  }
  if (!Array.isArray(arr) || arr.length === 0) {
    return { firstPoseId: 0, points: [] };
  }
  const firstPoseId = Number(arr[0]) || 0;
  const points = [];
  // Each pose tuple after index 0 is 4 values: [x, y, phi, update]
  for (let i = 1; i + 3 < arr.length; i += 4) {
    const x = Number(arr[i]);
    const y = Number(arr[i + 1]);
    const phi = Number(arr[i + 2]);
    const update = Number(arr[i + 3]);
    if (Number.isFinite(x) && Number.isFinite(y)) {
      points.push({
        index: startIndex + points.length,
        poseId: firstPoseId + points.length,
        x,
        y,
        phi: Number.isFinite(phi) ? phi : 0,
        update: Number.isFinite(update) ? update : 1,
      });
    }
  }
  return { firstPoseId, points };
}

const RESTRICT_COORD_LIMIT = 50;
const RESTRICT_MAX_ITEMS = 50;

function assertValidCoord(val, label = 'coordinate') {
  const n = Number(val);
  if (!Number.isFinite(n) || Math.abs(n) > RESTRICT_COORD_LIMIT) {
    throw new Error(`Invalid ${label}: must be a finite number within ±${RESTRICT_COORD_LIMIT}m`);
  }
  return n;
}

function normalizePolygonArea(area) {
  if (Array.isArray(area)) {
    if (area.length !== 4) {
      throw new Error('Restricted area polygon must contain exactly 4 points');
    }
    return area.map((pt) => ({
      x: assertValidCoord(pt?.x, 'area x'),
      y: assertValidCoord(pt?.y, 'area y'),
    }));
  }
  if (area && typeof area === 'object') {
    const x1 = assertValidCoord(area.x1, 'area x1');
    const y1 = assertValidCoord(area.y1, 'area y1');
    const x2 = assertValidCoord(area.x2, 'area x2');
    const y2 = assertValidCoord(area.y2, 'area y2');
    const minX = Math.min(x1, x2);
    const maxX = Math.max(x1, x2);
    const minY = Math.min(y1, y2);
    const maxY = Math.max(y1, y2);
    // Matches IJAI RobotMap.proto counter-clockwise corner order
    return [
      { x: minX, y: maxY },
      { x: minX, y: minY },
      { x: maxX, y: minY },
      { x: maxX, y: maxY },
    ];
  }
  throw new Error('Invalid restricted area entry');
}

function normalizeRestrictedAreas({ virtualWalls = [], noGoAreas = [], noMopAreas = [] } = {}) {
  if (!Array.isArray(virtualWalls) || !Array.isArray(noGoAreas) || !Array.isArray(noMopAreas)) {
    throw new Error('virtualWalls, noGoAreas, and noMopAreas must be arrays');
  }
  const total = virtualWalls.length + noGoAreas.length + noMopAreas.length;
  if (total > RESTRICT_MAX_ITEMS) {
    throw new Error(`Too many restricted items (max ${RESTRICT_MAX_ITEMS})`);
  }

  const walls = virtualWalls.map((w) => {
    const x1 = assertValidCoord(w?.x1, 'wall x1');
    const y1 = assertValidCoord(w?.y1, 'wall y1');
    const x2 = assertValidCoord(w?.x2, 'wall x2');
    const y2 = assertValidCoord(w?.y2, 'wall y2');
    if (Math.hypot(x2 - x1, y2 - y1) < 0.05) {
      throw new Error('Virtual wall is too short (min 0.05m)');
    }
    return { x1, y1, x2, y2 };
  });

  const noGo = noGoAreas.map(normalizePolygonArea);
  const noMop = noMopAreas.map(normalizePolygonArea);
  return { virtualWalls: walls, noGoAreas: noGo, noMopAreas: noMop };
}

// Serialize IJAI P9.3 restrict-points JSON array string:
// [count, "id_type_x1_y1_...", ...]
// Types match RobotMap.proto DeviceAreaDataInfo.type: 2=virtual wall, 3=no-go area, 6=no-mop area
function serializeRestrictPoints(input = {}) {
  const { virtualWalls, noGoAreas, noMopAreas } = normalizeRestrictedAreas(input);
  const fmt = (n) => Number(n).toFixed(3);
  const items = [];
  let idx = 1;

  for (const w of virtualWalls) {
    items.push(`${idx++}_2_${fmt(w.x1)}_${fmt(w.y1)}_${fmt(w.x2)}_${fmt(w.y2)}`);
  }
  for (const pts of noGoAreas) {
    const coords = pts.flatMap((p) => [fmt(p.x), fmt(p.y)]).join('_');
    items.push(`${idx++}_3_${coords}`);
  }
  for (const pts of noMopAreas) {
    const coords = pts.flatMap((p) => [fmt(p.x), fmt(p.y)]).join('_');
    items.push(`${idx++}_6_${coords}`);
  }

  return JSON.stringify([items.length, ...items]);
}

class S10Robot {
  constructor(miioClient) {
    this.miio = miioClient;
    // P7.47 carpet-avoid is write-only on some firmwares; track last written value as fallback
    this._lastCarpetAvoid = null;
  }

  async getDeviceInfo() {
    return this.miio.call('miIO.info', []);
  }

  async getMapCryptoParams(cachedInfo = null) {
    const info = cachedInfo || (await this.getDeviceInfo());
    const props = await this.miio.getProperties([{ siid: 7, piid: 45 }], 1);
    const { wifiSn, ownerId } = parseMultiPropWifiOwner(props?.[0]?.value);
    return {
      wifiSn,
      ownerId: ownerId || (info.uid ? String(info.uid) : null),
      deviceId: String(this.miio.deviceId),
      model: info.model || 'ijai.vacuum.v17',
      deviceMac: info.mac || null,
    };
  }

  async getState() {
    const rawList = await this.miio.getProperties(STATUS_PROPERTIES, 10);
    const byKey = {};
    const errors = {};

    for (const item of rawList) {
      const def = STATUS_PROPERTIES.find((p) => p.siid === item.siid && p.piid === item.piid);
      if (!def) continue;
      if (item.code === 0) {
        byKey[def.key] = item.value;
      } else {
        errors[def.key] = item.code;
      }
    }

    const faultCode = byKey.fault ?? 0;
    const faultInfo = decodeFault(faultCode);
    const { wifiSn, ownerId } = parseMultiPropWifiOwner(byKey.multiPropVacuum);

    return {
      online: true,
      timestamp: Date.now(),
      deviceId: this.miio.deviceId,
      status: byKey.status ?? null,
      statusText: STATUS_MAP[byKey.status] || `Unknown (${byKey.status})`,
      isActive: ACTIVE_STATUSES.has(byKey.status),
      fault: faultCode,
      faultIsError: faultInfo.isError,
      faultText: faultInfo.text,
      battery: byKey.battery ?? null,
      mode: byKey.mode ?? null,
      modeText: MODE_MAP[byKey.mode] || null,
      sweepType: byKey.sweepType ?? null,
      sweepTypeText: SWEEP_TYPE_MAP[byKey.sweepType] || null,
      suction: byKey.suction ?? null,
      suctionText: SUCTION_MAP[byKey.suction] || null,
      waterLevel: byKey.waterLevel ?? null,
      waterLevelText: WATER_MAP[byKey.waterLevel] || null,
      mopRoute: byKey.mopRoute ?? null,
      mopRouteText: MOP_ROUTE_MAP[byKey.mopRoute] || null,
      repeatClean: byKey.repeatClean === 1,
      carpetBoost: byKey.carpetBoost === 1,
      carpetAvoid:
        byKey.carpetAvoid !== undefined
          ? byKey.carpetAvoid === 1
          : this._lastCarpetAvoid,
      curLang: typeof byKey.curLang === 'string' ? byKey.curLang : null,
      doorState: byKey.doorState ?? null,
      doorStateText: DOOR_STATE_MAP[byKey.doorState] || null,
      clothState: byKey.clothState ?? null,
      clothStateText: CLOTH_STATE_MAP[byKey.clothState] || null,
      cleaningTime: byKey.cleaningTime ?? 0,
      cleaningArea: byKey.cleaningArea ?? 0,
      alarm: byKey.alarm ?? null,
      volume: byKey.volume ?? null,
      consumables: {
        mainBrush: { life: byKey.mainBrushLife ?? null, hours: byKey.mainBrushHours ?? null, maxHours: 360 },
        sideBrush: { life: byKey.sideBrushLife ?? null, hours: byKey.sideBrushHours ?? null, maxHours: 180 },
        hepa: { life: byKey.hepaLife ?? null, hours: byKey.hepaHours ?? null, maxHours: 180 },
        mop: { life: byKey.mopLife ?? null, hours: byKey.mopHours ?? null, maxHours: 180 },
      },
      map: {
        remember: byKey.rememberMap === 1,
        curMapId: byKey.curMapId ?? null,
        mapNum: byKey.mapNum ?? 0,
        encrypted: byKey.mapEncrypt === 1,
        buildMapState: byKey.buildMapState ?? 0,
        hasNewMap: byKey.hasNewMap === 1,
        wifiSn,
        ownerId,
      },
      dnd: {
        enabled: byKey.dndEnable === 1,
        startHour: byKey.dndStartHour ?? 22,
        startMinute: byKey.dndStartMinute ?? 0,
        endHour: byKey.dndEndHour ?? 8,
        endMinute: byKey.dndEndMinute ?? 0,
      },
      propertyErrors: errors,
    };
  }

  // Main cleaning actions
  startClean() {
    return this.miio.action(2, 1, []);
  }

  stopOrPause() {
    return this.miio.action(2, 2, []);
  }

  startSweepOnly() {
    return this.miio.action(2, 3, []);
  }

  startSweepAndMop() {
    return this.miio.action(2, 5, []);
  }

  startMopOnly() {
    return this.miio.action(2, 6, []);
  }

  // Clean along the edges (P2.8 sweep-type = 2 Edge, then A2.1 start-sweep)
  async startEdgeClean() {
    await this.miio.setProperties([{ siid: 2, piid: 8, value: 2 }]);
    return this.miio.action(2, 1, []);
  }

  // Sensor / IMU calibration (A7.2 set-calibration)
  calibrateSensors() {
    return this.miio.action(7, 2, []);
  }

  returnToDock() {
    return this.miio.action(3, 1, []);
  }

  async locate() {
    try {
      return await this.miio.setProperties([{ siid: 4, piid: 1, value: true }]);
    } catch (_) {
      return this.miio.call('find_me', []);
    }
  }

  // Mode & settings
  setMode(mode) {
    return this.miio.setProperties([{ siid: 2, piid: 4, value: Number(mode) }]);
  }

  setSuction(level) {
    return this.miio.setProperties([{ siid: 7, piid: 5, value: Number(level) }]);
  }

  setWaterLevel(level) {
    return this.miio.setProperties([{ siid: 7, piid: 6, value: Number(level) }]);
  }

  setMopRoute(route) {
    return this.miio.setProperties([{ siid: 7, piid: 7, value: Number(route) }]);
  }

  setRepeatClean(enabled) {
    return this.miio.setProperties([{ siid: 7, piid: 1, value: enabled ? 1 : 0 }]);
  }

  setCarpetBoost(enabled) {
    return this.miio.setProperties([{ siid: 7, piid: 44, value: enabled ? 1 : 0 }]);
  }

  async setCarpetAvoid(enabled) {
    const val = !!enabled;
    const res = await this.miio.setProperties([{ siid: 7, piid: 47, value: val ? 1 : 0 }]);
    this._lastCarpetAvoid = val;
    return res;
  }

  // Voice language & custom voice packs (P7.21 cur-lang, Service 14 language)
  // IJAI firmware expects full POSIX locale codes (e.g. "en_US", "it_IT"); short 2-letter codes fall back to zh_CN
  setLanguage(lang) {
    const LOCALE_ALIASES = {
      en: 'en_US',
      it: 'it_IT',
      de: 'de_DE',
      fr: 'fr_FR',
      es: 'es_ES',
      pt: 'pt_PT',
      nl: 'nl_NL',
      pl: 'pl_PL',
      ru: 'ru_RU',
      tr: 'tr_TR',
      zh: 'zh_CN',
      ja: 'ja_JP',
      ko: 'ko_KR',
    };
    const raw = String(lang ?? '').trim();
    if (!raw || raw.length > 32) throw new Error('Valid language code is required');
    const clean = LOCALE_ALIASES[raw.toLowerCase()] || raw;
    return this.miio.setProperties([{ siid: 7, piid: 21, value: clean }]);
  }

  async getVoiceStatus() {
    const res = await this.miio.action(14, 2, []);
    const out = Array.isArray(res?.out) ? res.out : [];
    const byPiid = (p) => out.find((o) => o.piid === p)?.value ?? null;
    return {
      targetVoice: byPiid(1),
      curVoice: byPiid(2),
      downloadStatus: byPiid(3),
      downloadProgress: byPiid(4),
      raw: res,
    };
  }

  installVoicePack({ targetVoice, url, md5 }) {
    const voiceId = String(targetVoice ?? '').trim();
    const urlStr = String(url ?? '').trim();
    const md5Str = String(md5 ?? '').trim().toLowerCase();
    if (!voiceId || voiceId.length > 64) {
      throw new Error('Voice pack ID/name is required (max 64 chars)');
    }
    let parsedUrl;
    try {
      parsedUrl = new URL(urlStr);
    } catch (_) {
      throw new Error('Valid voice pack URL is required');
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw new Error('Voice pack URL must use http:// or https://');
    }
    if (!/^[a-f0-9]{32}$/.test(md5Str)) {
      throw new Error('Valid 32-character hex MD5 checksum is required');
    }
    return this.miio.action(14, 1, [
      { piid: 1, value: voiceId },
      { piid: 5, value: urlStr },
      { piid: 6, value: md5Str },
    ]);
  }

  setVolume(volume) {
    const v = Math.max(0, Math.min(10, Math.round(Number(volume))));
    return this.miio.setProperties([{ siid: 4, piid: 2, value: v }]);
  }

  setMapUploads(allowUpload) {
    return this.miio.setProperties([{ siid: 10, piid: 23, value: allowUpload ? 0 : 1 }]);
  }

  setRememberMap(enabled) {
    return this.miio.setProperties([{ siid: 10, piid: 1, value: enabled ? 1 : 0 }]);
  }

  setDnd({ enabled, startHour, startMinute, endHour, endMinute, timezoneOffsetSec }) {
    const tz =
      typeof timezoneOffsetSec === 'number'
        ? timezoneOffsetSec
        : -new Date().getTimezoneOffset() * 60;
    return this.miio.action(12, 1, [
      { piid: 1, value: enabled ? 1 : 0 },
      { piid: 2, value: Number(startHour) },
      { piid: 3, value: Number(startMinute) },
      { piid: 4, value: Number(endHour) },
      { piid: 5, value: Number(endMinute) },
      { piid: 6, value: tz },
    ]);
  }

  // Manual remote control (D-Pad)
  sendDirection(dir) {
    const code = typeof dir === 'number' ? dir : DIRECTION_MAP[String(dir).toLowerCase()];
    if (code === undefined) throw new Error(`Invalid direction: ${dir}`);
    return this.miio.setProperties([{ siid: 7, piid: 16, value: code }]);
  }

  // Consumables reset
  resetConsumable(type) {
    const idx = typeof type === 'number' ? type : CONSUMABLE_INDEX[String(type).toLowerCase()];
    if (!idx) throw new Error(`Invalid consumable type: ${type}`);
    return this.miio.action(7, 1, [{ piid: 17, value: idx }]);
  }

  // Saved maps & rooms (100% local over LAN)
  async getMapList() {
    const raw = await this.miio.action(10, 1, []);
    const parsed = parseJsonOutValue(raw, 4);
    return Array.isArray(parsed) ? parsed : [];
  }

  async setCurrentMap(mapId) {
    return this.miio.action(10, 3, [{ piid: 6, value: Number(mapId) }]);
  }

  async requestMapUpload(mapId) {
    // Trigger robot to push mapId to cloud FDS before fetching
    try {
      return await this.miio.action(10, 14, [{ piid: 6, value: Number(mapId) }]);
    } catch (_) {
      return this.miio.action(10, 2, [{ piid: 6, value: Number(mapId) }]);
    }
  }

  async getRoomList(mapId) {
    let targetMapId = mapId;
    if (targetMapId === undefined || targetMapId === null) {
      const res = await this.miio.getProperties([{ siid: 10, piid: 2 }], 1);
      targetMapId = res?.[0]?.value;
    }
    if (!targetMapId) return { mapId: null, rooms: [] };
    const raw = await this.miio.action(10, 13, [{ piid: 2, value: Number(targetMapId) }]);
    const parsed = parseJsonOutValue(raw, 17);
    return {
      mapId: Number(targetMapId),
      rooms: Array.isArray(parsed) ? parsed : [],
    };
  }

  // Live LAN cleaning path & pose (A10.12 get-cur-path)
  async getCurrentPath(startPoint = 0, endPoint = 200) {
    const res = await this.miio.action(10, 12, [
      { piid: 15, value: Number(startPoint) },
      { piid: 16, value: Number(endPoint) },
    ]);
    const entry = Array.isArray(res?.out) ? res.out.find((o) => o.piid === 5) || res.out[0] : null;
    return parseCurPathArray(entry?.value, Number(startPoint));
  }

  // Room cleaning (A7.3)
  async cleanRooms(roomIds, { mode = 0, oper = 1 } = {}) {
    const idsStr = Array.isArray(roomIds) ? roomIds.join(',') : String(roomIds);
    return this.miio.action(7, 3, [
      { piid: 24, value: idsStr },
      { piid: 25, value: Number(mode) },
      { piid: 26, value: Number(oper) },
    ]);
  }

  // Zone cleaning (A9.8 set-zone-point + A9.3 start-zone-clean)
  // Each zone: { x1, y1, x2, y2 } in robot world meters -> 4 corner polygon
  async startZoneClean(zones) {
    if (!Array.isArray(zones) || zones.length === 0) {
      throw new Error('At least one zone rectangle is required');
    }
    const fmt = (n) => Number(n).toFixed(3);
    // IJAI zone-points format: "count,type,x1,y1,x2,y1,x2,y2,x1,y2,..." or semicolon-separated rects
    // Standard ijai.v17 P9.2 format: "x1,y1,x2,y1,x2,y2,x1,y2" per zone (multiple zones joined with ";")
    const zoneStr = zones
      .map((z) => {
        const minX = Math.min(z.x1, z.x2);
        const maxX = Math.max(z.x1, z.x2);
        const minY = Math.min(z.y1, z.y2);
        const maxY = Math.max(z.y1, z.y2);
        return [
          fmt(minX), fmt(minY),
          fmt(maxX), fmt(minY),
          fmt(maxX), fmt(maxY),
          fmt(minX), fmt(maxY),
        ].join(',');
      })
      .join(';');

    const setRes = await this.miio.action(9, 8, [{ piid: 2, value: zoneStr }]);
    const startRes = await this.miio.action(9, 3, []);
    return { zoneStr, setRes, startRes };
  }

  // Go-To / Point clean (A9.9 start-point-clean-ii, fallback P9.5 + A9.1)
  async startPointClean(x, y) {
    const pointStr = `${Number(x).toFixed(3)},${Number(y).toFixed(3)}`;
    try {
      const res = await this.miio.action(9, 9, [{ piid: 5, value: pointStr }]);
      return { pointStr, res };
    } catch (_) {
      await this.miio.setProperties([{ siid: 9, piid: 5, value: pointStr }]);
      const res = await this.miio.action(9, 1, []);
      return { pointStr, res };
    }
  }

  // Map Editing: Restricted Areas (Virtual Walls, No-Go Zones, No-Mop Zones)
  // A9.6 set-virtual-wall: in=[P9.3 restrict-points], out=[7: map-id, 8: map-type, 9: timestamp]
  async setRestrictedAreas({ virtualWalls = [], noGoAreas = [], noMopAreas = [] } = {}) {
    const restrictStr = serializeRestrictPoints({ virtualWalls, noGoAreas, noMopAreas });
    const res = await this.miio.action(9, 6, [{ piid: 3, value: restrictStr }]);
    return { restrictStr, res };
  }

  // Map Editing: Rename Room (A10.7 rename-room)
  async renameRoom(mapId, roomId, roomName) {
    const cleanName = String(roomName ?? '').trim();
    if (!cleanName) throw new Error('Room name cannot be empty');
    return this.miio.action(10, 7, [
      { piid: 6, value: Number(mapId) },
      { piid: 9, value: Number(roomId) },
      { piid: 10, value: cleanName },
    ]);
  }

  // Map Editing: Merge Rooms (A10.8 arrange-room)
  async mergeRooms(mapId, roomIds, lang = 'en') {
    const ids = Array.isArray(roomIds) ? roomIds.map(Number).filter(Number.isFinite) : [];
    if (ids.length < 2) throw new Error('Select at least 2 rooms to merge');
    return this.miio.action(10, 8, [
      { piid: 6, value: Number(mapId) },
      { piid: 11, value: ids.join(',') },
      { piid: 13, value: String(lang || 'en') },
    ]);
  }

  // Map Editing: Split Room (A10.9 split-room)
  async splitRoom(mapId, roomId, x1, y1, x2, y2, lang = 'en') {
    const nums = [x1, y1, x2, y2].map(Number);
    if (nums.some((n) => !Number.isFinite(n))) {
      throw new Error('Valid numeric split line coordinates are required');
    }
    const splitPoints = `${nums[0].toFixed(3)},${nums[1].toFixed(3)}|${nums[2].toFixed(3)},${nums[3].toFixed(3)}`;
    return this.miio.action(10, 9, [
      { piid: 6, value: Number(mapId) },
      { piid: 9, value: Number(roomId) },
      { piid: 12, value: splitPoints },
      { piid: 13, value: String(lang || 'en') },
    ]);
  }

  // Map Management: Rename Map (A10.5 rename-map)
  async renameMap(mapId, mapName) {
    const cleanName = String(mapName ?? '').trim();
    if (!cleanName) throw new Error('Map name cannot be empty');
    return this.miio.action(10, 5, [
      { piid: 6, value: Number(mapId) },
      { piid: 8, value: cleanName },
    ]);
  }

  // Map Management: Delete Map (A10.4 del-map)
  async deleteMap(mapId) {
    return this.miio.action(10, 4, [{ piid: 6, value: Number(mapId) }]);
  }

  // Map Management: Build New Map (A10.17 build-map-ii, fallback A10.11 build-new-map)
  // P10.14 mode: 1 = Quick Mapping (Build), 2 = Clean & Build
  async buildNewMap(mode = 1) {
    const m = Number(mode) === 2 ? 2 : 1;
    try {
      return await this.miio.action(10, 17, [{ piid: 14, value: m }]);
    } catch (_) {
      return this.miio.action(10, 11, [{ piid: 14, value: m }]);
    }
  }

  // Map Management: Reset Current Map (A10.16 reset-map-ii, fallback A10.10 reset-map)
  async resetMap() {
    try {
      return await this.miio.action(10, 16, []);
    } catch (_) {
      return this.miio.action(10, 10, []);
    }
  }

  // Raw MIoT passthrough
  rawGetProperties(props) {
    return this.miio.getProperties(props, 10);
  }

  rawSetProperty(siid, piid, value) {
    return this.miio.setProperties([{ siid: Number(siid), piid: Number(piid), value }]);
  }

  rawAction(siid, aiid, inArgs = []) {
    return this.miio.action(Number(siid), Number(aiid), inArgs);
  }

  rawRpc(method, params = []) {
    return this.miio.call(method, params);
  }
}

module.exports = {
  S10Robot,
  STATUS_MAP,
  ACTIVE_STATUSES,
  MODE_MAP,
  SWEEP_TYPE_MAP,
  SUCTION_MAP,
  WATER_MAP,
  MOP_ROUTE_MAP,
  DOOR_STATE_MAP,
  CLOTH_STATE_MAP,
  CONSUMABLE_INDEX,
  DIRECTION_MAP,
  parseMultiPropWifiOwner,
  parseCurPathArray,
  normalizeRestrictedAreas,
  serializeRestrictPoints,
};
