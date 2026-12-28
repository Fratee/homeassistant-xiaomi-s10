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
  { key: 'carpetBoost', siid: 7, piid: 44 },
  { key: 'multiPropVacuum', siid: 7, piid: 45 },
  { key: 'mapEncrypt', siid: 7, piid: 55 },
  { key: 'rememberMap', siid: 10, piid: 1 },
  { key: 'curMapId', siid: 10, piid: 2 },
  { key: 'mapNum', siid: 10, piid: 3 },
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

class S10Robot {
  constructor(miioClient) {
    this.miio = miioClient;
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
};
