// Persistent local store for cleaning history & robot attention/issue notifications
// Stored under data/ (gitignored) and designed to attach cleanly to Home Assistant webhooks/MQTT later.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const MAX_HISTORY_RECORDS = 500;
const MAX_NOTIFICATIONS = 200;
const MAX_SAVED_PATH_POINTS = 1000;
const CONSUMABLE_WARN_PCT = 10;
const LOW_BATTERY_PCT = 15;
const PAUSED_WARN_MS = 10 * 60 * 1000; // 10 minutes
const OFFLINE_WARN_MS = 5 * 60 * 1000; // 5 minutes continuous offline

const BLOCKED_WEBHOOK_HOSTS = new Set([
  'supervisor',
  'hassio',
  '169.254.169.254',
  'metadata.google.internal',
  '0.0.0.0',
]);

function validateWebhookUrl(rawUrl) {
  const trimmed = String(rawUrl ?? '').trim();
  if (!trimmed) return '';
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch (_) {
    throw new Error('Invalid webhook URL format');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Webhook URL must use http:// or https://');
  }
  const host = parsed.hostname.toLowerCase();
  if (BLOCKED_WEBHOOK_HOSTS.has(host) || host.startsWith('169.254.')) {
    throw new Error(`Blocked webhook host: ${host}`);
  }
  return parsed.toString();
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (_) {
    return fallback;
  }
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

function downsamplePath(points, maxPts = MAX_SAVED_PATH_POINTS) {
  if (!Array.isArray(points) || points.length <= maxPts) {
    return (points || []).map((p) => ({ x: p.x, y: p.y, update: p.update ?? 1 }));
  }
  const step = points.length / maxPts;
  const out = [];
  for (let i = 0; i < maxPts; i++) {
    const p = points[Math.floor(i * step)];
    out.push({ x: p.x, y: p.y, update: p.update ?? 1 });
  }
  const last = points[points.length - 1];
  out[out.length - 1] = { x: last.x, y: last.y, update: last.update ?? 1 };
  return out;
}

class RobotStore {
  constructor({ dataDir, webhookUrl = null, onNotification = null, onHistoryChange = null }) {
    this.dataDir = dataDir;
    this.historyPath = path.join(dataDir, 'history.json');
    this.notificationsPath = path.join(dataDir, 'notifications.json');
    this.settingsPath = path.join(dataDir, 'store-settings.json');

    this.onNotification = onNotification;
    this.onHistoryChange = onHistoryChange;

    this.history = readJsonSafe(this.historyPath, []);
    this.notifications = readJsonSafe(this.notificationsPath, []);
    this.settings = readJsonSafe(this.settingsPath, {
      webhookUrl: webhookUrl || '',
      consumableWarnPct: CONSUMABLE_WARN_PCT,
      activeConsumableKeys: [],
    });
    if (webhookUrl && !this.settings.webhookUrl) {
      this.settings.webhookUrl = webhookUrl;
    }
    if (!Array.isArray(this.settings.activeConsumableKeys)) {
      this.settings.activeConsumableKeys = [];
    }

    // Close any dangling in_progress session from a previous server restart
    let recovered = false;
    for (const rec of this.history) {
      if (rec.status === 'in_progress') {
        rec.status = 'interrupted';
        rec.endedAt = rec.updatedAt || rec.startedAt;
        recovered = true;
      }
    }
    if (recovered) this._saveHistory();

    // Runtime state for session & alert edge-detection
    this.activeSession = null;
    this.pendingTrigger = null; // e.g. { trigger: 'rooms', rooms: [10, 11] }
    this.activeAlerts = new Set(); // keys currently active so we don't duplicate
    this.offlineSince = null;
    this.pausedSince = null;
    this.lastFaultCode = null;
    this.wasCleaning = false;

    // Seed activeAlerts with any previously notified consumables (persisted even after Clear or >200 alerts)
    for (const key of this.settings.activeConsumableKeys) {
      if (typeof key === 'string' && key.startsWith('consumable:')) {
        this.activeAlerts.add(key);
      }
    }
    for (const n of this.notifications) {
      if (!n.resolved && n.key && n.key.startsWith('consumable:')) {
        this.activeAlerts.add(n.key);
      }
    }
  }

  _syncPersistedConsumableAlerts() {
    const next = Array.from(this.activeAlerts)
      .filter((k) => k.startsWith('consumable:'))
      .sort();
    const prev = Array.isArray(this.settings.activeConsumableKeys)
      ? this.settings.activeConsumableKeys
      : [];
    if (next.length !== prev.length || next.some((k, i) => k !== prev[i])) {
      this.settings.activeConsumableKeys = next;
      this._saveSettings();
    }
  }

  _saveHistory() {
    if (this.history.length > MAX_HISTORY_RECORDS) {
      this.history = this.history.slice(0, MAX_HISTORY_RECORDS);
    }
    writeJsonAtomic(this.historyPath, this.history);
  }

  _saveNotifications() {
    if (this.notifications.length > MAX_NOTIFICATIONS) {
      this.notifications = this.notifications.slice(0, MAX_NOTIFICATIONS);
    }
    writeJsonAtomic(this.notificationsPath, this.notifications);
  }

  _saveSettings() {
    writeJsonAtomic(this.settingsPath, this.settings);
  }

  getSettings() {
    return {
      webhookUrl: this.settings.webhookUrl,
      consumableWarnPct: this.settings.consumableWarnPct,
    };
  }

  updateSettings(patch) {
    if (typeof patch.webhookUrl === 'string') {
      this.settings.webhookUrl = validateWebhookUrl(patch.webhookUrl);
    }
    if (Number.isFinite(Number(patch.consumableWarnPct))) {
      this.settings.consumableWarnPct = Math.max(0, Math.min(50, Number(patch.consumableWarnPct)));
    }
    this._saveSettings();
    return this.getSettings();
  }

  // Record user-initiated trigger context (e.g. room clean / zone clean / goto / full clean)
  noteCommandTrigger(trigger, meta = {}) {
    this.pendingTrigger = { trigger, meta, at: Date.now() };
  }

  // --- Notifications ---
  emitAlert({ key, severity = 'warning', category = 'robot', title, message, details = null }) {
    if (key && this.activeAlerts.has(key)) return null;
    if (key) {
      this.activeAlerts.add(key);
      if (key.startsWith('consumable:')) this._syncPersistedConsumableAlerts();
    }

    const note = {
      id: crypto.randomBytes(6).toString('hex'),
      key: key || null,
      severity, // 'error' | 'warning' | 'info'
      category, // 'fault' | 'connectivity' | 'battery' | 'consumable' | 'cleaning' | 'hardware'
      title,
      message,
      details,
      timestamp: Date.now(),
      acknowledged: false,
      resolved: false,
      resolvedAt: null,
    };

    this.notifications.unshift(note);
    this._saveNotifications();
    this.onNotification?.(note);
    this._dispatchWebhook('notification', note);
    return note;
  }

  resolveAlert(key) {
    if (!this.activeAlerts.has(key)) return false;
    this.activeAlerts.delete(key);
    if (key && key.startsWith('consumable:')) this._syncPersistedConsumableAlerts();
    let changed = false;
    for (const n of this.notifications) {
      if (n.key === key && !n.resolved) {
        n.resolved = true;
        n.resolvedAt = Date.now();
        changed = true;
      }
    }
    if (changed) this._saveNotifications();
    return changed;
  }

  getNotifications({ unreadOnly = false, limit = 50 } = {}) {
    let list = this.notifications;
    if (unreadOnly) list = list.filter((n) => !n.acknowledged);
    return {
      unreadCount: this.notifications.filter((n) => !n.acknowledged).length,
      activeIssuesCount: this.notifications.filter((n) => !n.acknowledged && !n.resolved && n.severity !== 'info').length,
      items: list.slice(0, limit),
    };
  }

  acknowledgeNotification(id = null) {
    let count = 0;
    for (const n of this.notifications) {
      if (id === null || n.id === id) {
        if (!n.acknowledged) {
          n.acknowledged = true;
          count++;
        }
      }
    }
    if (count > 0) this._saveNotifications();
    return count;
  }

  clearNotifications() {
    // Keep activeAlerts intact (and persist active consumable keys) so ongoing conditions
    // like 0% consumables do not immediately re-trigger on the next poll or after restart.
    this._syncPersistedConsumableAlerts();
    this.notifications = [];
    this._saveNotifications();
  }

  async _dispatchWebhook(event, payload) {
    const url = this.settings.webhookUrl;
    if (!url) return;
    try {
      const safeUrl = validateWebhookUrl(url);
      if (!safeUrl) return;
      await fetch(safeUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(5000) : undefined,
        body: JSON.stringify({
          source: 'xiaomi-s10-local',
          event,
          timestamp: Date.now(),
          payload,
        }),
      });
    } catch (_) {
      // Never crash poller if webhook endpoint is unreachable
    }
  }

  // --- Cleaning History ---
  getHistory({ limit = 50, includePath = false } = {}) {
    const items = this.history.slice(0, limit).map((r) => {
      if (includePath) return r;
      const { path: _p, ...rest } = r;
      return rest;
    });

    let totalAreaM2 = 0;
    let totalDurationMin = 0;
    let completedCount = 0;
    for (const r of this.history) {
      totalAreaM2 += Number(r.areaM2 || 0);
      totalDurationMin += Number(r.durationMin || 0);
      if (r.status === 'completed') completedCount++;
    }

    return {
      summary: {
        totalRuns: this.history.length,
        completedRuns: completedCount,
        totalAreaM2: Math.round(totalAreaM2 * 10) / 10,
        totalDurationMin: Math.round(totalDurationMin),
        activeSessionId: this.activeSession?.id || null,
      },
      items,
    };
  }

  getHistoryRecord(id) {
    return this.history.find((r) => r.id === id) || null;
  }

  deleteHistoryRecord(id) {
    const idx = this.history.findIndex((r) => r.id === id);
    if (idx === -1) return false;
    if (this.activeSession && this.activeSession.id === id) {
      this.activeSession = null;
    }
    this.history.splice(idx, 1);
    this._saveHistory();
    this.onHistoryChange?.();
    return true;
  }

  clearHistory() {
    this.history = this.activeSession ? [this.activeSession] : [];
    this._saveHistory();
    this.onHistoryChange?.();
  }

  // --- Core state observer called on every poll cycle ---
  processState(state, livePath = []) {
    const now = Date.now();

    // 1. Offline detection (debounced > 5 min)
    if (!state.online) {
      if (!this.offlineSince) this.offlineSince = now;
      if (now - this.offlineSince > OFFLINE_WARN_MS) {
        this.emitAlert({
          key: 'connectivity:offline',
          severity: 'warning',
          category: 'connectivity',
          title: 'Robot Offline',
          message: `Xiaomi S10 has been unreachable on LAN for over 5 minutes (${state.error || 'timeout'}).`,
        });
      }
      return;
    }

    if (this.offlineSince) {
      const wasAlerted = this.activeAlerts.has('connectivity:offline');
      this.offlineSince = null;
      if (wasAlerted) {
        this.resolveAlert('connectivity:offline');
        this.emitAlert({
          key: null,
          severity: 'info',
          category: 'connectivity',
          title: 'Robot Back Online',
          message: 'Xiaomi S10 reconnected over LAN.',
        });
      }
    }

    // 2. Hardware / Navigation Faults
    if (state.faultIsError) {
      const faultKey = `fault:${state.fault}`;
      if (this.lastFaultCode && this.lastFaultCode !== state.fault) {
        this.resolveAlert(`fault:${this.lastFaultCode}`);
      }
      this.lastFaultCode = state.fault;
      this.emitAlert({
        key: faultKey,
        severity: 'error',
        category: 'fault',
        title: `Robot Needs Attention (Code ${state.fault})`,
        message: state.faultText || `Fault code ${state.fault} reported by robot.`,
        details: { fault: state.fault, status: state.statusText },
      });
    } else if (this.lastFaultCode !== null) {
      this.resolveAlert(`fault:${this.lastFaultCode}`);
      this.lastFaultCode = null;
    }

    // 3. Low Battery (when not charging)
    if (typeof state.battery === 'number') {
      if (state.battery <= LOW_BATTERY_PCT && state.status !== 4) {
        this.emitAlert({
          key: 'battery:low',
          severity: 'warning',
          category: 'battery',
          title: `Low Battery (${state.battery}%)`,
          message: `Robot battery dropped to ${state.battery}% while ${state.statusText}.`,
          details: { battery: state.battery },
        });
      } else if (state.battery > LOW_BATTERY_PCT + 5 || state.status === 4) {
        this.resolveAlert('battery:low');
      }
    }

    // 4. Paused too long (>10 min)
    if (state.status === 2) {
      if (!this.pausedSince) this.pausedSince = now;
      if (now - this.pausedSince >= PAUSED_WARN_MS) {
        this.emitAlert({
          key: 'cleaning:paused',
          severity: 'warning',
          category: 'cleaning',
          title: 'Robot Paused Too Long',
          message: 'Robot has been paused for over 10 minutes and may need attention.',
        });
      }
    } else {
      this.pausedSince = null;
      this.resolveAlert('cleaning:paused');
    }

    // 5. Consumables check (Main brush, Side brush, HEPA filter, Mop pad)
    if (state.consumables) {
      const threshold = this.settings.consumableWarnPct ?? CONSUMABLE_WARN_PCT;
      const checks = [
        { key: 'main', label: 'Main Brush', item: state.consumables.mainBrush },
        { key: 'side', label: 'Side Brush', item: state.consumables.sideBrush },
        { key: 'hepa', label: 'HEPA Filter', item: state.consumables.hepa },
        { key: 'mop', label: 'Mop Pad', item: state.consumables.mop },
      ];
      for (const c of checks) {
        const alertKey = `consumable:${c.key}`;
        if (threshold <= 0) {
          this.resolveAlert(alertKey);
          continue;
        }
        if (typeof c.item?.life === 'number') {
          if (c.item.life <= threshold) {
            this.emitAlert({
              key: alertKey,
              severity: 'warning',
              category: 'consumable',
              title: `${c.label} Needs Replacement (${c.item.life}%)`,
              message: `${c.label} has ${c.item.life}% life remaining (${c.item.hours ?? 0}h left).`,
              details: { consumable: c.key, life: c.item.life, hours: c.item.hours },
            });
          } else {
            this.resolveAlert(alertKey);
          }
        }
      }
    }

    // 6. Dust Box / Tank missing check
    if (state.doorState === 0) {
      this.emitAlert({
        key: 'hardware:no-tank',
        severity: 'warning',
        category: 'hardware',
        title: 'Dust Box / Tank Removed',
        message: 'No dust box or water tank detected on the robot.',
      });
    } else {
      this.resolveAlert('hardware:no-tank');
    }

    // 7. Cleaning session lifecycle tracking
    // Active cleaning statuses: 5 = Sweeping, 6 = Sweeping & Mopping, 7 = Mopping
    const isCleaningNow = state.status === 5 || state.status === 6 || state.status === 7;
    const isReturning = state.status === 3;
    const isPaused = state.status === 2;

    if (isCleaningNow && !this.activeSession) {
      // Use recent command trigger if triggered within last 60s
      const triggerCtx =
        this.pendingTrigger && now - this.pendingTrigger.at < 60000
          ? this.pendingTrigger
          : { trigger: (state.sweepTypeText || 'auto').toLowerCase(), meta: {} };
      this.pendingTrigger = null;

      this.activeSession = {
        id: crypto.randomBytes(6).toString('hex'),
        startedAt: now,
        updatedAt: now,
        endedAt: null,
        status: 'in_progress',
        mapId: state.map?.curMapId ?? null,
        trigger: triggerCtx.trigger,
        triggerMeta: triggerCtx.meta || {},
        mode: state.mode,
        modeText: state.modeText || 'Sweep',
        sweepType: state.sweepType,
        sweepTypeText: state.sweepTypeText || 'Global',
        suction: state.suction,
        suctionText: state.suctionText || 'Standard',
        waterLevel: state.waterLevel,
        waterLevelText: state.waterLevelText || 'Medium',
        batteryStart: state.battery,
        batteryEnd: state.battery,
        areaM2: state.cleaningArea || 0,
        durationMin: state.cleaningTime || 0,
        fault: 0,
        faultText: null,
        pathPointCount: 0,
        path: [],
      };
      this.history.unshift(this.activeSession);
      this._saveHistory();
      this.onHistoryChange?.();
    } else if (this.activeSession) {
      // Update active session metrics while cleaning, paused, or returning to dock
      const s = this.activeSession;
      s.updatedAt = now;
      if (typeof state.cleaningArea === 'number' && state.cleaningArea >= s.areaM2) {
        s.areaM2 = state.cleaningArea;
      }
      if (typeof state.cleaningTime === 'number' && state.cleaningTime >= s.durationMin) {
        s.durationMin = state.cleaningTime;
      }
      if (typeof state.battery === 'number') s.batteryEnd = state.battery;
      if (state.faultIsError) {
        s.fault = state.fault;
        s.faultText = state.faultText;
      }
      if (Array.isArray(livePath) && livePath.length > 0) {
        s.pathPointCount = livePath.length;
        s.path = downsamplePath(livePath);
      }

      // Session finishes when robot docks/charges (4), goes idle (1), or sleeps (0)
      if (!isCleaningNow && !isReturning && !isPaused) {
        s.endedAt = now;
        // Fallback duration from wall-clock elapsed if robot reported 0 min
        if (!s.durationMin) {
          s.durationMin = Math.max(1, Math.round((now - s.startedAt) / 60000));
        }
        if (s.fault) {
          s.status = 'error';
        } else if (state.status === 4) {
          s.status = 'completed';
        } else {
          s.status = 'stopped';
        }
        const finished = { ...s };
        this.activeSession = null;
        this._saveHistory();
        this.onHistoryChange?.();

        const summaryText = `${finished.areaM2} m² in ${finished.durationMin} min (${finished.modeText})`;
        this.emitAlert({
          key: null,
          severity: finished.status === 'error' ? 'error' : 'info',
          category: 'cleaning',
          title:
            finished.status === 'completed'
              ? 'Cleaning Completed'
              : finished.status === 'error'
              ? 'Cleaning Stopped with Error'
              : 'Cleaning Stopped',
          message:
            finished.status === 'error'
              ? `${summaryText} — ${finished.faultText}`
              : summaryText,
          details: { sessionId: finished.id, areaM2: finished.areaM2, durationMin: finished.durationMin },
        });
        this._dispatchWebhook('cleaning_finished', finished);
      } else if (now - (s._lastSavedAt || 0) > 15000) {
        s._lastSavedAt = now;
        this._saveHistory();
      }
    }

    this.wasCleaning = isCleaningNow;
  }
}

module.exports = {
  RobotStore,
  downsamplePath,
  validateWebhookUrl,
  CONSUMABLE_WARN_PCT,
  LOW_BATTERY_PCT,
  OFFLINE_WARN_MS,
};
