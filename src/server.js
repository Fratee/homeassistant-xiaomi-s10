const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadConfig, ROOT_DIR } = require('./config');
const { MiioClient } = require('./miio');
const { S10Robot } = require('./s10');
const {
  decodeAndParseMap,
  saveCachedMap,
  loadCachedMap,
  listCachedMaps,
} = require('./map-parser');
const {
  XiaomiCloudClient,
  loadCloudSession,
  saveCloudSession,
  clearCloudSession,
  syncMapsFromCloud,
} = require('./cloud-sync');

const PUBLIC_DIR = path.join(ROOT_DIR, 'public');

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

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function serveStatic(req, res, pathname) {
  const cleanPath = pathname === '/' ? '/index.html' : pathname;
  const resolved = path.resolve(PUBLIC_DIR, '.' + cleanPath);
  if (!resolved.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  fs.readFile(resolved, (err, content) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    const ext = path.extname(resolved).toLowerCase();
    res.writeHead(200, {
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
  let lastPoseId = 0;
  let latestPose = null;
  let pathPollInFlight = false;

  // Pending 2FA login sessions held in memory only (10-min TTL)
  const pending2FASessions = new Map();
  function prunePending2FA() {
    const cutoff = Date.now() - 10 * 60 * 1000;
    for (const [id, entry] of pending2FASessions) {
      if (entry.createdAt < cutoff) pending2FASessions.delete(id);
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

      // Reset live path when transitioning from idle/docked to active cleaning
      if (state.isActive && !wasActive) {
        livePath = [];
        lastPoseId = 0;
        latestPose = null;
        broadcast('path', { curMapId: state.map?.curMapId, points: livePath, latestPose, reset: true });
      }
      wasActive = !!state.isActive;

      latestState = { ...state, info: deviceInfo };
      broadcast('state', latestState);
      return latestState;
    } catch (err) {
      latestState = {
        ...latestState,
        online: false,
        timestamp: Date.now(),
        error: err.message,
        info: deviceInfo,
      };
      broadcast('state', latestState);
      return latestState;
    } finally {
      pollInFlight = false;
    }
  }

  async function pollLivePath() {
    if (pathPollInFlight || !latestState.online || !latestState.isActive) return;
    pathPollInFlight = true;
    try {
      const res = await robot.getCurrentPath(lastPoseId, lastPoseId + 200);
      if (res.points && res.points.length > 0) {
        for (const pt of res.points) {
          if (pt.poseId >= lastPoseId) {
            livePath.push(pt);
            lastPoseId = pt.poseId + 1;
            latestPose = pt;
          }
        }
        // Cap in-memory trail to 15,000 points
        if (livePath.length > 15000) {
          livePath = livePath.slice(-15000);
        }
        broadcast('path', {
          curMapId: latestState.map?.curMapId,
          points: livePath,
          latestPose,
        });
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

    try {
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

      // Saved maps & rooms from robot over LAN
      if (req.method === 'GET' && pathname === '/api/maps') {
        const maps = await robot.getMapList();
        const reqMapId = url.searchParams.get('mapId');
        const activeMap = maps.find((m) => m.cur) || maps[0];
        const targetMapId = reqMapId ? Number(reqMapId) : activeMap?.id ?? latestState?.map?.curMapId;
        const roomData = targetMapId ? await robot.getRoomList(targetMapId) : { mapId: null, rooms: [] };
        const cachedIds = listCachedMaps(cfg.dataDir);
        return sendJson(res, 200, {
          ok: true,
          maps: maps.map((m) => ({ ...m, cached: cachedIds.includes(String(m.id)) })),
          curMapId: roomData.mapId,
          rooms: roomData.rooms,
          cachedIds,
        });
      }

      // Switch active saved map
      if (req.method === 'POST' && pathname === '/api/maps/select') {
        const body = await readBody(req);
        if (!body.mapId) return sendJson(res, 400, { ok: false, error: 'Missing mapId' });
        const result = await robot.setCurrentMap(body.mapId);
        livePath = [];
        lastPoseId = 0;
        latestPose = null;
        setTimeout(pollRobot, 500);
        return sendJson(res, 200, { ok: true, result });
      }

      // Cached floorplan map data + live LAN path
      if (req.method === 'GET' && pathname === '/api/map/data') {
        const reqMapId = url.searchParams.get('mapId');
        const cachedIds = listCachedMaps(cfg.dataDir);
        const mapId = reqMapId || (latestState.map?.curMapId ? String(latestState.map.curMapId) : cachedIds[0]);
        if (!mapId) {
          return sendJson(res, 200, { ok: true, cached: false, mapId: null, cachedIds, livePath, latestPose });
        }
        const map = loadCachedMap(cfg.dataDir, mapId);
        if (!map) {
          return sendJson(res, 200, { ok: true, cached: false, mapId: Number(mapId), cachedIds, livePath, latestPose });
        }
        return sendJson(res, 200, {
          ok: true,
          cached: true,
          mapId: Number(mapId),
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
        const rawBuf = Buffer.from(body.dataBase64, 'base64');
        const cryptoParams = await robot.getMapCryptoParams();
        const parsed = decodeAndParseMap(rawBuf, cryptoParams);
        const mapId = body.mapId || parsed.head?.mapHeadId || latestState.map?.curMapId || 'imported';
        saveCachedMap(cfg.dataDir, mapId, parsed, rawBuf);
        broadcast('map_updated', { mapId: Number(mapId) || mapId });
        return sendJson(res, 200, { ok: true, mapId: Number(mapId) || mapId, map: parsed });
      }

      // Zone clean from canvas drag
      if (req.method === 'POST' && pathname === '/api/map/zone') {
        const { zones } = await readBody(req);
        if (!Array.isArray(zones) || zones.length === 0) {
          return sendJson(res, 400, { ok: false, error: 'Draw at least one zone rectangle' });
        }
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
        const result = await robot.startPointClean(Number(x), Number(y));
        setTimeout(pollRobot, 400);
        return sendJson(res, 200, { ok: true, result });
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
            result = await robot.startClean();
            break;
          case 'stop':
          case 'pause':
            result = await robot.stopOrPause();
            break;
          case 'sweep':
            result = await robot.startSweepOnly();
            break;
          case 'sweep_mop':
            result = await robot.startSweepAndMop();
            break;
          case 'mop':
            result = await robot.startMopOnly();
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

      // Raw MIoT inspector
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
        return sendJson(res, 200, { ok: true, result });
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

module.exports = { startServer };
