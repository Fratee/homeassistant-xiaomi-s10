const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadConfig, ROOT_DIR } = require('./config');
const { MiioClient } = require('./miio');
const { S10Robot, normalizeRestrictedAreas } = require('./s10');
const {
  decodeAndParseMap,
  saveCachedMap,
  loadCachedMap,
  listCachedMaps,
  deleteCachedMap,
  sanitizeMapId,
} = require('./map-parser');
const {
  XiaomiCloudClient,
  loadCloudSession,
  saveCloudSession,
  clearCloudSession,
  syncMapsFromCloud,
} = require('./cloud-sync');
const { RobotStore } = require('./store');
const { renderMapPng } = require('./map-renderer');
const { HaMqttBridge } = require('./mqtt-bridge');

const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const LOVELACE_CARD_PATH = path.join(ROOT_DIR, 'lovelace', 'xiaomi-s10-card.js');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function readBody(req, maxBytes = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let data = '';
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        req.destroy();
        reject(new Error('Request body too large'));
        return;
      }
      data += chunk;
    });
    req.on('end', () => {
      if (!data.trim()) return resolve({});
      try {
        resolve(JSON.parse(data));
      } catch (_) {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

// Home Assistant Supervisor Ingress proxy & loopback addresses
const INGRESS_ALLOWED_IPS = new Set([
  '172.30.32.2',
  '::ffff:172.30.32.2',
  '127.0.0.1',
  '::ffff:127.0.0.1',
  '::1',
]);

function isAllowedIngressClient(req) {
  const remote = req.socket?.remoteAddress || '';
  return INGRESS_ALLOWED_IPS.has(remote);
}

function isRobotLanClient(req, robotIp) {
  if (!robotIp) return false;
  const remote = req.socket?.remoteAddress || '';
  return remote === robotIp || remote === `::ffff:${robotIp}`;
}

function pickLanIpForRobot(robotIp) {
  const targetPrefix = String(robotIp || '').split('.').slice(0, 3).join('.');
  let fallback = null;
  for (const list of Object.values(os.networkInterfaces())) {
    for (const iface of list || []) {
      if (iface.family !== 'IPv4' || iface.internal || iface.address.startsWith('169.254.')) continue;
      if (targetPrefix && iface.address.startsWith(targetPrefix + '.')) return iface.address;
      if (!fallback) fallback = iface.address;
    }
  }
  return fallback;
}

function redactSecrets(obj) {
  if (obj === null || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map(redactSecrets);
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (/^(token|ssecurity|servicetoken|passtoken|password)$/i.test(k)) {
      out[k] = '[REDACTED]';
    } else {
      out[k] = redactSecrets(v);
    }
  }
  return out;
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function serveStatic(req, res, pathname) {
  const cleanPath = pathname === '/' ? '/index.html' : pathname;
  const resolved = path.resolve(PUBLIC_DIR, '.' + cleanPath);
  if (resolved !== PUBLIC_DIR && !resolved.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403, SECURITY_HEADERS);
    res.end('Forbidden');
    return;
  }
  fs.readFile(resolved, (err, content) => {
    if (err) {
      res.writeHead(404, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    const ext = path.extname(resolved).toLowerCase();
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(content);
  });
}

function startServer() {
  const cfg = loadConfig();
  const client = new MiioClient({ ip: cfg.ip, token: cfg.token, timeoutMs: 4000, retries: 2 });
  const robot = new S10Robot(client);

  let latestState = {
    online: false,
    timestamp: Date.now(),
    error: 'Connecting to robot...',
  };
  let deviceInfo = null;
  let lastInfoFetch = 0;
  let pollInFlight = false;

  // Live LAN path tracking state (from A10.12 get-cur-path)
  let wasActive = false;
  let livePath = [];
  let pathCursor = 0;
  let latestPose = null;
  let pathPollInFlight = false;
  let seededHistoryMapId = null;

  // Pending 2FA login sessions held in memory only (10-min TTL)
  const pending2FASessions = new Map();
  function prunePending2FA() {
    const cutoff = Date.now() - 10 * 60 * 1000;
    for (const [id, entry] of pending2FASessions) {
      if (entry.createdAt < cutoff) pending2FASessions.delete(id);
    }
  }

  // Ephemeral local voice pack .zip blobs served over LAN to the robot during A14.1 install (10-min TTL)
  const pendingVoicePacks = new Map();
  function pruneVoicePacks() {
    const cutoff = Date.now() - 10 * 60 * 1000;
    for (const [tok, entry] of pendingVoicePacks) {
      if (entry.createdAt < cutoff) pendingVoicePacks.delete(tok);
    }
  }

  const sseClients = new Set();

  function broadcast(event, data) {
    const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(msg);
      } catch (_) {
        sseClients.delete(res);
      }
    }
  }

  let mqttBridge = null;

  const store = new RobotStore({
    dataDir: cfg.dataDir,
    webhookUrl: cfg.webhookUrl || '',
    onNotification: (note) => {
      broadcast('notification', { note, summary: store.getNotifications({ limit: 50 }) });
      mqttBridge?.publishAlertsAndHistory();
    },
    onHistoryChange: () => {
      broadcast('history', store.getHistory({ limit: 50 }));
      mqttBridge?.publishAlertsAndHistory();
    },
  });

  mqttBridge = new HaMqttBridge({
    cfg,
    robot,
    store,
    getCachedMap: (mapId) => loadCachedMap(cfg.dataDir, mapId),
    onActionDone: () => setTimeout(pollRobot, 400),
    onSelectMap: async (mapId) => {
      await robot.setCurrentMap(mapId);
      livePath = [];
      pathCursor = 0;
      latestPose = null;
      seededHistoryMapId = null;
      setTimeout(pollRobot, 500);
    },
    onSyncMap: async () => {
      const session = loadCloudSession(cfg.dataDir);
      if (!session || !session.serviceToken) return;
      const cloud = new XiaomiCloudClient(session);
      const res = await syncMapsFromCloud({ robot, dataDir: cfg.dataDir, cloudClient: cloud });
      if (res.synced.length > 0) {
        broadcast('map_updated', { synced: res.synced });
        mqttBridge?.publishState(latestState, livePath, latestPose, true);
      }
    },
  });
  mqttBridge.start().catch((err) => console.error('MQTT startup error:', err.message));

  async function pollRobot() {
    if (pollInFlight) return latestState;
    pollInFlight = true;
    try {
      const state = await robot.getState();
      if (!deviceInfo || Date.now() - lastInfoFetch > 60000) {
        try {
          const info = await robot.getDeviceInfo();
          deviceInfo = {
            model: info.model,
            fw_ver: info.fw_ver,
            mac: info.mac,
            uptime: info.uptime,
            ip: info.netif?.localIp || cfg.ip,
            wifiSsid: info.ap?.ssid || null,
            wifiRssi: info.ap?.rssi ? Number(info.ap.rssi) : null,
          };
          lastInfoFetch = Date.now();
        } catch (_) {
          // non-fatal
        }
      }

      // Seed livePath once on startup from the most recent recorded run for this map (when idle/charging)
      if (!state.isActive && livePath.length === 0 && state.map?.curMapId && seededHistoryMapId !== state.map.curMapId) {
        seededHistoryMapId = state.map.curMapId;
        const recent = store.history.find(
          (r) => Number(r.mapId) === Number(state.map.curMapId) && Array.isArray(r.path) && r.path.length > 1
        );
        if (recent) {
          livePath = recent.path.slice();
          broadcast('path', { curMapId: state.map.curMapId, points: livePath, latestPose });
        }
      }

      // Reset live path when transitioning from idle/docked to active cleaning
      if (state.isActive && !wasActive) {
        livePath = [];
        pathCursor = 0;
        latestPose = null;
        broadcast('path', { curMapId: state.map?.curMapId, points: livePath, latestPose, reset: true });
        mqttBridge?.publishMapImage(state, livePath, latestPose, true);
      }
      // Snap robot pose to charger when docked & charging (status === 4)
      if (state.status === 4 && state.map?.curMapId) {
        const cached = loadCachedMap(cfg.dataDir, state.map.curMapId);
        if (cached?.charger) {
          const changed =
            !latestPose ||
            latestPose.x !== cached.charger.x ||
            latestPose.y !== cached.charger.y;
          latestPose = { ...cached.charger };
          if (changed) {
            broadcast('path', { curMapId: state.map.curMapId, points: livePath, latestPose });
          }
        }
      }
      wasActive = !!state.isActive;

      latestState = { ...state, info: deviceInfo };
      store.processState(latestState, livePath);
      const active = store.activeSession;
      if (active) {
        let taskLabel = active.trigger === 'full' ? 'Full Clean' : active.sweepTypeText || 'Cleaning';
        if (active.trigger === 'rooms' && active.triggerMeta?.roomNames?.length) {
          taskLabel = `Rooms: ${active.triggerMeta.roomNames.join(', ')}`;
        } else if (active.trigger === 'zone') {
          taskLabel = `Zone Clean (${active.triggerMeta?.zoneCount || 1})`;
        } else if (active.trigger === 'goto') {
          taskLabel = 'Go-To Spot Clean';
        } else if (active.trigger === 'edge') {
          taskLabel = 'Edge Clean';
        } else if (active.trigger === 'build_map') {
          taskLabel = active.triggerMeta?.mode === 2 ? 'Clean & Build Map' : 'Quick Mapping';
        }
        latestState.activeTask = taskLabel;
      } else {
        latestState.activeTask = null;
      }
      broadcast('state', latestState);
      mqttBridge?.publishState(latestState, livePath, latestPose, false);
      return latestState;
    } catch (err) {
      latestState = {
        ...latestState,
        online: false,
        timestamp: Date.now(),
        error: err.message,
        info: deviceInfo,
      };
      store.processState(latestState, livePath);
      broadcast('state', latestState);
      mqttBridge?.publishState(latestState, livePath, latestPose, false);
      return latestState;
    } finally {
      pollInFlight = false;
    }
  }

  async function pollLivePath() {
    if (pathPollInFlight || !latestState.online || !latestState.isActive) return;
    pathPollInFlight = true;
    try {
      const res = await robot.getCurrentPath(pathCursor, pathCursor + 200);
      if (res.points && res.points.length > 0) {
        for (const pt of res.points) {
          livePath.push(pt);
          latestPose = pt;
        }
        pathCursor += res.points.length;
        // Cap in-memory trail to 15,000 points
        if (livePath.length > 15000) {
          livePath = livePath.slice(-15000);
        }
        broadcast('path', {
          curMapId: latestState.map?.curMapId,
          points: livePath,
          latestPose,
        });
        mqttBridge?.publishMapImage(latestState, livePath, latestPose, false);
      }
    } catch (_) {
      // ignore transient path read error
    } finally {
      pathPollInFlight = false;
    }
  }

  // Start background polling
  pollRobot();
  const pollTimer = setInterval(pollRobot, cfg.pollIntervalMs);
  const pathTimer = setInterval(pollLivePath, 2000);

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const { pathname } = url;

    // Ephemeral LAN-only voice pack download for the robot itself (unguessable 24-hex token)
    const isVoicePkgRoute = req.method === 'GET' && /^\/api\/voice\/pkg\/[a-f0-9]{24}\.zip$/.test(pathname);

    // In Home Assistant OS add-on mode, restrict HTTP to HA Ingress proxy & loopback
    // (plus the robot's own LAN IP solely for ephemeral /api/voice/pkg/<token>.zip fetches).
    if (
      cfg.isHaAddon &&
      process.env.ALLOW_DIRECT_HTTP !== 'true' &&
      !isAllowedIngressClient(req) &&
      !(isVoicePkgRoute && isRobotLanClient(req, cfg.ip))
    ) {
      res.writeHead(403, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden: Access via Home Assistant Ingress only.');
      return;
    }

    try {
      // Serve temporary uploaded .zip voice pack to the robot over LAN
      if (isVoicePkgRoute) {
        pruneVoicePacks();
        const tok = pathname.slice('/api/voice/pkg/'.length, -'.zip'.length);
        const entry = pendingVoicePacks.get(tok);
        if (!entry) {
          res.writeHead(404, SECURITY_HEADERS);
          res.end('Voice pack expired or not found');
          return;
        }
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          'Content-Type': 'application/zip',
          'Content-Length': entry.buf.length,
          'Cache-Control': 'no-store',
        });
        res.end(entry.buf);
        return;
      }
      // SSE live stream
      if (req.method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        res.write(`event: state\ndata: ${JSON.stringify(latestState)}\n\n`);
        res.write(
          `event: path\ndata: ${JSON.stringify({
            curMapId: latestState.map?.curMapId,
            points: livePath,
            latestPose,
          })}\n\n`
        );
        res.write(`event: notifications\ndata: ${JSON.stringify(store.getNotifications({ limit: 50 }))}\n\n`);
        res.write(`event: history\ndata: ${JSON.stringify(store.getHistory({ limit: 50 }))}\n\n`);
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }

      // Current state
      if (req.method === 'GET' && pathname === '/api/state') {
        const fresh = url.searchParams.get('fresh') === '1';
        const state = fresh ? await pollRobot() : latestState;
        return sendJson(res, 200, { ok: true, state });
      }

      // Saved maps & rooms (prefer real Protobuf room names from cached map, fallback to LAN A10.13)
      if (req.method === 'GET' && pathname === '/api/maps') {
        const maps = await robot.getMapList();
        const reqMapId = url.searchParams.get('mapId');
        const activeMap = maps.find((m) => m.cur) || maps[0];
        const targetMapId = reqMapId ? Number(reqMapId) : activeMap?.id ?? latestState?.map?.curMapId;
        const roomData = targetMapId ? await robot.getRoomList(targetMapId) : { mapId: null, rooms: [] };
        const cachedIds = listCachedMaps(cfg.dataDir);
        const cachedMap = targetMapId ? loadCachedMap(cfg.dataDir, targetMapId) : null;

        let rooms = roomData.rooms || [];
        if (cachedMap?.rooms?.length) {
          const byId = new Map();
          for (const r of cachedMap.rooms) {
            byId.set(Number(r.id), { id: Number(r.id), name: r.name });
          }
          for (const lr of rooms) {
            const id = Number(lr.id);
            if (!byId.has(id)) byId.set(id, { id, name: lr.name });
          }
          rooms = Array.from(byId.values()).sort((a, b) => a.id - b.id);
        }

        return sendJson(res, 200, {
          ok: true,
          maps: maps.map((m) => ({ ...m, cached: cachedIds.includes(String(m.id)) })),
          curMapId: roomData.mapId,
          rooms,
          cachedIds,
        });
      }

      // Switch active saved map
      if (req.method === 'POST' && pathname === '/api/maps/select') {
        const body = await readBody(req);
        if (!body.mapId) return sendJson(res, 400, { ok: false, error: 'Missing mapId' });
        const result = await robot.setCurrentMap(body.mapId);
        livePath = [];
        pathCursor = 0;
        latestPose = null;
        seededHistoryMapId = null;
        setTimeout(pollRobot, 500);
        return sendJson(res, 200, { ok: true, result });
      }

      // Live rendered PNG floorplan (same image published to HA MQTT Camera)
      if (req.method === 'GET' && pathname === '/api/map/image.png') {
        const reqMapId = url.searchParams.get('mapId');
        if (reqMapId && !sanitizeMapId(reqMapId)) {
          return sendJson(res, 400, { ok: false, error: 'Invalid mapId' });
        }
        const cachedIds = listCachedMaps(cfg.dataDir);
        const mapId = reqMapId || (latestState.map?.curMapId ? String(latestState.map.curMapId) : cachedIds[0]);
        const map = mapId ? loadCachedMap(cfg.dataDir, mapId) : null;
        const pngBuf = renderMapPng(map);
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          'Content-Type': 'image/png',
          'Content-Length': pngBuf.length,
          'Cache-Control': 'no-store',
        });
        res.end(pngBuf);
        return;
      }

      // Cached floorplan map data + live LAN path
      if (req.method === 'GET' && pathname === '/api/map/data') {
        const reqMapId = url.searchParams.get('mapId');
        if (reqMapId && !sanitizeMapId(reqMapId)) {
          return sendJson(res, 400, { ok: false, error: 'Invalid mapId' });
        }
        const cachedIds = listCachedMaps(cfg.dataDir);
        const mapId = reqMapId || (latestState.map?.curMapId ? String(latestState.map.curMapId) : cachedIds[0]);
        if (!mapId) {
          return sendJson(res, 200, { ok: true, cached: false, mapId: null, cachedIds, livePath, latestPose });
        }
        const map = loadCachedMap(cfg.dataDir, mapId);
        if (!map) {
          return sendJson(res, 200, { ok: true, cached: false, mapId: Number(mapId) || mapId, cachedIds, livePath, latestPose });
        }
        return sendJson(res, 200, {
          ok: true,
          cached: true,
          mapId: Number(mapId) || mapId,
          map,
          cachedIds,
          livePath,
          latestPose,
        });
      }

      // Import raw encrypted/unencrypted .bin map blob locally (zero cloud needed)
      if (req.method === 'POST' && pathname === '/api/map/import') {
        const body = await readBody(req, 6 * 1024 * 1024);
        if (!body.dataBase64) {
          return sendJson(res, 400, { ok: false, error: 'Missing dataBase64 payload' });
        }
        if (body.mapId !== undefined && body.mapId !== null && !sanitizeMapId(body.mapId)) {
          return sendJson(res, 400, { ok: false, error: 'Invalid mapId' });
        }
        const rawBuf = Buffer.from(body.dataBase64, 'base64');
        const cryptoParams = await robot.getMapCryptoParams();
        const parsed = decodeAndParseMap(rawBuf, cryptoParams);
        const mapId = body.mapId || parsed.head?.mapHeadId || latestState.map?.curMapId || 'imported';
        saveCachedMap(cfg.dataDir, mapId, parsed, rawBuf);
        broadcast('map_updated', { mapId: Number(mapId) || mapId });
        return sendJson(res, 200, { ok: true, mapId: Number(mapId) || mapId, map: parsed });
      }

      // Cleaning History API
      if (req.method === 'GET' && pathname === '/api/history') {
        const limit = parseInt(url.searchParams.get('limit') || '50', 10);
        return sendJson(res, 200, { ok: true, ...store.getHistory({ limit }) });
      }

      if (req.method === 'GET' && pathname.startsWith('/api/history/')) {
        const id = pathname.slice('/api/history/'.length);
        const record = store.getHistoryRecord(id);
        if (!record) return sendJson(res, 404, { ok: false, error: 'History record not found' });
        return sendJson(res, 200, { ok: true, record });
      }

      if (req.method === 'DELETE' && pathname.startsWith('/api/history/')) {
        const id = pathname.slice('/api/history/'.length);
        const deleted = store.deleteHistoryRecord(id);
        return sendJson(res, deleted ? 200 : 404, { ok: deleted });
      }

      if (req.method === 'DELETE' && pathname === '/api/history') {
        store.clearHistory();
        return sendJson(res, 200, { ok: true });
      }

      // Notifications & Attention Alerts API (HA-ready)
      if (req.method === 'GET' && pathname === '/api/notifications') {
        const unreadOnly = url.searchParams.get('unread') === '1';
        const limit = parseInt(url.searchParams.get('limit') || '50', 10);
        return sendJson(res, 200, { ok: true, ...store.getNotifications({ unreadOnly, limit }) });
      }

      if (req.method === 'POST' && pathname === '/api/notifications/ack') {
        const { id = null } = await readBody(req);
        const acknowledged = store.acknowledgeNotification(id);
        const summary = store.getNotifications({ limit: 50 });
        broadcast('notifications', summary);
        mqttBridge?.publishAlertsAndHistory();
        return sendJson(res, 200, { ok: true, acknowledged, ...summary });
      }

      if (req.method === 'DELETE' && pathname === '/api/notifications') {
        store.clearNotifications();
        const summary = store.getNotifications({ limit: 50 });
        broadcast('notifications', summary);
        mqttBridge?.publishAlertsAndHistory();
        return sendJson(res, 200, { ok: true, ...summary });
      }

      if (req.method === 'GET' && pathname === '/api/alerts/settings') {
        return sendJson(res, 200, { ok: true, settings: store.getSettings() });
      }

      if (req.method === 'POST' && pathname === '/api/alerts/settings') {
        const patch = await readBody(req);
        try {
          const settings = store.updateSettings(patch);
          return sendJson(res, 200, { ok: true, settings });
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err.message });
        }
      }

      if (req.method === 'POST' && pathname === '/api/alerts/test') {
        const note = store.emitAlert({
          key: null,
          severity: 'info',
          category: 'system',
          title: 'Test Alert',
          message: 'Notifications are active and ready for Home Assistant webhooks.',
        });
        return sendJson(res, 200, { ok: true, note });
      }

      // Zone clean from canvas drag
      if (req.method === 'POST' && pathname === '/api/map/zone') {
        const { zones } = await readBody(req);
        if (!Array.isArray(zones) || zones.length === 0) {
          return sendJson(res, 400, { ok: false, error: 'Draw at least one zone rectangle' });
        }
        store.noteCommandTrigger('zone', { zoneCount: zones.length });
        const result = await robot.startZoneClean(zones);
        setTimeout(pollRobot, 400);
        return sendJson(res, 200, { ok: true, result });
      }

      // Go-To / Spot clean from canvas click
      if (req.method === 'POST' && pathname === '/api/map/goto') {
        const { x, y } = await readBody(req);
        if (!Number.isFinite(Number(x)) || !Number.isFinite(Number(y))) {
          return sendJson(res, 400, { ok: false, error: 'Valid numeric x and y coordinates required' });
        }
        store.noteCommandTrigger('goto', { x: Number(x), y: Number(y) });
        const result = await robot.startPointClean(Number(x), Number(y));
        setTimeout(pollRobot, 400);
        return sendJson(res, 200, { ok: true, result });
      }

      // Map Editor: Save Restricted Areas (Virtual Walls, No-Go Zones, No-Mop Zones)
      if (req.method === 'POST' && pathname === '/api/map/restricted') {
        const body = await readBody(req);
        const targetMapId = body.mapId ?? latestState.map?.curMapId;
        if (targetMapId !== undefined && targetMapId !== null && !sanitizeMapId(targetMapId)) {
          return sendJson(res, 400, { ok: false, error: 'Invalid mapId' });
        }
        let normalized;
        try {
          normalized = normalizeRestrictedAreas({
            virtualWalls: body.virtualWalls ?? [],
            noGoAreas: body.noGoAreas ?? [],
            noMopAreas: body.noMopAreas ?? [],
          });
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err.message });
        }

        const result = await robot.setRestrictedAreas(normalized);

        // Immediately update local cached floorplan so changes appear offline without cloud re-sync
        if (targetMapId) {
          const cached = loadCachedMap(cfg.dataDir, targetMapId);
          if (cached) {
            cached.virtualWalls = normalized.virtualWalls;
            cached.noGoAreas = normalized.noGoAreas;
            cached.noMopAreas = normalized.noMopAreas;
            cached.parsedAt = Date.now();
            saveCachedMap(cfg.dataDir, targetMapId, cached);
          }
        }
        broadcast('map_updated', { mapId: Number(targetMapId) || targetMapId, kind: 'restricted' });
        mqttBridge?.publishState(latestState, livePath, latestPose, true);
        return sendJson(res, 200, { ok: true, mapId: Number(targetMapId) || targetMapId, ...normalized, result });
      }

      // Map Editor: Rename Room (A10.7)
      if (req.method === 'POST' && pathname === '/api/map/room/rename') {
        const body = await readBody(req);
        const mapId = body.mapId ?? latestState.map?.curMapId;
        const roomId = Number(body.roomId);
        const name = String(body.name ?? '').trim();
        if (!mapId || !sanitizeMapId(mapId)) {
          return sendJson(res, 400, { ok: false, error: 'Valid mapId is required' });
        }
        if (!Number.isInteger(roomId) || roomId < 0 || roomId > 255) {
          return sendJson(res, 400, { ok: false, error: 'Valid roomId is required' });
        }
        if (!name || name.length > 40) {
          return sendJson(res, 400, { ok: false, error: 'Room name must be 1–40 characters' });
        }

        const result = await robot.renameRoom(mapId, roomId, name);
        const cached = loadCachedMap(cfg.dataDir, mapId);
        if (cached && Array.isArray(cached.rooms)) {
          const room = cached.rooms.find((r) => Number(r.id) === roomId);
          if (room) {
            room.name = name;
            cached.parsedAt = Date.now();
            saveCachedMap(cfg.dataDir, mapId, cached);
          }
        }
        if (mqttBridge) mqttBridge.discoveredRoomsKey = '';
        broadcast('map_updated', { mapId: Number(mapId) || mapId, kind: 'room_rename', roomId, name });
        mqttBridge?.publishState(latestState, livePath, latestPose, true);
        return sendJson(res, 200, { ok: true, mapId: Number(mapId) || mapId, roomId, name, result });
      }

      // Helper for room merge/split: auto-resync map pixels if a cloud session is saved
      const maybeAutoResyncMap = async (mapId) => {
        const session = loadCloudSession(cfg.dataDir);
        if (!session || !session.serviceToken) return { resynced: false, needsResync: true };
        try {
          await new Promise((r) => setTimeout(r, 1500));
          const cloud = new XiaomiCloudClient(session);
          const syncRes = await syncMapsFromCloud({
            robot,
            dataDir: cfg.dataDir,
            cloudClient: cloud,
            mapIds: [Number(mapId)],
          });
          if (syncRes.synced.length > 0) {
            if (mqttBridge) mqttBridge.discoveredRoomsKey = '';
            broadcast('map_updated', { synced: syncRes.synced });
            mqttBridge?.publishState(latestState, livePath, latestPose, true);
            return { resynced: true, needsResync: false };
          }
        } catch (_) {
          // non-fatal; user can still click Sync from Cloud manually
        }
        return { resynced: false, needsResync: true };
      };

      // Map Editor: Merge Rooms (A10.8)
      if (req.method === 'POST' && pathname === '/api/map/room/merge') {
        const body = await readBody(req);
        const mapId = body.mapId ?? latestState.map?.curMapId;
        const roomIds = Array.isArray(body.roomIds)
          ? Array.from(new Set(body.roomIds.map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n <= 255)))
          : [];
        if (!mapId || !sanitizeMapId(mapId)) {
          return sendJson(res, 400, { ok: false, error: 'Valid mapId is required' });
        }
        if (roomIds.length < 2) {
          return sendJson(res, 400, { ok: false, error: 'Select at least 2 distinct rooms to merge' });
        }

        const result = await robot.mergeRooms(mapId, roomIds, body.lang || latestState.curLang || 'en_US');
        const syncState = await maybeAutoResyncMap(mapId);
        broadcast('map_updated', { mapId: Number(mapId) || mapId, kind: 'room_merge' });
        return sendJson(res, 200, { ok: true, mapId: Number(mapId) || mapId, roomIds, result, ...syncState });
      }

      // Map Editor: Split Room (A10.9)
      if (req.method === 'POST' && pathname === '/api/map/room/split') {
        const body = await readBody(req);
        const mapId = body.mapId ?? latestState.map?.curMapId;
        const roomId = Number(body.roomId);
        const x1 = Number(body.x1);
        const y1 = Number(body.y1);
        const x2 = Number(body.x2);
        const y2 = Number(body.y2);
        if (!mapId || !sanitizeMapId(mapId)) {
          return sendJson(res, 400, { ok: false, error: 'Valid mapId is required' });
        }
        if (!Number.isInteger(roomId) || roomId < 0 || roomId > 255) {
          return sendJson(res, 400, { ok: false, error: 'Valid roomId is required' });
        }
        if (![x1, y1, x2, y2].every((n) => Number.isFinite(n) && Math.abs(n) <= 50)) {
          return sendJson(res, 400, { ok: false, error: 'Valid numeric split line coordinates are required' });
        }
        if (Math.hypot(x2 - x1, y2 - y1) < 0.1) {
          return sendJson(res, 400, { ok: false, error: 'Split line is too short (draw across the room)' });
        }

        const result = await robot.splitRoom(mapId, roomId, x1, y1, x2, y2, body.lang || latestState.curLang || 'en_US');
        const syncState = await maybeAutoResyncMap(mapId);
        broadcast('map_updated', { mapId: Number(mapId) || mapId, kind: 'room_split' });
        return sendJson(res, 200, { ok: true, mapId: Number(mapId) || mapId, roomId, result, ...syncState });
      }

      // Map Management: Rename Map (A10.5)
      if (req.method === 'POST' && pathname === '/api/map/rename') {
        const body = await readBody(req);
        const mapId = body.mapId ?? latestState.map?.curMapId;
        const name = String(body.name ?? '').trim();
        if (!mapId || !sanitizeMapId(mapId)) {
          return sendJson(res, 400, { ok: false, error: 'Valid mapId is required' });
        }
        if (!name || name.length > 40) {
          return sendJson(res, 400, { ok: false, error: 'Map name must be 1–40 characters' });
        }

        const result = await robot.renameMap(mapId, name);
        const cached = loadCachedMap(cfg.dataDir, mapId);
        if (cached && Array.isArray(cached.mapInfo)) {
          const entry = cached.mapInfo.find((m) => Number(m.mapHeadId) === Number(mapId));
          if (entry) {
            entry.mapName = name;
            cached.parsedAt = Date.now();
            saveCachedMap(cfg.dataDir, mapId, cached);
          }
        }
        broadcast('map_updated', { mapId: Number(mapId) || mapId, kind: 'map_rename', name });
        mqttBridge?.refreshMapSelector(latestState, true).catch(() => {});
        return sendJson(res, 200, { ok: true, mapId: Number(mapId) || mapId, name, result });
      }

      // Map Management: Delete Map (A10.4)
      if (req.method === 'POST' && pathname === '/api/map/delete') {
        const body = await readBody(req);
        const mapId = body.mapId;
        if (!mapId || !sanitizeMapId(mapId)) {
          return sendJson(res, 400, { ok: false, error: 'Valid mapId is required' });
        }
        const result = await robot.deleteMap(mapId);
        deleteCachedMap(cfg.dataDir, mapId);
        broadcast('map_updated', { mapId: Number(mapId) || mapId, kind: 'map_delete' });
        mqttBridge?.refreshMapSelector(latestState, true).catch(() => {});
        setTimeout(pollRobot, 500);
        return sendJson(res, 200, { ok: true, mapId: Number(mapId) || mapId, result });
      }

      // Map Management: Build New Map / Quick Mapping (A10.17 / A10.11)
      if (req.method === 'POST' && pathname === '/api/map/build-new') {
        const body = await readBody(req);
        const mode = Number(body.mode) === 2 ? 2 : 1;
        store.noteCommandTrigger('build_map', { mode });
        const result = await robot.buildNewMap(mode);
        setTimeout(pollRobot, 500);
        return sendJson(res, 200, { ok: true, mode, result });
      }

      // Map Management: Reset Current Map (A10.16 / A10.10)
      if (req.method === 'POST' && pathname === '/api/map/reset') {
        const curMapId = latestState.map?.curMapId;
        const result = await robot.resetMap();
        if (curMapId) deleteCachedMap(cfg.dataDir, curMapId);
        livePath = [];
        pathCursor = 0;
        latestPose = null;
        broadcast('map_updated', { mapId: curMapId, kind: 'map_reset' });
        setTimeout(pollRobot, 600);
        return sendJson(res, 200, { ok: true, result });
      }

      // Voice Language & Custom Voice Packs (P7.21 + Service 14)
      if (req.method === 'GET' && pathname === '/api/voice/status') {
        const status = await robot.getVoiceStatus();
        return sendJson(res, 200, {
          ok: true,
          curLang: latestState.curLang || null,
          ...status,
        });
      }

      if (req.method === 'POST' && pathname === '/api/voice/language') {
        const { lang } = await readBody(req);
        try {
          const result = await robot.setLanguage(lang);
          setTimeout(pollRobot, 400);
          return sendJson(res, 200, { ok: true, lang: String(lang).trim(), result });
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err.message });
        }
      }

      if (req.method === 'POST' && pathname === '/api/voice/install') {
        const { targetVoice, url: voiceUrl, md5 } = await readBody(req);
        try {
          const result = await robot.installVoicePack({ targetVoice, url: voiceUrl, md5 });
          return sendJson(res, 200, { ok: true, targetVoice, result });
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err.message });
        }
      }

      // Upload a local .zip voice pack, compute MD5, host over LAN, and flash to robot via A14.1
      if (req.method === 'POST' && pathname === '/api/voice/upload') {
        pruneVoicePacks();
        const { targetVoice, dataBase64 } = await readBody(req, 26 * 1024 * 1024);
        if (!targetVoice || !dataBase64) {
          return sendJson(res, 400, { ok: false, error: 'targetVoice and .zip file dataBase64 are required' });
        }
        const buf = Buffer.from(dataBase64, 'base64');
        if (buf.length < 4 || buf.length > 20 * 1024 * 1024) {
          return sendJson(res, 400, { ok: false, error: 'Voice pack .zip must be under 20 MB' });
        }
        // Verify ZIP magic bytes (PK\x03\x04)
        if (buf[0] !== 0x50 || buf[1] !== 0x4b) {
          return sendJson(res, 400, { ok: false, error: 'File does not appear to be a valid .zip archive' });
        }
        const lanIp = pickLanIpForRobot(cfg.ip);
        if (!lanIp) {
          return sendJson(res, 500, { ok: false, error: 'Could not determine local LAN IP reachable by the robot' });
        }
        const md5 = crypto.createHash('md5').update(buf).digest('hex');
        const tok = crypto.randomBytes(12).toString('hex');
        pendingVoicePacks.set(tok, { buf, md5, createdAt: Date.now() });
        const voiceUrl = `http://${lanIp}:${cfg.port}/api/voice/pkg/${tok}.zip`;
        try {
          const result = await robot.installVoicePack({ targetVoice, url: voiceUrl, md5 });
          return sendJson(res, 200, { ok: true, targetVoice, md5, size: buf.length, result });
        } catch (err) {
          pendingVoicePacks.delete(tok);
          return sendJson(res, 400, { ok: false, error: err.message });
        }
      }

      // Optional Xiaomi Cloud session status (never exposes secrets)
      if (req.method === 'GET' && pathname === '/api/cloud/status') {
        const session = loadCloudSession(cfg.dataDir);
        return sendJson(res, 200, {
          ok: true,
          hasSession: !!(session && session.serviceToken && session.ssecurity),
          server: session?.server || 'de',
          userId: session?.userId || null,
          savedAt: session?.savedAt || null,
        });
      }

      // Start QR Code Login (no password, no CAPTCHA)
      if (req.method === 'POST' && pathname === '/api/cloud/qr/start') {
        prunePending2FA();
        const { server = 'de', saveSession = false, syncNow = true } = await readBody(req);
        const cloud = new XiaomiCloudClient();
        const qr = await cloud.startQrLogin(server);
        const pendingId = crypto.randomBytes(12).toString('hex');
        pending2FASessions.set(pendingId, {
          cloud,
          server,
          saveSession: !!saveSession,
          syncNow: !!syncNow,
          createdAt: Date.now(),
        });
        return sendJson(res, 200, {
          ok: true,
          pendingId,
          qrDataUrl: qr.qrDataUrl,
          loginUrl: qr.loginUrl,
          timeoutSec: qr.timeoutSec,
        });
      }

      // Poll QR Code Login status
      if (req.method === 'POST' && pathname === '/api/cloud/qr/poll') {
        prunePending2FA();
        const { pendingId, saveSession, server } = await readBody(req);
        const pending = pending2FASessions.get(pendingId);
        if (!pending) {
          return sendJson(res, 200, { ok: false, status: 'expired', error: 'QR session expired' });
        }
        if (typeof saveSession === 'boolean') pending.saveSession = saveSession;
        if (server) {
          pending.server = server;
          pending.cloud.server = server;
        }
        const pollRes = await pending.cloud.pollQrLogin(8000);
        if (pollRes.status === 'pending') {
          return sendJson(res, 200, { ok: true, status: 'pending' });
        }
        if (pollRes.status !== 'done') {
          pending2FASessions.delete(pendingId);
          return sendJson(res, 200, { ok: false, status: pollRes.status, error: pollRes.message });
        }
        pending2FASessions.delete(pendingId);
        if (pending.saveSession) {
          saveCloudSession(cfg.dataDir, pollRes.session);
        }
        let syncResult = null;
        if (pending.syncNow) {
          syncResult = await syncMapsFromCloud({ robot, dataDir: cfg.dataDir, cloudClient: pending.cloud });
          if (syncResult.synced.length > 0) {
            broadcast('map_updated', { synced: syncResult.synced });
          }
        }
        return sendJson(res, 200, {
          ok: true,
          status: 'done',
          savedSession: pending.saveSession,
          server: pending.server,
          userId: pollRes.session.userId,
          syncResult,
        });
      }

      // Login to Xiaomi Cloud (password flow with CAPTCHA + 2FA support)
      if (req.method === 'POST' && pathname === '/api/cloud/login') {
        prunePending2FA();
        const { username, password, server = 'de', saveSession = false, syncNow = true } = await readBody(req);
        if (!username || !password) {
          return sendJson(res, 400, { ok: false, error: 'Username and password are required' });
        }
        const cloud = new XiaomiCloudClient();
        const loginRes = await cloud.login(username, password, server);
        if (!loginRes.ok) {
          if (loginRes.requiresCaptcha || loginRes.requires2FA) {
            const pendingId = crypto.randomBytes(12).toString('hex');
            pending2FASessions.set(pendingId, {
              cloud,
              server,
              saveSession: !!saveSession,
              syncNow: !!syncNow,
              createdAt: Date.now(),
            });
            return sendJson(res, 200, {
              ok: false,
              requiresCaptcha: !!loginRes.requiresCaptcha,
              captchaDataUrl: loginRes.captchaDataUrl || null,
              requires2FA: !!loginRes.requires2FA,
              pendingId,
              method: loginRes.method || 'email',
              message: loginRes.message,
            });
          }
          return sendJson(res, 401, { ok: false, error: loginRes.message });
        }
        if (saveSession) {
          saveCloudSession(cfg.dataDir, loginRes.session);
        }
        let syncResult = null;
        if (syncNow) {
          syncResult = await syncMapsFromCloud({ robot, dataDir: cfg.dataDir, cloudClient: cloud });
          if (syncResult.synced.length > 0) {
            broadcast('map_updated', { synced: syncResult.synced });
          }
        }
        return sendJson(res, 200, {
          ok: true,
          savedSession: !!saveSession,
          server,
          userId: loginRes.session.userId,
          syncResult,
        });
      }

      // Submit user-entered CAPTCHA code on pending password login
      if (req.method === 'POST' && pathname === '/api/cloud/captcha') {
        prunePending2FA();
        const { pendingId, captCode } = await readBody(req);
        const pending = pending2FASessions.get(pendingId);
        if (!pending) {
          return sendJson(res, 400, { ok: false, error: 'Login session expired. Please try again.' });
        }
        const capRes = await pending.cloud.submitCaptcha(captCode);
        if (!capRes.ok) {
          if (capRes.requiresCaptcha || capRes.requires2FA) {
            return sendJson(res, 200, {
              ok: false,
              requiresCaptcha: !!capRes.requiresCaptcha,
              captchaDataUrl: capRes.captchaDataUrl || null,
              requires2FA: !!capRes.requires2FA,
              pendingId,
              method: capRes.method || 'email',
              message: capRes.message,
            });
          }
          pending2FASessions.delete(pendingId);
          return sendJson(res, 401, { ok: false, error: capRes.message });
        }
        pending2FASessions.delete(pendingId);
        if (pending.saveSession) {
          saveCloudSession(cfg.dataDir, capRes.session);
        }
        let syncResult = null;
        if (pending.syncNow) {
          syncResult = await syncMapsFromCloud({ robot, dataDir: cfg.dataDir, cloudClient: pending.cloud });
          if (syncResult.synced.length > 0) {
            broadcast('map_updated', { synced: syncResult.synced });
          }
        }
        return sendJson(res, 200, {
          ok: true,
          savedSession: pending.saveSession,
          server: pending.server,
          userId: capRes.session.userId,
          syncResult,
        });
      }

      // Complete 2FA verification using the same Xiaomi session cookie jar
      if (req.method === 'POST' && pathname === '/api/cloud/verify-2fa') {
        prunePending2FA();
        const { pendingId, code } = await readBody(req);
        const pending = pending2FASessions.get(pendingId);
        if (!pending) {
          return sendJson(res, 400, { ok: false, error: '2FA session expired. Please sign in again.' });
        }
        const verifyRes = await pending.cloud.verify2FA(code);
        if (!verifyRes.ok) {
          return sendJson(res, 401, { ok: false, error: verifyRes.message });
        }
        pending2FASessions.delete(pendingId);
        if (pending.saveSession) {
          saveCloudSession(cfg.dataDir, verifyRes.session);
        }
        let syncResult = null;
        if (pending.syncNow) {
          syncResult = await syncMapsFromCloud({ robot, dataDir: cfg.dataDir, cloudClient: pending.cloud });
          if (syncResult.synced.length > 0) {
            broadcast('map_updated', { synced: syncResult.synced });
          }
        }
        return sendJson(res, 200, {
          ok: true,
          savedSession: pending.saveSession,
          server: pending.server,
          userId: verifyRes.session.userId,
          syncResult,
        });
      }

      // Resend 2FA code (switch between email/phone if needed)
      if (req.method === 'POST' && pathname === '/api/cloud/resend-2fa') {
        prunePending2FA();
        const { pendingId, method } = await readBody(req);
        const pending = pending2FASessions.get(pendingId);
        if (!pending) {
          return sendJson(res, 400, { ok: false, error: '2FA session expired. Please sign in again.' });
        }
        const r = await pending.cloud.resend2FACode(method || null);
        return sendJson(res, r.ok ? 200 : 400, r);
      }

      // Forget saved Xiaomi Cloud session
      if (req.method === 'POST' && pathname === '/api/cloud/logout') {
        clearCloudSession(cfg.dataDir);
        return sendJson(res, 200, { ok: true });
      }

      // On-demand map sync using saved cloud session
      if (req.method === 'POST' && pathname === '/api/map/sync') {
        const body = await readBody(req);
        const session = loadCloudSession(cfg.dataDir);
        if (!session || !session.serviceToken) {
          return sendJson(res, 401, {
            ok: false,
            needsLogin: true,
            error: 'No saved Xiaomi Cloud session. Sign in once or run `npm run sync-map`.',
          });
        }
        const cloud = new XiaomiCloudClient(session);
        const mapIds = body.mapId ? [Number(body.mapId)] : null;
        const result = await syncMapsFromCloud({ robot, dataDir: cfg.dataDir, cloudClient: cloud, mapIds });
        if (result.synced.length > 0) {
          broadcast('map_updated', { synced: result.synced });
        } else if (result.errors.some((e) => /HTTP 401|expired|auth/i.test(e.error || ''))) {
          clearCloudSession(cfg.dataDir);
          return sendJson(res, 401, {
            ok: false,
            needsLogin: true,
            error: 'Saved Xiaomi Cloud session expired. Please sign in again.',
          });
        }
        return sendJson(res, 200, { ok: true, ...result });
      }

      // Primary actions
      if (req.method === 'POST' && pathname === '/api/action') {
        const { action } = await readBody(req);
        let result;
        switch (action) {
          case 'start':
            store.noteCommandTrigger('full');
            result = await robot.startClean();
            break;
          case 'stop':
          case 'pause':
            result = await robot.stopOrPause();
            break;
          case 'sweep':
            store.noteCommandTrigger('sweep');
            result = await robot.startSweepOnly();
            break;
          case 'sweep_mop':
            store.noteCommandTrigger('sweep_mop');
            result = await robot.startSweepAndMop();
            break;
          case 'mop':
            store.noteCommandTrigger('mop');
            result = await robot.startMopOnly();
            break;
          case 'edge':
            store.noteCommandTrigger('edge');
            result = await robot.startEdgeClean();
            break;
          case 'calibrate':
            result = await robot.calibrateSensors();
            break;
          case 'dock':
            result = await robot.returnToDock();
            break;
          case 'locate':
            result = await robot.locate();
            break;
          default:
            return sendJson(res, 400, { ok: false, error: `Unknown action: ${action}` });
        }
        setTimeout(pollRobot, 400);
        return sendJson(res, 200, { ok: true, action, result });
      }

      // Room cleaning
      if (req.method === 'POST' && pathname === '/api/rooms/clean') {
        const { roomIds, mode = 0, oper = 1 } = await readBody(req);
        if (!roomIds || (Array.isArray(roomIds) && roomIds.length === 0)) {
          return sendJson(res, 400, { ok: false, error: 'Select at least one room ID' });
        }
        // Resolve human room names from cached map for cleaner history entries
        const cachedMap = latestState.map?.curMapId ? loadCachedMap(cfg.dataDir, latestState.map.curMapId) : null;
        const roomNames = (Array.isArray(roomIds) ? roomIds : [roomIds]).map((id) => {
          const found = cachedMap?.rooms?.find((r) => Number(r.id) === Number(id));
          return found ? found.name : `Room #${id}`;
        });
        store.noteCommandTrigger('rooms', { roomIds, roomNames });
        const result = await robot.cleanRooms(roomIds, { mode, oper });
        setTimeout(pollRobot, 400);
        return sendJson(res, 200, { ok: true, result });
      }

      // Settings updates
      if (req.method === 'POST' && pathname === '/api/settings') {
        const body = await readBody(req);
        const results = {};
        if (body.mode !== undefined) results.mode = await robot.setMode(body.mode);
        if (body.suction !== undefined) results.suction = await robot.setSuction(body.suction);
        if (body.waterLevel !== undefined) results.waterLevel = await robot.setWaterLevel(body.waterLevel);
        if (body.mopRoute !== undefined) results.mopRoute = await robot.setMopRoute(body.mopRoute);
        if (body.repeatClean !== undefined) results.repeatClean = await robot.setRepeatClean(body.repeatClean);
        if (body.carpetBoost !== undefined) results.carpetBoost = await robot.setCarpetBoost(body.carpetBoost);
        if (body.carpetAvoid !== undefined) results.carpetAvoid = await robot.setCarpetAvoid(body.carpetAvoid);
        if (body.volume !== undefined) results.volume = await robot.setVolume(body.volume);
        if (body.rememberMap !== undefined) results.rememberMap = await robot.setRememberMap(body.rememberMap);
        if (body.mapUploads !== undefined) results.mapUploads = await robot.setMapUploads(body.mapUploads);
        if (body.dnd !== undefined) results.dnd = await robot.setDnd(body.dnd);
        setTimeout(pollRobot, 350);
        return sendJson(res, 200, { ok: true, results });
      }

      // Manual D-pad remote control
      if (req.method === 'POST' && pathname === '/api/direction') {
        const { direction } = await readBody(req);
        const result = await robot.sendDirection(direction);
        return sendJson(res, 200, { ok: true, direction, result });
      }

      // Consumable reset
      if (req.method === 'POST' && pathname === '/api/consumables/reset') {
        const { type } = await readBody(req);
        const result = await robot.resetConsumable(type);
        setTimeout(pollRobot, 400);
        return sendJson(res, 200, { ok: true, type, result });
      }

      // Raw MIoT inspector (secrets redacted in response)
      if (req.method === 'POST' && pathname === '/api/raw') {
        const { type, siid, piid, aiid, value, inArgs, method, params } = await readBody(req);
        let result;
        if (type === 'get') {
          result = await robot.rawGetProperties([{ siid: Number(siid), piid: Number(piid) }]);
        } else if (type === 'set') {
          result = await robot.rawSetProperty(siid, piid, value);
          setTimeout(pollRobot, 400);
        } else if (type === 'action') {
          result = await robot.rawAction(siid, aiid, Array.isArray(inArgs) ? inArgs : []);
          setTimeout(pollRobot, 400);
        } else if (type === 'rpc') {
          result = await robot.rawRpc(method, params ?? []);
        } else {
          return sendJson(res, 400, { ok: false, error: `Unknown raw request type: ${type}` });
        }
        return sendJson(res, 200, { ok: true, result: redactSecrets(result) });
      }

      // Downloadable Home Assistant Lovelace Card JS
      if (req.method === 'GET' && pathname === '/xiaomi-s10-card.js') {
        fs.readFile(LOVELACE_CARD_PATH, (err, content) => {
          if (err) {
            res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('Lovelace card file not found');
            return;
          }
          res.writeHead(200, {
            'Content-Type': 'application/javascript; charset=utf-8',
            'Cache-Control': 'no-cache',
          });
          res.end(content);
        });
        return;
      }

      // Static web UI
      if (req.method === 'GET') {
        return serveStatic(req, res, pathname);
      }

      sendJson(res, 404, { ok: false, error: 'Not found' });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err.message });
    }
  });

  server.listen(cfg.port, cfg.host, () => {
    console.log(`Xiaomi S10 Local Control running:`);
    console.log(`  Local:   http://localhost:${cfg.port}`);
    if (cfg.host === '0.0.0.0') {
      for (const list of Object.values(os.networkInterfaces())) {
        for (const iface of list || []) {
          if (iface.family === 'IPv4' && !iface.internal && !iface.address.startsWith('169.254.')) {
            console.log(`  Network: http://${iface.address}:${cfg.port}`);
          }
        }
      }
    }
    console.log(`Target robot: ${cfg.model} @ ${cfg.ip} (LAN-only MiIO UDP)`);
  });

  const shutdown = () => {
    clearInterval(pollTimer);
    clearInterval(pathTimer);
    mqttBridge?.stop();
    for (const res of sseClients) res.end();
    server.close(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  return server;
}

if (require.main === module) {
  startServer();
}

module.exports = { startServer, redactSecrets, isAllowedIngressClient };
