/**
 * Xiaomi Robot Vacuum S10 Local — Native Home Assistant Lovelace Card
 * Works 100% over Home Assistant's native WebSocket / MQTT entities
 * (compatible with HTTPS, Nabu Casa, and iOS/Android Companion Apps).
 *
 * Minimal dashboard YAML:
 *   type: custom:xiaomi-s10-card
 *
 * Optional overrides:
 *   type: custom:xiaomi-s10-card
 *   title: Xiaomi S10
 *   entity: vacuum.xiaomi_robot_vacuum_s10
 *   camera_entity: camera.xiaomi_robot_vacuum_s10_floorplan_map
 *   meta_entity: sensor.xiaomi_robot_vacuum_s10_map_meta
 *   overlay_entity: sensor.xiaomi_robot_vacuum_s10_map_overlay
 *   alert_entity: binary_sensor.xiaomi_robot_vacuum_s10_needs_attention
 *   show_controls: true
 *   show_rooms: true
 *   show_legend: true
 */

class XiaomiS10Card extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
    this._config = {};
    this._hass = null;
    this._tool = 'rooms'; // 'rooms' | 'zone' | 'goto'
    this._selectedRooms = new Set();
    this._zones = []; // [{ x1, y1, x2, y2, px1, py1, px2, py2 }]
    this._draftZone = null;
    this._gotoPin = null; // { x, y, px, py }

    // Pan & Zoom state
    this._zoom = 1;
    this._panX = 0;
    this._panY = 0;
    this._lastSvgZoom = null;
    this._pointers = new Map();
    this._isPanning = false;
    this._isDraggingZone = false;
    this._dragStart = null;
    this._didMove = false;
    this._lastPinchDist = null;
    this._lastPinchMid = null;

    this._lastImgRefresh = 0;
    this._imgBust = Date.now();
    this._lastImgUrl = '';
    this._lastRoomsOverlayKey = '';
    this._built = false;
  }

  static getStubConfig() {
    return {
      title: 'Xiaomi S10',
      show_controls: true,
      show_rooms: true,
      show_legend: true,
    };
  }

  setConfig(config) {
    this._config = {
      title: 'Xiaomi S10',
      show_controls: true,
      show_rooms: true,
      show_legend: true,
      ...config,
    };
    if (!this._built) this._buildDom();
    this._updateView();
  }

  set hass(hass) {
    this._hass = hass;
    if (!this._built) this._buildDom();
    this._updateView();
  }

  getCardSize() {
    return 7;
  }

  _resolveEntities() {
    const states = this._hass?.states || {};
    const reg = this._hass?.entities || {};
    const keys = Object.keys(states);

    const isLive = (entityId) => {
      const s = states[entityId]?.state;
      return s !== undefined && s !== null && s !== 'unavailable' && s !== 'unknown';
    };

    const findEntity = (explicit, domain, matchers) => {
      if (explicit && states[explicit]) return explicit;
      if (explicit) return explicit;
      // Prefer live entities over stale/unavailable duplicates (e.g. old Xiaomi Cloud entities)
      for (const m of matchers) {
        const liveHit = keys.find((k) => k.startsWith(`${domain}.`) && k.includes(m) && isLive(k));
        if (liveHit) return liveHit;
      }
      for (const m of matchers) {
        const hit = keys.find((k) => k.startsWith(`${domain}.`) && k.includes(m));
        if (hit) return hit;
      }
      return null;
    };

    const vacuum = findEntity(this._config.entity, 'vacuum', ['xiaomi_robot_vacuum_s10', 'xiaomi_s10', 's10']);
    const camera = findEntity(this._config.camera_entity, 'camera', ['xiaomi_robot_vacuum_s10_floorplan_map', 'floorplan_map', 's10_map']);
    const meta = findEntity(this._config.meta_entity, 'sensor', ['xiaomi_robot_vacuum_s10_map_meta', 'map_metadata', 's10_map_meta']);
    const overlay = findEntity(this._config.overlay_entity, 'sensor', ['xiaomi_robot_vacuum_s10_map_overlay', 'map_live_overlay', 's10_map_overlay']);
    const alert = findEntity(this._config.alert_entity, 'binary_sensor', ['xiaomi_robot_vacuum_s10_needs_attention', 'needs_attention']);

    // Resolve siblings on the exact same HA device (works regardless of custom device names or HA UI language)
    const deviceId =
      reg[vacuum]?.device_id ||
      reg[overlay]?.device_id ||
      reg[meta]?.device_id ||
      reg[camera]?.device_id ||
      null;
    const deviceSensors = deviceId
      ? keys.filter((k) => k.startsWith('sensor.') && reg[k]?.device_id === deviceId)
      : [];

    const vacSlug = vacuum ? vacuum.replace(/^vacuum\./, '') : '';

    const resolveBatterySensor = () => {
      if (this._config.battery_entity) return this._config.battery_entity;
      // 1. Exact battery sensor belonging to the same HA device (language-agnostic via device_class)
      const byDeviceLive = deviceSensors.find(
        (k) => states[k]?.attributes?.device_class === 'battery' && isLive(k)
      );
      if (byDeviceLive) return byDeviceLive;
      const byDeviceAny = deviceSensors.find(
        (k) => states[k]?.attributes?.device_class === 'battery'
      );
      if (byDeviceAny) return byDeviceAny;
      // 2. Prefix derived from vacuum entity ID + common English/Italian names
      const matchers = [];
      if (vacSlug) {
        matchers.push(`${vacSlug}_battery`, `${vacSlug}_batteria`, `${vacSlug}_battery_level`);
      }
      matchers.push('xiaomi_robot_vacuum_s10_battery', 'xiaomi_robot_vacuum_s10_batteria', 's10_battery', 's10_batteria');
      return findEntity(null, 'sensor', matchers);
    };

    const resolveDeviceSensor = (explicit, deviceMatchers, fallbackMatchers) => {
      if (explicit) return explicit;
      if (deviceSensors.length) {
        for (const m of deviceMatchers) {
          const hit = deviceSensors.find((k) => k.includes(m) && isLive(k));
          if (hit) return hit;
        }
      }
      return findEntity(null, 'sensor', fallbackMatchers);
    };

    return {
      vacuum,
      camera,
      meta,
      overlay,
      alert,
      batterySensor: resolveBatterySensor(),
      statusSensor: resolveDeviceSensor(
        this._config.status_entity,
        ['status', 'stato'],
        [...(vacSlug ? [`${vacSlug}_status`] : []), 'xiaomi_robot_vacuum_s10_status']
      ),
      taskSensor: resolveDeviceSensor(
        this._config.task_entity,
        ['active_task', 'task'],
        [...(vacSlug ? [`${vacSlug}_active_task`] : []), 'xiaomi_robot_vacuum_s10_active_task']
      ),
    };
  }

  _getMeta(entities) {
    if (!entities.meta || !this._hass?.states?.[entities.meta]) return null;
    const attrs = this._hass.states[entities.meta].attributes || {};
    if (!attrs.imgW || !attrs.imgH) return null;
    return attrs;
  }

  _getOverlay(entities) {
    if (!entities.overlay || !this._hass?.states?.[entities.overlay]) return null;
    return this._hass.states[entities.overlay].attributes || null;
  }

  _pixelToWorld(px, py, meta) {
    const spanX = meta.maxX - meta.minX || 1;
    const spanY = meta.maxY - meta.minY || 1;
    const ix = px / meta.scale + meta.cropMinX;
    const cy = py / meta.scale + meta.cropMinY;
    const iy = meta.srcH - 1 - cy;
    return {
      x: (ix * spanX) / meta.srcW + meta.minX,
      y: (iy * spanY) / meta.srcH + meta.minY,
    };
  }

  _callVacuum(service, data = {}) {
    const ent = this._resolveEntities().vacuum;
    if (!ent || !this._hass) return;
    this._hass.callService('vacuum', service, { entity_id: ent, ...data });
  }

  _sendCommand(payloadObj) {
    this._callVacuum('send_command', { command: JSON.stringify(payloadObj) });
  }

  _getViewportSize() {
    const vp = this.shadowRoot.getElementById('mapViewport');
    const wrap = this.shadowRoot.getElementById('mapWrap');
    const w = (vp && vp.clientWidth) || (wrap && wrap.clientWidth) || 0;
    const h = (vp && vp.clientHeight) || (wrap && wrap.clientHeight) || 0;
    return { w, h };
  }

  _clampPan() {
    const { w: ww, h: wh } = this._getViewportSize();
    if (!ww || !wh) return;
    const vw = ww * this._zoom;
    const vh = wh * this._zoom;

    if (vw <= ww) {
      this._panX = (ww - vw) / 2;
    } else {
      const margin = 60;
      this._panX = Math.min(margin, Math.max(ww - vw - margin, this._panX));
    }
    if (vh <= wh) {
      this._panY = (wh - vh) / 2;
    } else {
      const margin = 60;
      this._panY = Math.min(margin, Math.max(wh - vh - margin, this._panY));
    }
  }

  _renderCanvas() {
    const canvas = this.shadowRoot.getElementById('mapCanvas');
    const imgEl = this.shadowRoot.getElementById('mapImg');
    if (!canvas || !imgEl) return;
    if (!imgEl.complete || !imgEl.naturalWidth || !imgEl.naturalHeight) return;

    const { w: cw, h: ch } = this._getViewportSize();
    if (!cw || !ch) return;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = window.devicePixelRatio || 1;
    const targetW = Math.max(1, Math.round(cw * dpr));
    const targetH = Math.max(1, Math.round(ch * dpr));
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cw, ch);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(imgEl, this._panX, this._panY, cw * this._zoom, ch * this._zoom);

    canvas.classList.remove('hidden');
    imgEl.classList.add('canvas-active');
  }

  _updateSvgViewBox(meta) {
    const svg = this.shadowRoot.getElementById('mapSvg');
    if (!svg || !meta) return;
    const { w: cw, h: ch } = this._getViewportSize();
    if (!cw || !ch) {
      svg.setAttribute('viewBox', `0 0 ${meta.imgW} ${meta.imgH}`);
      return;
    }
    const vbW = meta.imgW / this._zoom;
    const vbH = meta.imgH / this._zoom;
    const vbX = (-this._panX / (cw * this._zoom)) * meta.imgW;
    const vbY = (-this._panY / (ch * this._zoom)) * meta.imgH;
    svg.setAttribute('viewBox', `${vbX.toFixed(3)} ${vbY.toFixed(3)} ${vbW.toFixed(3)} ${vbH.toFixed(3)}`);
  }

  _positionRoomLabels() {
    const layer = this.shadowRoot.getElementById('labelsLayer');
    if (!layer) return;
    const { w: cw, h: ch } = this._getViewportSize();
    if (!cw || !ch) return;
    const scaledW = cw * this._zoom;
    const scaledH = ch * this._zoom;
    layer.querySelectorAll('.room-pill-overlay').forEach((btn) => {
      const nx = Number(btn.dataset.nx);
      const ny = Number(btn.dataset.ny);
      if (!Number.isFinite(nx) || !Number.isFinite(ny)) return;
      const sx = nx * scaledW + this._panX;
      const sy = ny * scaledH + this._panY;
      btn.style.transform = `translate(${sx.toFixed(1)}px, ${sy.toFixed(1)}px) translate(-50%, -50%)`;
    });
  }

  _applyTransform(forceSvgRebuild = false) {
    this._clampPan();
    this._renderCanvas();
    this._positionRoomLabels();
    const meta = this._getMeta(this._resolveEntities());
    if (meta) {
      this._updateSvgViewBox(meta);
    }
    if (forceSvgRebuild || this._lastSvgZoom !== this._zoom) {
      this._renderSvgOverlay();
    }
  }

  _resetView() {
    this._zoom = 1;
    this._panX = 0;
    this._panY = 0;
    this._applyTransform(true);
  }

  _zoomAt(factor, clientX, clientY) {
    const vp = this.shadowRoot.getElementById('mapViewport') || this.shadowRoot.getElementById('mapWrap');
    if (!vp) return;
    const rect = vp.getBoundingClientRect();
    const sx = clientX !== undefined ? clientX - rect.left : rect.width / 2;
    const sy = clientY !== undefined ? clientY - rect.top : rect.height / 2;

    const prevZoom = this._zoom;
    const nextZoom = Math.max(1, Math.min(6, prevZoom * factor));
    if (Math.abs(nextZoom - prevZoom) < 0.001) return;

    const mapX = (sx - this._panX) / prevZoom;
    const mapY = (sy - this._panY) / prevZoom;
    this._zoom = nextZoom;
    this._panX = sx - mapX * nextZoom;
    this._panY = sy - mapY * nextZoom;
    this._applyTransform(true);
  }

  _isDarkMode() {
    if (this._hass?.themes && typeof this._hass.themes.darkMode === 'boolean') {
      return this._hass.themes.darkMode;
    }
    return window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)').matches : true;
  }

  _buildDom() {
    this._built = true;
    this.shadowRoot.innerHTML = `
      <style>
        :host {
          display: block;
          --s10-accent: var(--primary-color, #03a9f4);
          --s10-map-bg: var(--secondary-background-color, #141820);
          --s10-overlay-bg: rgba(28, 32, 40, 0.84);
          --s10-overlay-hover: rgba(40, 46, 58, 0.94);
          --s10-overlay-border: rgba(255, 255, 255, 0.14);
          --s10-overlay-text: #f3f4f6;
          --s10-overlay-shadow: 0 2px 8px rgba(0, 0, 0, 0.35);
          --s10-tile-bg: rgba(127, 127, 127, 0.12);
          --s10-tile-hover: rgba(127, 127, 127, 0.2);
          --s10-clean-color: #29b6f6;
          --s10-nav-color: #ffb300;
        }
        ha-card.light-mode {
          --s10-map-bg: var(--secondary-background-color, #f2f4f8);
          --s10-overlay-bg: rgba(255, 255, 255, 0.9);
          --s10-overlay-hover: rgba(255, 255, 255, 0.98);
          --s10-overlay-border: rgba(15, 23, 42, 0.12);
          --s10-overlay-text: #1e293b;
          --s10-overlay-shadow: 0 2px 8px rgba(15, 23, 42, 0.12);
          --s10-tile-bg: rgba(15, 23, 42, 0.05);
          --s10-tile-hover: rgba(15, 23, 42, 0.1);
          --s10-clean-color: #0288d1;
          --s10-nav-color: #f57c00;
        }
        ha-card {
          position: relative;
          isolation: isolate;
          z-index: 0;
          overflow: hidden;
          padding: 14px;
          color: var(--primary-text-color);
        }
        .header {
          display: flex;
          justify-content: space-between;
          align-items: center;
          gap: 10px;
          margin-bottom: 10px;
          flex-wrap: wrap;
        }
        .title-block {
          display: flex;
          flex-direction: column;
          gap: 2px;
        }
        .title {
          font-size: 16px;
          font-weight: 500;
          line-height: 1.25;
        }
        .subtitle {
          font-size: 12px;
          color: var(--secondary-text-color);
        }
        .badges {
          display: flex;
          align-items: center;
          gap: 6px;
        }
        .pill {
          font-size: 11px;
          font-weight: 600;
          padding: 3px 9px;
          border-radius: 999px;
          background: var(--s10-tile-bg);
          color: var(--primary-text-color);
        }
        .pill.ok { background: rgba(76, 175, 80, 0.18); color: #43a047; }
        .pill.warn { background: rgba(244, 67, 54, 0.18); color: #e53935; }
        .pill.active { background: rgba(3, 169, 244, 0.18); color: var(--s10-accent); }

        .toolbar {
          display: flex;
          justify-content: space-between;
          align-items: center;
          gap: 8px;
          margin-bottom: 10px;
          flex-wrap: wrap;
        }
        .segmented {
          display: inline-grid;
          grid-auto-flow: column;
          background: var(--s10-tile-bg);
          border-radius: 10px;
          padding: 3px;
          gap: 3px;
        }
        .segmented button {
          appearance: none;
          border: none;
          background: transparent;
          color: var(--secondary-text-color);
          font-size: 12px;
          font-weight: 600;
          padding: 6px 11px;
          border-radius: 8px;
          cursor: pointer;
          transition: background 0.15s, color 0.15s;
        }
        .segmented button.active {
          background: var(--s10-accent);
          color: #fff;
        }

        .map-wrap {
          position: relative;
          isolation: isolate;
          z-index: 0;
          width: 100%;
          border-radius: 12px;
          overflow: hidden;
          background: var(--s10-map-bg);
          border: 1px solid var(--divider-color, rgba(127, 127, 127, 0.2));
          touch-action: none;
          user-select: none;
          cursor: grab;
        }
        .map-wrap.panning {
          cursor: grabbing;
        }
        .map-wrap.crosshair {
          cursor: crosshair;
        }
        .map-viewport {
          position: relative;
          width: 100%;
          overflow: hidden;
        }
        .map-img {
          display: block;
          width: 100%;
          height: auto;
          pointer-events: none;
          image-rendering: pixelated;
        }
        .map-img.canvas-active {
          opacity: 0;
        }
        .map-canvas {
          position: absolute;
          inset: 0;
          width: 100%;
          height: 100%;
          display: block;
          pointer-events: none;
        }
        .map-svg {
          position: absolute;
          inset: 0;
          width: 100%;
          height: 100%;
          pointer-events: none;
        }
        .labels-layer {
          position: absolute;
          inset: 0;
          pointer-events: none;
          overflow: hidden;
        }
        .room-pill-overlay {
          position: absolute;
          left: 0;
          top: 0;
          transform: translate(-50%, -50%);
          transform-origin: center center;
          pointer-events: auto;
          appearance: none;
          padding: 3px 9px;
          border-radius: 999px;
          font-family: var(--paper-font-body1_-_font-family, Roboto, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
          font-size: 11.5px;
          font-weight: 600;
          line-height: 1.25;
          white-space: nowrap;
          color: var(--s10-overlay-text);
          background: var(--s10-overlay-bg);
          border: 1px solid var(--s10-overlay-border);
          box-shadow: var(--s10-overlay-shadow);
          backdrop-filter: blur(6px);
          -webkit-backdrop-filter: blur(6px);
          cursor: pointer;
          transition: background 0.12s, border-color 0.12s, box-shadow 0.12s;
        }
        .room-pill-overlay:hover {
          background: var(--s10-overlay-hover);
          border-color: var(--s10-accent);
        }
        .room-pill-overlay.selected {
          background: var(--s10-accent);
          border-color: var(--s10-accent);
          color: #ffffff;
          box-shadow: 0 0 0 2px rgba(3, 169, 244, 0.3), var(--s10-overlay-shadow);
          display: inline-flex;
          align-items: center;
          gap: 5px;
        }
        .order-badge {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          min-width: 16px;
          height: 16px;
          padding: 0 4px;
          border-radius: 999px;
          font-size: 10px;
          font-weight: 700;
          line-height: 1;
        }
        .room-pill-overlay.selected .order-badge {
          background: #ffffff;
          color: #0277bd;
        }
        .room-chip.selected .order-badge {
          background: var(--s10-accent);
          color: #ffffff;
          margin-right: 4px;
        }
        .labels-layer.pass-through .room-pill-overlay {
          pointer-events: none;
          opacity: 0.75;
        }

        .zoom-controls {
          position: absolute;
          top: 8px;
          right: 8px;
          display: flex;
          flex-direction: column;
          gap: 4px;
          z-index: 1;
        }
        .zoom-btn {
          appearance: none;
          width: 30px;
          height: 30px;
          border-radius: 9px;
          border: 1px solid var(--s10-overlay-border);
          background: var(--s10-overlay-bg);
          color: var(--s10-overlay-text);
          font-size: 15px;
          font-weight: 600;
          line-height: 1;
          display: grid;
          place-items: center;
          cursor: pointer;
          box-shadow: var(--s10-overlay-shadow);
          backdrop-filter: blur(6px);
          -webkit-backdrop-filter: blur(6px);
        }
        .zoom-btn:hover {
          background: var(--s10-overlay-hover);
          border-color: var(--s10-accent);
        }
        .zoom-btn.fit-btn {
          font-size: 10px;
          font-weight: 600;
        }
        .path-legend {
          position: absolute;
          left: 10px;
          bottom: 10px;
          z-index: 1;
          display: inline-flex;
          align-items: center;
          gap: 10px;
          padding: 4px 10px;
          border-radius: 9px;
          background: var(--s10-overlay-bg);
          border: 1px solid var(--s10-overlay-border);
          box-shadow: var(--s10-overlay-shadow);
          backdrop-filter: blur(6px);
          -webkit-backdrop-filter: blur(6px);
          font-size: 11px;
          font-weight: 600;
          color: var(--s10-overlay-text);
          pointer-events: none;
        }
        .legend-item {
          display: inline-flex;
          align-items: center;
          gap: 5px;
        }
        .legend-line-clean {
          width: 14px;
          height: 2.5px;
          border-radius: 2px;
          background: var(--s10-clean-color);
        }
        .legend-line-nav {
          width: 14px;
          height: 0;
          border-top: 2px dashed var(--s10-nav-color);
        }

        .action-bar {
          display: flex;
          justify-content: space-between;
          align-items: center;
          gap: 8px;
          margin-top: 10px;
          flex-wrap: wrap;
        }
        .hint {
          font-size: 12px;
          color: var(--secondary-text-color);
        }
        .btn-row {
          display: flex;
          flex-wrap: wrap;
          gap: 6px;
        }
        .btn {
          appearance: none;
          border: none;
          background: var(--s10-tile-bg);
          color: var(--primary-text-color);
          border-radius: 10px;
          padding: 7px 12px;
          font-size: 12px;
          font-weight: 600;
          cursor: pointer;
          transition: background 0.15s, filter 0.15s;
        }
        .btn:hover { background: var(--s10-tile-hover); }
        .btn.primary {
          background: var(--s10-accent);
          color: #fff;
        }
        .btn.primary:hover { filter: brightness(1.06); }

        .rooms-row {
          display: flex;
          flex-wrap: wrap;
          gap: 6px;
          margin-top: 10px;
          padding-top: 10px;
          border-top: 1px solid var(--divider-color, rgba(127, 127, 127, 0.18));
        }
        .room-chip {
          appearance: none;
          border: 1px solid transparent;
          background: var(--s10-tile-bg);
          color: var(--primary-text-color);
          border-radius: 999px;
          padding: 5px 11px;
          font-size: 12px;
          font-weight: 500;
          cursor: pointer;
          transition: background 0.12s, border-color 0.12s, color 0.12s;
        }
        .room-chip:hover {
          background: var(--s10-tile-hover);
        }
        .room-chip.selected {
          background: rgba(3, 169, 244, 0.18);
          border-color: var(--s10-accent);
          color: var(--s10-accent);
          font-weight: 600;
        }
        .controls-row {
          display: grid;
          grid-template-columns: repeat(4, minmax(0, 1fr));
          gap: 6px;
          margin-top: 10px;
          padding-top: 10px;
          border-top: 1px solid var(--divider-color, rgba(127, 127, 127, 0.18));
        }
        .empty {
          padding: 28px 16px;
          text-align: center;
          font-size: 13px;
          color: var(--secondary-text-color);
        }
        .hidden { display: none !important; }
      </style>

      <ha-card id="cardRoot">
        <div class="header">
          <div class="title-block">
            <div class="title" id="title">Xiaomi S10</div>
            <div class="subtitle" id="subtitle">--</div>
          </div>
          <div class="badges">
            <span class="pill warn hidden" id="alertPill">Attention</span>
            <span class="pill" id="batPill">--%</span>
          </div>
        </div>

        <div class="toolbar">
          <div class="segmented" id="toolPicker">
            <button class="active" data-tool="rooms">Rooms</button>
            <button data-tool="zone">Zone</button>
            <button data-tool="goto">Go-To</button>
          </div>
          <div class="btn-row">
            <button class="btn primary hidden" id="runRoomsBtn">Clean Rooms</button>
            <button class="btn hidden" id="clearRoomsBtn">Clear</button>
            <button class="btn primary hidden" id="runZoneBtn">Clean Zone</button>
            <button class="btn hidden" id="clearZoneBtn">Clear</button>
            <button class="btn primary hidden" id="runGotoBtn">Send Here</button>
            <button class="btn hidden" id="clearGotoBtn">Clear</button>
          </div>
        </div>

        <div class="map-wrap" id="mapWrap">
          <div class="zoom-controls" id="zoomControls">
            <button class="zoom-btn" id="zoomInBtn" title="Zoom in">+</button>
            <button class="zoom-btn" id="zoomOutBtn" title="Zoom out">&minus;</button>
            <button class="zoom-btn fit-btn" id="zoomFitBtn" title="Fit to view" aria-label="Fit to view">
              <svg width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M3 7V4a1 1 0 0 1 1-1h3" />
                <path d="M13 3h3a1 1 0 0 1 1 1v3" />
                <path d="M17 13v3a1 1 0 0 1-1 1h-3" />
                <path d="M7 17H4a1 1 0 0 1-1-1v-3" />
              </svg>
            </button>
          </div>
          <div class="map-viewport" id="mapViewport">
            <img class="map-img hidden" id="mapImg" alt="Floorplan" />
            <canvas class="map-canvas hidden" id="mapCanvas"></canvas>
            <svg class="map-svg hidden" id="mapSvg" preserveAspectRatio="none"></svg>
            <div class="labels-layer hidden" id="labelsLayer"></div>
          </div>
          <div class="path-legend hidden" id="pathLegend">
            <span class="legend-item"><span class="legend-line-clean"></span>Cleaning</span>
            <span class="legend-item"><span class="legend-line-nav"></span>Navigating</span>
          </div>
          <div class="empty" id="mapEmpty">Waiting for camera &amp; map metadata from Xiaomi S10 add-on...</div>
        </div>

        <div class="action-bar">
          <span class="hint" id="hint">Tap room labels to select. Drag to pan, scroll or pinch to zoom.</span>
        </div>

        <div class="rooms-row hidden" id="roomsRow"></div>

        <div class="controls-row" id="controlsRow">
          <button class="btn primary" data-vac="start">Start</button>
          <button class="btn" data-vac="pause">Pause</button>
          <button class="btn" data-vac="return_to_base">Dock</button>
          <button class="btn" data-vac="locate">Locate</button>
        </div>
      </ha-card>
    `;

    const $ = (id) => this.shadowRoot.getElementById(id);

    // Redraw crisp canvas + SVG viewBox & constant-size vector icons once image paints or card resizes
    $('mapImg').addEventListener('load', () => this._applyTransform(true));
    if (typeof ResizeObserver !== 'undefined') {
      new ResizeObserver(() => this._applyTransform(true)).observe($('mapWrap'));
    }

    // Zoom buttons
    $('zoomInBtn').addEventListener('click', (e) => {
      e.stopPropagation();
      this._zoomAt(1.35);
    });
    $('zoomOutBtn').addEventListener('click', (e) => {
      e.stopPropagation();
      this._zoomAt(1 / 1.35);
    });
    $('zoomFitBtn').addEventListener('click', (e) => {
      e.stopPropagation();
      this._resetView();
    });

    // Tool switcher
    $('toolPicker').addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-tool]');
      if (!btn) return;
      this._tool = btn.dataset.tool;
      this._draftZone = null;
      $('toolPicker').querySelectorAll('button').forEach((b) => b.classList.toggle('active', b === btn));
      $('mapWrap').classList.toggle('crosshair', this._tool !== 'rooms');
      $('labelsLayer').classList.toggle('pass-through', this._tool !== 'rooms');
      const hints = {
        rooms: 'Tap room labels to select. Drag to pan, scroll or pinch to zoom.',
        zone: 'Drag across the floorplan to draw a cleaning zone. Hold Shift or use 2 fingers to pan.',
        goto: 'Tap any spot on the floorplan to drop a Go-To pin. Drag to pan, scroll/pinch to zoom.',
      };
      $('hint').textContent = hints[this._tool];
      this._renderSvgOverlay();
      this._syncActionButtons();
    });

    // Vacuum buttons
    $('controlsRow').addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-vac]');
      if (!btn) return;
      this._callVacuum(btn.dataset.vac);
    });

    // Contextual map action buttons
    $('runRoomsBtn').addEventListener('click', () => {
      if (!this._selectedRooms.size) return;
      this._sendCommand({ action: 'clean_rooms', rooms: Array.from(this._selectedRooms) });
      this._selectedRooms.clear();
      this._syncRoomPills();
      this._syncActionButtons();
    });
    $('clearRoomsBtn').addEventListener('click', () => {
      this._selectedRooms.clear();
      this._syncRoomPills();
      this._syncActionButtons();
    });

    $('runZoneBtn').addEventListener('click', () => {
      if (!this._zones.length) return;
      const zones = this._zones.map(({ x1, y1, x2, y2 }) => ({ x1, y1, x2, y2 }));
      this._sendCommand({ action: 'clean_zone', zones });
      this._zones = [];
      this._renderSvgOverlay();
      this._syncActionButtons();
    });
    $('clearZoneBtn').addEventListener('click', () => {
      this._zones = [];
      this._draftZone = null;
      this._renderSvgOverlay();
      this._syncActionButtons();
    });

    $('runGotoBtn').addEventListener('click', () => {
      if (!this._gotoPin) return;
      this._sendCommand({ action: 'goto', x: this._gotoPin.x, y: this._gotoPin.y });
      this._gotoPin = null;
      this._renderSvgOverlay();
      this._syncActionButtons();
    });
    $('clearGotoBtn').addEventListener('click', () => {
      this._gotoPin = null;
      this._renderSvgOverlay();
      this._syncActionButtons();
    });

    // Room chip strip below map
    $('roomsRow').addEventListener('click', (e) => {
      const chip = e.target.closest('[data-room-id]');
      if (!chip) return;
      this._toggleRoom(Number(chip.dataset.roomId));
    });

    // Pan, Zoom (wheel + pinch), Room pill tap, Zone drag, and Go-To click on mapWrap
    const wrap = $('mapWrap');
    const vp = $('mapViewport');

    const getMapPixelPoint = (clientX, clientY, meta) => {
      const rect = vp.getBoundingClientRect();
      if (!rect.width || !rect.height) return { px: 0, py: 0 };
      const sx = clientX - rect.left;
      const sy = clientY - rect.top;
      const px = ((sx - this._panX) / (rect.width * this._zoom)) * meta.imgW;
      const py = ((sy - this._panY) / (rect.height * this._zoom)) * meta.imgH;
      return { px: Math.max(0, Math.min(meta.imgW, px)), py: Math.max(0, Math.min(meta.imgH, py)) };
    };

    wrap.addEventListener(
      'wheel',
      (ev) => {
        const meta = this._getMeta(this._resolveEntities());
        if (!meta) return;
        ev.preventDefault();
        const factor = ev.deltaY < 0 ? 1.18 : 1 / 1.18;
        this._zoomAt(factor, ev.clientX, ev.clientY);
      },
      { passive: false }
    );

    wrap.addEventListener('pointerdown', (ev) => {
      if (ev.target.closest('.zoom-controls')) return;
      const meta = this._getMeta(this._resolveEntities());
      if (!meta) return;

      // Allow clean click on room pills without starting pan capture unless dragged
      const clickedRoomPill = ev.target.closest('.room-pill-overlay');

      this._pointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });

      if (this._pointers.size === 2) {
        // Pinch zoom + 2-finger pan
        this._isPanning = false;
        this._isDraggingZone = false;
        this._draftZone = null;
        this._renderSvgOverlay();
        const [a, b] = Array.from(this._pointers.values());
        this._lastPinchDist = Math.hypot(a.x - b.x, a.y - b.y);
        this._lastPinchMid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
        wrap.setPointerCapture(ev.pointerId);
        return;
      }

      this._dragStart = {
        x: ev.clientX,
        y: ev.clientY,
        panX: this._panX,
        panY: this._panY,
        clickedRoomId: clickedRoomPill ? Number(clickedRoomPill.dataset.roomId) : null,
      };
      this._didMove = false;

      if (this._tool === 'zone' && ev.button === 0 && !ev.shiftKey) {
        wrap.setPointerCapture(ev.pointerId);
        this._isDraggingZone = true;
        const pt = getMapPixelPoint(ev.clientX, ev.clientY, meta);
        const w = this._pixelToWorld(pt.px, pt.py, meta);
        this._draftZone = { px1: pt.px, py1: pt.py, px2: pt.px, py2: pt.py, x1: w.x, y1: w.y, x2: w.x, y2: w.y };
        this._renderSvgOverlay();
      } else {
        wrap.setPointerCapture(ev.pointerId);
        this._isPanning = true;
      }
    });

    wrap.addEventListener('pointermove', (ev) => {
      if (!this._pointers.has(ev.pointerId)) return;
      this._pointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
      const meta = this._getMeta(this._resolveEntities());
      if (!meta) return;

      if (this._pointers.size === 2) {
        const [a, b] = Array.from(this._pointers.values());
        const dist = Math.hypot(a.x - b.x, a.y - b.y);
        const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
        if (this._lastPinchMid) {
          this._panX += mid.x - this._lastPinchMid.x;
          this._panY += mid.y - this._lastPinchMid.y;
        }
        if (this._lastPinchDist && dist > 10) {
          this._zoomAt(dist / this._lastPinchDist, mid.x, mid.y);
        } else {
          this._applyTransform(false);
        }
        this._lastPinchDist = dist;
        this._lastPinchMid = mid;
        this._didMove = true;
        return;
      }

      if (this._dragStart && Math.hypot(ev.clientX - this._dragStart.x, ev.clientY - this._dragStart.y) > 7) {
        this._didMove = true;
      }

      if (this._isDraggingZone && this._draftZone) {
        const pt = getMapPixelPoint(ev.clientX, ev.clientY, meta);
        const w = this._pixelToWorld(pt.px, pt.py, meta);
        this._draftZone.px2 = pt.px;
        this._draftZone.py2 = pt.py;
        this._draftZone.x2 = w.x;
        this._draftZone.y2 = w.y;
        this._renderSvgOverlay();
      } else if (this._isPanning && this._dragStart && this._didMove) {
        wrap.classList.add('panning');
        this._panX = this._dragStart.panX + (ev.clientX - this._dragStart.x);
        this._panY = this._dragStart.panY + (ev.clientY - this._dragStart.y);
        this._applyTransform(false);
      }
    });

    const endPointer = (ev) => {
      if (!this._pointers.has(ev.pointerId)) return;
      this._pointers.delete(ev.pointerId);
      wrap.classList.remove('panning');
      if (this._pointers.size < 2) {
        this._lastPinchDist = null;
        this._lastPinchMid = null;
      }

      if (this._isDraggingZone && this._draftZone) {
        const z = this._draftZone;
        this._draftZone = null;
        this._isDraggingZone = false;
        if (Math.abs(z.x2 - z.x1) > 0.15 && Math.abs(z.y2 - z.y1) > 0.15) {
          this._zones.push(z);
        }
        this._renderSvgOverlay();
        this._syncActionButtons();
        return;
      }

      const startInfo = this._dragStart;
      this._isPanning = false;
      this._dragStart = null;

      if (!this._didMove && startInfo) {
        const meta = this._getMeta(this._resolveEntities());
        if (!meta) return;
        if (this._tool === 'rooms' && startInfo.clickedRoomId !== null) {
          this._toggleRoom(startInfo.clickedRoomId);
        } else if (this._tool === 'goto') {
          const pt = getMapPixelPoint(ev.clientX, ev.clientY, meta);
          const w = this._pixelToWorld(pt.px, pt.py, meta);
          this._gotoPin = { px: pt.px, py: pt.py, x: w.x, y: w.y };
          this._renderSvgOverlay();
          this._syncActionButtons();
        }
      }
    };

    wrap.addEventListener('pointerup', endPointer);
    wrap.addEventListener('pointercancel', endPointer);
  }

  _toggleRoom(roomId) {
    if (this._selectedRooms.has(roomId)) this._selectedRooms.delete(roomId);
    else this._selectedRooms.add(roomId);
    this._syncRoomPills();
    this._syncActionButtons();
  }

  _syncRoomPills() {
    const orderList = Array.from(this._selectedRooms);
    const labelsLayer = this.shadowRoot.getElementById('labelsLayer');
    if (labelsLayer) {
      labelsLayer.querySelectorAll('.room-pill-overlay').forEach((btn) => {
        const id = Number(btn.dataset.roomId);
        const order = orderList.indexOf(id) + 1;
        const sel = order > 0;
        btn.classList.toggle('selected', sel);
        const nameEsc = this._esc(btn.dataset.roomName || '');
        btn.innerHTML = sel ? `<span class="order-badge">${order}</span>${nameEsc}` : nameEsc;
      });
    }
    const row = this.shadowRoot.getElementById('roomsRow');
    if (row) {
      row.querySelectorAll('.room-chip').forEach((chip) => {
        const id = Number(chip.dataset.roomId);
        const order = orderList.indexOf(id) + 1;
        const sel = order > 0;
        chip.classList.toggle('selected', sel);
        const nameEsc = this._esc(chip.dataset.roomName || chip.textContent);
        chip.innerHTML = sel ? `<span class="order-badge">${order}</span>${nameEsc}` : nameEsc;
      });
    }
  }

  _syncActionButtons() {
    const $ = (id) => this.shadowRoot.getElementById(id);
    const hasRooms = this._selectedRooms.size > 0;
    const hasZones = this._zones.length > 0;
    const hasGoto = !!this._gotoPin;

    $('runRoomsBtn').classList.toggle('hidden', !hasRooms);
    $('clearRoomsBtn').classList.toggle('hidden', !hasRooms);
    if (hasRooms) {
      $('runRoomsBtn').textContent = `Clean ${this._selectedRooms.size} Room${this._selectedRooms.size > 1 ? 's' : ''}`;
    }

    $('runZoneBtn').classList.toggle('hidden', !hasZones);
    $('clearZoneBtn').classList.toggle('hidden', !hasZones);
    if (hasZones) {
      $('runZoneBtn').textContent = `Clean ${this._zones.length} Zone${this._zones.length > 1 ? 's' : ''}`;
    }

    $('runGotoBtn').classList.toggle('hidden', !hasGoto);
    $('clearGotoBtn').classList.toggle('hidden', !hasGoto);
    if (hasGoto) {
      $('runGotoBtn').textContent = `Go To (${this._gotoPin.x.toFixed(1)}, ${this._gotoPin.y.toFixed(1)})`;
    }
  }

  _updateView() {
    if (!this._hass || !this._built) return;
    const $ = (id) => this.shadowRoot.getElementById(id);
    const entities = this._resolveEntities();

    const isLight = !this._isDarkMode();
    $('cardRoot')?.classList.toggle('light-mode', isLight);

    $('title').textContent = this._config.title || 'Xiaomi S10';
    $('controlsRow').classList.toggle('hidden', this._config.show_controls === false);

    const vacState = entities.vacuum ? this._hass.states[entities.vacuum] : null;
    const statusText = (entities.statusSensor && this._hass.states[entities.statusSensor]?.state) || vacState?.state || 'Unavailable';
    const taskText = entities.taskSensor ? this._hass.states[entities.taskSensor]?.state : null;
    const subParts = [statusText];
    if (taskText && taskText !== 'Idle' && taskText !== 'unknown') subParts.push(taskText);
    if (vacState?.attributes?.fan_speed) subParts.push(vacState.attributes.fan_speed);
    $('subtitle').textContent = subParts.join(' • ');

    const overlay = this._getOverlay(entities);
    const batSensorState = entities.batterySensor ? this._hass.states[entities.batterySensor]?.state : null;
    const batCandidates = [
      batSensorState !== null && batSensorState !== undefined && batSensorState !== 'unknown' && batSensorState !== 'unavailable'
        ? batSensorState
        : null,
      overlay?.battery,
      vacState?.attributes?.battery_level,
    ];
    let batNum = NaN;
    for (const c of batCandidates) {
      if (c !== null && c !== undefined && c !== '') {
        const n = Number(c);
        if (Number.isFinite(n)) {
          batNum = n;
          break;
        }
      }
    }
    const batPill = $('batPill');
    batPill.textContent = Number.isFinite(batNum) ? `${Math.round(batNum)}%` : '--%';
    const batClass = Number.isFinite(batNum) && batNum <= 15
      ? 'warn'
      : vacState?.state === 'cleaning'
      ? 'active'
      : vacState?.state === 'docked'
      ? 'ok'
      : '';
    batPill.className = `pill ${batClass}`;

    const alertState = entities.alert ? this._hass.states[entities.alert] : null;
    $('alertPill').classList.toggle('hidden', alertState?.state !== 'on');

    const camState = entities.camera ? this._hass.states[entities.camera] : null;
    const meta = this._getMeta(entities);
    const imgEl = $('mapImg');
    const canvasEl = $('mapCanvas');
    const svgEl = $('mapSvg');
    const labelsLayer = $('labelsLayer');
    const emptyEl = $('mapEmpty');

    const busy = this._isDraggingZone || this._isPanning || this._pointers.size >= 2;

    // Base floorplan PNG updates whenever a fresh base image is rendered (renderedAt changes on startup/sync)
    if (camState?.attributes?.entity_picture) {
      const sep = camState.attributes.entity_picture.includes('?') ? '&' : '?';
      const cacheKey = meta?.renderedAt || meta?.updatedAt || camState.last_updated || '';
      const nextUrl = `${camState.attributes.entity_picture}${sep}_t=${encodeURIComponent(String(cacheKey))}`;
      if (nextUrl !== this._lastImgUrl && !busy) {
        this._lastImgUrl = nextUrl;
        imgEl.src = nextUrl;
      }
      imgEl.classList.remove('hidden');
      emptyEl.classList.add('hidden');
      if (!busy) this._renderCanvas();
    } else {
      imgEl.classList.add('hidden');
      imgEl.classList.remove('canvas-active');
      canvasEl.classList.add('hidden');
      emptyEl.classList.remove('hidden');
    }

    if (meta) {
      svgEl.classList.remove('hidden');
      labelsLayer.classList.remove('hidden');
      this._updateSvgViewBox(meta);
      this._renderRoomLabels(meta);
      this._renderRoomsStrip(meta.rooms || []);
      if (!busy) this._renderSvgOverlay(meta, overlay, vacState);
      this._syncRoomPills();
    } else {
      svgEl.classList.add('hidden');
      labelsLayer.classList.add('hidden');
      $('pathLegend').classList.add('hidden');
      $('roomsRow').classList.add('hidden');
    }

    this._syncActionButtons();
  }

  _renderRoomLabels(meta) {
    const layer = this.shadowRoot.getElementById('labelsLayer');
    if (!layer || !meta) return;
    const rooms = meta.rooms || [];
    const key = `${meta.imgW}x${meta.imgH}|` + rooms.map((r) => `${r.id}:${r.name}:${r.px}:${r.py}`).join('|');
    if (this._lastRoomsOverlayKey === key) return;
    this._lastRoomsOverlayKey = key;

    const orderList = Array.from(this._selectedRooms);
    layer.innerHTML = rooms
      .map((r) => {
        const nx = (r.px / meta.imgW).toFixed(6);
        const ny = (r.py / meta.imgH).toFixed(6);
        const order = orderList.indexOf(Number(r.id)) + 1;
        const sel = order > 0;
        const nameEsc = this._esc(r.name);
        return `<button class="room-pill-overlay ${sel ? 'selected' : ''}" data-room-id="${r.id}" data-room-name="${nameEsc}" data-nx="${nx}" data-ny="${ny}">${sel ? `<span class="order-badge">${order}</span>` : ''}${nameEsc}</button>`;
      })
      .join('');
    this._applyTransform(true);
  }

  _renderRoomsStrip(rooms) {
    const row = this.shadowRoot.getElementById('roomsRow');
    if (this._config.show_rooms === false || !rooms.length) {
      row.classList.add('hidden');
      return;
    }
    const key = rooms.map((r) => `${r.id}:${r.name}`).join('|');
    if (row.dataset.roomsKey !== key) {
      row.dataset.roomsKey = key;
      row.innerHTML = rooms
        .map((r) => {
          const nameEsc = this._esc(r.name);
          return `<button class="room-chip" data-room-id="${r.id}" data-room-name="${nameEsc}">${nameEsc}</button>`;
        })
        .join('');
    }
    row.classList.remove('hidden');
  }

  _renderSvgOverlay(metaOverride = null, overlayOverride = null, vacStateOverride = null) {
    const entities = this._resolveEntities();
    const meta = metaOverride || this._getMeta(entities);
    const overlay = overlayOverride || this._getOverlay(entities);
    const vacState = vacStateOverride || (entities.vacuum ? this._hass?.states?.[entities.vacuum] : null);
    const svg = this.shadowRoot.getElementById('mapSvg');
    if (!meta || !svg) return;

    // Keep viewBox synced and compute SVG-to-CSS pixel ratio so icons, strokes & dashes stay crisp & constant size
    this._updateSvgViewBox(meta);
    this._lastSvgZoom = this._zoom;
    const { w: cw } = this._getViewportSize();
    const pxPerSvg = cw > 0 ? (cw * this._zoom) / meta.imgW : this._zoom;
    const iconScale = pxPerSvg > 0 ? 1 / pxPerSvg : 1 / this._zoom;
    const sw = (px) => (px * iconScale).toFixed(2);

    const hatchSize = sw(8);
    const parts = [
      `<defs>`,
      `  <pattern id="nogo-hatch" width="${hatchSize}" height="${hatchSize}" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">`,
      `    <rect width="${hatchSize}" height="${hatchSize}" fill="rgba(239,68,68,0.16)" />`,
      `    <line x1="0" y1="0" x2="0" y2="${hatchSize}" stroke="rgba(239,68,68,0.45)" stroke-width="${sw(2)}" />`,
      `  </pattern>`,
      `  <pattern id="nomop-hatch" width="${hatchSize}" height="${hatchSize}" patternUnits="userSpaceOnUse" patternTransform="rotate(-45)">`,
      `    <rect width="${hatchSize}" height="${hatchSize}" fill="rgba(6,182,212,0.14)" />`,
      `    <line x1="0" y1="0" x2="0" y2="${hatchSize}" stroke="rgba(6,182,212,0.42)" stroke-width="${sw(2)}" />`,
      `  </pattern>`,
      `</defs>`,
    ];

    // 1. No-Go Areas (forbidden zones — crisp red hatched vector polygons)
    for (const poly of meta.noGoAreas || []) {
      if (!Array.isArray(poly) || poly.length < 3) continue;
      const pts = poly.map((p) => `${p[0]},${p[1]}`).join(' ');
      parts.push(
        `<polygon points="${pts}" fill="url(#nogo-hatch)" stroke="rgba(239,68,68,0.9)" stroke-width="${sw(1.8)}" stroke-linejoin="round" />`
      );
    }

    // 2. No-Mop Areas (crisp cyan hatched vector polygons)
    for (const poly of meta.noMopAreas || []) {
      if (!Array.isArray(poly) || poly.length < 3) continue;
      const pts = poly.map((p) => `${p[0]},${p[1]}`).join(' ');
      parts.push(
        `<polygon points="${pts}" fill="url(#nomop-hatch)" stroke="rgba(6,182,212,0.88)" stroke-width="${sw(1.8)}" stroke-linejoin="round" />`
      );
    }

    // 3. Virtual Walls (crisp dashed red vector lines)
    for (const w of meta.virtualWalls || []) {
      if (!Array.isArray(w) || w.length < 4) continue;
      parts.push(
        `<line x1="${w[0]}" y1="${w[1]}" x2="${w[2]}" y2="${w[3]}" stroke="#ef4444" stroke-width="${sw(2.4)}" stroke-dasharray="${sw(6)} ${sw(4)}" stroke-linecap="round" />`
      );
    }

    // 4. Live / Historical Cleaning & Navigation Path (pure SVG polylines, theme-adaptive)
    const isLight = !this._isDarkMode();
    const cleanStroke = isLight ? '#0288d1' : '#29b6f6';
    const navStroke = isLight ? 'rgba(245,124,0,0.9)' : 'rgba(255,179,0,0.88)';
    const rawPath = overlay?.path || [];
    const legendEl = this.shadowRoot.getElementById('pathLegend');
    const allowLegend = this._config.show_legend !== false;
    if (rawPath.length > 1) {
      let cleanD = '';
      let navD = '';
      let prev = null;
      let activeMode = null; // 0 = nav, 1 = clean, null = pen lifted
      for (const pt of rawPath) {
        const [x, y, flag] = pt;
        if (!prev || flag === 2) {
          prev = pt;
          activeMode = null;
          continue;
        }
        const mode = flag === 0 ? 0 : 1;
        if (activeMode === mode) {
          if (mode === 0) navD += `L${x} ${y}`;
          else cleanD += `L${x} ${y}`;
        } else {
          const seg = `M${prev[0]} ${prev[1]}L${x} ${y}`;
          if (mode === 0) navD += seg;
          else cleanD += seg;
          activeMode = mode;
        }
        prev = pt;
      }
      if (navD) {
        parts.push(
          `<path d="${navD}" fill="none" stroke="${navStroke}" stroke-width="${sw(1.8)}" stroke-dasharray="${sw(5)} ${sw(4)}" stroke-linecap="round" stroke-linejoin="round" />`
        );
      }
      if (cleanD) {
        parts.push(
          `<path d="${cleanD}" fill="none" stroke="${cleanStroke}" stroke-width="${sw(2.3)}" stroke-linecap="round" stroke-linejoin="round" />`
        );
      }
      if (legendEl) legendEl.classList.toggle('hidden', !allowLegend || (!cleanD && !navD));
    } else if (legendEl) {
      legendEl.classList.add('hidden');
    }

    // 5. Drawn cleaning zones + active draft zone
    const allZones = this._draftZone ? [...this._zones, this._draftZone] : this._zones;
    allZones.forEach((z, idx) => {
      const rx = Math.min(z.px1, z.px2);
      const ry = Math.min(z.py1, z.py2);
      const rw = Math.abs(z.px2 - z.px1);
      const rh = Math.abs(z.py2 - z.py1);
      const wm = Math.abs(z.x2 - z.x1).toFixed(1);
      const hm = Math.abs(z.y2 - z.y1).toFixed(1);
      const dash = z === this._draftZone ? `stroke-dasharray="${sw(5)} ${sw(4)}"` : '';
      const labelFs = 11 * iconScale;
      const zoneFill = isLight ? 'rgba(3,169,244,0.18)' : 'rgba(3,169,244,0.22)';
      const zoneStroke = isLight ? '#0288d1' : '#29b6f6';
      const zoneText = isLight ? '#01579b' : '#b3e5fc';
      parts.push(
        `<rect x="${rx}" y="${ry}" width="${rw}" height="${rh}" fill="${zoneFill}" stroke="${zoneStroke}" stroke-width="${sw(2)}" ${dash} />`,
        `<text x="${rx + 4 * iconScale}" y="${Math.max(14 * iconScale, ry - 5 * iconScale)}" fill="${zoneText}" font-size="${labelFs}" font-weight="600" font-family="system-ui">Zone ${idx + 1} (${wm}m × ${hm}m)</text>`
      );
    });

    // 6. Minimal Vector Charger Dock (theme-adaptive, constant crisp size)
    if (meta.charger && Number.isFinite(meta.charger.px) && Number.isFinite(meta.charger.py)) {
      const { px, py } = meta.charger;
      const dockBg = isLight ? '#ffffff' : '#1c2028';
      const dockAccent = isLight ? '#2e7d32' : '#4caf50';
      parts.push(
        `<g transform="translate(${px},${py}) scale(${iconScale})">`,
        `  <circle cx="0" cy="0" r="9.5" fill="${dockBg}" stroke="${dockAccent}" stroke-width="1.8" />`,
        `  <polygon points="1.2,-5 -3.2,0.5 0.2,0.5 -1.2,5 3.2,-0.5 -0.2,-0.5" fill="${dockAccent}" />`,
        `</g>`
      );
    }

    // 7. Go-To Target Pin (pure vector, constant crisp size)
    if (this._gotoPin) {
      const { px, py } = this._gotoPin;
      parts.push(
        `<g transform="translate(${px},${py}) scale(${iconScale})">`,
        `  <circle cx="0" cy="0" r="10" fill="rgba(255,152,0,0.26)" />`,
        `  <circle cx="0" cy="0" r="5" fill="#fb8c00" stroke="#ffffff" stroke-width="1.6" />`,
        `</g>`
      );
    }

    // 8. Vector Robot Marker with Heading Arrow (snaps to charger when docked/charging)
    const isCharging = overlay?.isCharging ?? vacState?.state === 'docked';
    const robotPose =
      isCharging && meta.charger
        ? { px: meta.charger.px, py: meta.charger.py, phi: meta.charger.phi || 0 }
        : overlay?.pose || null;

    if (robotPose && Number.isFinite(robotPose.px) && Number.isFinite(robotPose.py)) {
      const deg = (-(robotPose.phi || 0) * 180) / Math.PI;
      const haloFill = isCharging ? 'rgba(76,175,80,0.32)' : 'rgba(3,169,244,0.28)';
      const ringStroke = isCharging ? '#4caf50' : '#ffffff';
      parts.push(
        `<g transform="translate(${robotPose.px},${robotPose.py}) scale(${iconScale})">`,
        `  <circle cx="0" cy="0" r="14" fill="${haloFill}" />`,
        `  <circle cx="0" cy="0" r="8.5" fill="#03a9f4" stroke="${ringStroke}" stroke-width="2" />`,
        `  <polygon points="6,0 -2,-3.5 -2,3.5" fill="#ffffff" transform="rotate(${deg.toFixed(1)})" />`,
        `</g>`
      );
    }

    svg.innerHTML = parts.join('');
  }

  _esc(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }
}

if (!customElements.get('xiaomi-s10-card')) {
  customElements.define('xiaomi-s10-card', XiaomiS10Card);
}

window.customCards = window.customCards || [];
if (!window.customCards.some((c) => c.type === 'xiaomi-s10-card')) {
  window.customCards.push({
    type: 'xiaomi-s10-card',
    name: 'Xiaomi S10 Interactive Floorplan',
    description: 'Interactive floorplan map with pan/zoom, room tap, drag zone clean, go-to pin, and vacuum controls via MQTT.',
    preview: false,
  });
}
