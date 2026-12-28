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
 *   alert_entity: binary_sensor.xiaomi_robot_vacuum_s10_needs_attention
 *   show_controls: true
 *   show_rooms: true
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
    this._isDragging = false;
    this._lastImgRefresh = 0;
    this._imgBust = Date.now();
    this._lastImgUrl = '';
    this._built = false;
  }

  static getStubConfig() {
    return {
      title: 'Xiaomi S10',
      show_controls: true,
      show_rooms: true,
    };
  }

  setConfig(config) {
    this._config = {
      title: 'Xiaomi S10',
      show_controls: true,
      show_rooms: true,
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

  // Auto-discover our add-on's MQTT entities if user didn't specify them manually
  _resolveEntities() {
    const states = this._hass?.states || {};
    const keys = Object.keys(states);

    const findEntity = (explicit, domain, matchers) => {
      if (explicit && states[explicit]) return explicit;
      if (explicit) return explicit;
      for (const m of matchers) {
        const hit = keys.find((k) => k.startsWith(`${domain}.`) && k.includes(m));
        if (hit) return hit;
      }
      return null;
    };

    return {
      vacuum: findEntity(this._config.entity, 'vacuum', ['xiaomi_robot_vacuum_s10', 'xiaomi_s10', 's10']),
      camera: findEntity(this._config.camera_entity, 'camera', ['xiaomi_robot_vacuum_s10_floorplan_map', 'floorplan_map', 's10_map']),
      meta: findEntity(this._config.meta_entity, 'sensor', ['xiaomi_robot_vacuum_s10_map_meta', 'map_metadata', 's10_map_meta']),
      alert: findEntity(this._config.alert_entity, 'binary_sensor', ['xiaomi_robot_vacuum_s10_needs_attention', 'needs_attention']),
      statusSensor: findEntity(this._config.status_entity, 'sensor', ['xiaomi_robot_vacuum_s10_status']),
      taskSensor: findEntity(this._config.task_entity, 'sensor', ['xiaomi_robot_vacuum_s10_active_task']),
    };
  }

  _getMeta(entities) {
    if (!entities.meta || !this._hass?.states?.[entities.meta]) return null;
    const attrs = this._hass.states[entities.meta].attributes || {};
    if (!attrs.imgW || !attrs.imgH) return null;
    return attrs;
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

  _buildDom() {
    this._built = true;
    this.shadowRoot.innerHTML = `
      <style>
        :host {
          display: block;
        }
        ha-card {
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
          font-weight: 600;
          line-height: 1.2;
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
          padding: 3px 8px;
          border-radius: 999px;
          background: rgba(127, 127, 127, 0.16);
          color: var(--primary-text-color);
        }
        .pill.ok { background: rgba(34, 197, 94, 0.18); color: #22c55e; }
        .pill.warn { background: rgba(239, 68, 68, 0.2); color: #ef4444; }
        .pill.active { background: rgba(59, 130, 246, 0.22); color: #3b82f6; }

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
          background: rgba(127, 127, 127, 0.14);
          border-radius: 9px;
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
          padding: 5px 10px;
          border-radius: 7px;
          cursor: pointer;
        }
        .segmented button.active {
          background: var(--primary-color, #3b82f6);
          color: #fff;
        }

        .map-wrap {
          position: relative;
          width: 100%;
          border-radius: 10px;
          overflow: hidden;
          background: #0f1218;
          border: 1px solid var(--divider-color, rgba(148, 163, 184, 0.2));
          touch-action: none;
          user-select: none;
        }
        .map-img {
          display: block;
          width: 100%;
          height: auto;
          pointer-events: none;
        }
        .map-svg {
          position: absolute;
          inset: 0;
          width: 100%;
          height: 100%;
          cursor: pointer;
        }
        .map-svg.crosshair {
          cursor: crosshair;
        }
        .room-label {
          cursor: pointer;
        }
        .room-label rect {
          fill: rgba(15, 23, 42, 0.84);
          stroke: rgba(148, 163, 184, 0.45);
          stroke-width: 1.2;
          rx: 9;
          ry: 9;
        }
        .room-label.selected rect {
          fill: rgba(37, 99, 235, 0.94);
          stroke: #93c5fd;
        }
        .room-label text {
          fill: #f8fafc;
          font-family: system-ui, -apple-system, sans-serif;
          font-size: 12px;
          font-weight: 600;
          text-anchor: middle;
          dominant-baseline: central;
          pointer-events: none;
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
          border: 1px solid var(--divider-color, rgba(148, 163, 184, 0.3));
          background: rgba(127, 127, 127, 0.12);
          color: var(--primary-text-color);
          border-radius: 8px;
          padding: 6px 11px;
          font-size: 12px;
          font-weight: 600;
          cursor: pointer;
        }
        .btn:hover { background: rgba(127, 127, 127, 0.22); }
        .btn.primary {
          background: var(--primary-color, #3b82f6);
          border-color: transparent;
          color: #fff;
        }
        .btn.primary:hover { filter: brightness(1.08); }

        .rooms-row {
          display: flex;
          flex-wrap: wrap;
          gap: 6px;
          margin-top: 10px;
          padding-top: 10px;
          border-top: 1px solid var(--divider-color, rgba(148, 163, 184, 0.18));
        }
        .room-chip {
          appearance: none;
          border: 1px solid var(--divider-color, rgba(148, 163, 184, 0.3));
          background: rgba(127, 127, 127, 0.1);
          color: var(--primary-text-color);
          border-radius: 999px;
          padding: 5px 10px;
          font-size: 12px;
          cursor: pointer;
        }
        .room-chip.selected {
          background: rgba(59, 130, 246, 0.22);
          border-color: var(--primary-color, #3b82f6);
          color: var(--primary-color, #60a5fa);
          font-weight: 600;
        }
        .controls-row {
          display: grid;
          grid-template-columns: repeat(4, minmax(0, 1fr));
          gap: 6px;
          margin-top: 10px;
          padding-top: 10px;
          border-top: 1px solid var(--divider-color, rgba(148, 163, 184, 0.18));
        }
        .empty {
          padding: 28px 16px;
          text-align: center;
          font-size: 13px;
          color: var(--secondary-text-color);
        }
        .hidden { display: none !important; }
      </style>

      <ha-card>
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
          <img class="map-img hidden" id="mapImg" alt="Floorplan" />
          <svg class="map-svg hidden" id="mapSvg" preserveAspectRatio="none"></svg>
          <div class="empty" id="mapEmpty">Waiting for camera &amp; map metadata from Xiaomi S10 add-on...</div>
        </div>

        <div class="action-bar">
          <span class="hint" id="hint">Tap room labels on the map to select rooms.</span>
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

    // Tool switcher
    $('toolPicker').addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-tool]');
      if (!btn) return;
      this._tool = btn.dataset.tool;
      this._draftZone = null;
      $('toolPicker').querySelectorAll('button').forEach((b) => b.classList.toggle('active', b === btn));
      $('mapSvg').classList.toggle('crosshair', this._tool !== 'rooms');
      const hints = {
        rooms: 'Tap room labels on the map (or pills below) to select rooms.',
        zone: 'Drag across the floorplan to draw a cleaning zone rectangle.',
        goto: 'Tap any spot on the floorplan to drop a Go-To target pin.',
      };
      $('hint').textContent = hints[this._tool];
      this._renderOverlay();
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
      this._renderOverlay();
      this._syncActionButtons();
    });
    $('clearRoomsBtn').addEventListener('click', () => {
      this._selectedRooms.clear();
      this._renderOverlay();
      this._syncActionButtons();
    });

    $('runZoneBtn').addEventListener('click', () => {
      if (!this._zones.length) return;
      const zones = this._zones.map(({ x1, y1, x2, y2 }) => ({ x1, y1, x2, y2 }));
      this._sendCommand({ action: 'clean_zone', zones });
      this._zones = [];
      this._renderOverlay();
      this._syncActionButtons();
    });
    $('clearZoneBtn').addEventListener('click', () => {
      this._zones = [];
      this._draftZone = null;
      this._renderOverlay();
      this._syncActionButtons();
    });

    $('runGotoBtn').addEventListener('click', () => {
      if (!this._gotoPin) return;
      this._sendCommand({ action: 'goto', x: this._gotoPin.x, y: this._gotoPin.y });
      this._gotoPin = null;
      this._renderOverlay();
      this._syncActionButtons();
    });
    $('clearGotoBtn').addEventListener('click', () => {
      this._gotoPin = null;
      this._renderOverlay();
      this._syncActionButtons();
    });

    // Room chip strip clicks
    $('roomsRow').addEventListener('click', (e) => {
      const chip = e.target.closest('[data-room-id]');
      if (!chip) return;
      this._toggleRoom(Number(chip.dataset.roomId));
    });

    // SVG pointer interactions (Tap room label / Drag zone / Click Go-To)
    const svg = $('mapSvg');
    const getSvgPoint = (ev, meta) => {
      const rect = svg.getBoundingClientRect();
      const px = ((ev.clientX - rect.left) / rect.width) * meta.imgW;
      const py = ((ev.clientY - rect.top) / rect.height) * meta.imgH;
      return { px: Math.max(0, Math.min(meta.imgW, px)), py: Math.max(0, Math.min(meta.imgH, py)) };
    };

    svg.addEventListener('pointerdown', (ev) => {
      const meta = this._getMeta(this._resolveEntities());
      if (!meta) return;

      // Room pill tap in rooms mode
      if (this._tool === 'rooms') {
        const label = ev.target.closest('.room-label');
        if (label) {
          this._toggleRoom(Number(label.dataset.roomId));
        }
        return;
      }

      svg.setPointerCapture(ev.pointerId);
      const pt = getSvgPoint(ev, meta);
      const w = this._pixelToWorld(pt.px, pt.py, meta);

      if (this._tool === 'zone') {
        this._isDragging = true;
        this._draftZone = { px1: pt.px, py1: pt.py, px2: pt.px, py2: pt.py, x1: w.x, y1: w.y, x2: w.x, y2: w.y };
        this._renderOverlay();
      } else if (this._tool === 'goto') {
        this._gotoPin = { px: pt.px, py: pt.py, x: w.x, y: w.y };
        this._renderOverlay();
        this._syncActionButtons();
      }
    });

    svg.addEventListener('pointermove', (ev) => {
      if (!this._isDragging || !this._draftZone) return;
      const meta = this._getMeta(this._resolveEntities());
      if (!meta) return;
      const pt = getSvgPoint(ev, meta);
      const w = this._pixelToWorld(pt.px, pt.py, meta);
      this._draftZone.px2 = pt.px;
      this._draftZone.py2 = pt.py;
      this._draftZone.x2 = w.x;
      this._draftZone.y2 = w.y;
      this._renderOverlay();
    });

    const endDrag = () => {
      if (!this._isDragging || !this._draftZone) return;
      const z = this._draftZone;
      this._draftZone = null;
      this._isDragging = false;
      if (Math.abs(z.x2 - z.x1) > 0.15 && Math.abs(z.y2 - z.y1) > 0.15) {
        this._zones.push(z);
      }
      this._renderOverlay();
      this._syncActionButtons();
    };
    svg.addEventListener('pointerup', endDrag);
    svg.addEventListener('pointercancel', endDrag);
  }

  _toggleRoom(roomId) {
    if (this._selectedRooms.has(roomId)) this._selectedRooms.delete(roomId);
    else this._selectedRooms.add(roomId);
    this._renderOverlay();
    this._syncActionButtons();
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

    // Sync room chip highlight
    $('roomsRow')
      .querySelectorAll('.room-chip')
      .forEach((chip) => {
        chip.classList.toggle('selected', this._selectedRooms.has(Number(chip.dataset.roomId)));
      });
  }

  _updateView() {
    if (!this._hass || !this._built) return;
    const $ = (id) => this.shadowRoot.getElementById(id);
    const entities = this._resolveEntities();

    $('title').textContent = this._config.title || 'Xiaomi S10';
    $('controlsRow').classList.toggle('hidden', this._config.show_controls === false);

    // Vacuum status & battery
    const vacState = entities.vacuum ? this._hass.states[entities.vacuum] : null;
    const statusText = (entities.statusSensor && this._hass.states[entities.statusSensor]?.state) || vacState?.state || 'Unavailable';
    const taskText = entities.taskSensor ? this._hass.states[entities.taskSensor]?.state : null;
    const subParts = [statusText];
    if (taskText && taskText !== 'Idle' && taskText !== 'unknown') subParts.push(taskText);
    if (vacState?.attributes?.fan_speed) subParts.push(vacState.attributes.fan_speed);
    $('subtitle').textContent = subParts.join(' • ');

    const bat = vacState?.attributes?.battery_level;
    const batPill = $('batPill');
    batPill.textContent = bat !== undefined ? `${bat}%` : '--%';
    batPill.className = `pill ${vacState?.state === 'cleaning' ? 'active' : vacState?.state === 'docked' ? 'ok' : ''}`;

    const alertState = entities.alert ? this._hass.states[entities.alert] : null;
    $('alertPill').classList.toggle('hidden', alertState?.state !== 'on');

    // Camera image
    const camState = entities.camera ? this._hass.states[entities.camera] : null;
    const meta = this._getMeta(entities);
    const imgEl = $('mapImg');
    const svgEl = $('mapSvg');
    const emptyEl = $('mapEmpty');

    if (camState?.attributes?.entity_picture) {
      const now = Date.now();
      const isActive = vacState?.state === 'cleaning' || vacState?.state === 'returning';
      if (isActive && now - this._lastImgRefresh > 3000) {
        this._imgBust = now;
        this._lastImgRefresh = now;
      }
      const sep = camState.attributes.entity_picture.includes('?') ? '&' : '?';
      const nextUrl = `${camState.attributes.entity_picture}${sep}_t=${meta?.updatedAt || ''}_${this._imgBust}`;
      if (nextUrl !== this._lastImgUrl && !this._isDragging) {
        this._lastImgUrl = nextUrl;
        imgEl.src = nextUrl;
      }
      imgEl.classList.remove('hidden');
      emptyEl.classList.add('hidden');
    } else {
      imgEl.classList.add('hidden');
      emptyEl.classList.remove('hidden');
    }

    if (meta) {
      svgEl.classList.remove('hidden');
      svgEl.setAttribute('viewBox', `0 0 ${meta.imgW} ${meta.imgH}`);
      this._renderRoomsStrip(meta.rooms || []);
      if (!this._isDragging) this._renderOverlay(meta);
    } else {
      svgEl.classList.add('hidden');
      $('roomsRow').classList.add('hidden');
    }

    this._syncActionButtons();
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
        .map((r) => `<button class="room-chip" data-room-id="${r.id}">${this._esc(r.name)}</button>`)
        .join('');
    }
    row.classList.remove('hidden');
  }

  _renderOverlay(metaOverride = null) {
    const meta = metaOverride || this._getMeta(this._resolveEntities());
    const svg = this.shadowRoot.getElementById('mapSvg');
    if (!meta || !svg) return;

    const parts = [];

    // 1. Drawn zones + active draft zone
    const allZones = this._draftZone ? [...this._zones, this._draftZone] : this._zones;
    allZones.forEach((z, idx) => {
      const rx = Math.min(z.px1, z.px2);
      const ry = Math.min(z.py1, z.py2);
      const rw = Math.abs(z.px2 - z.px1);
      const rh = Math.abs(z.py2 - z.py1);
      const wm = Math.abs(z.x2 - z.x1).toFixed(1);
      const hm = Math.abs(z.y2 - z.y1).toFixed(1);
      const dash = z === this._draftZone ? 'stroke-dasharray="5 4"' : '';
      parts.push(
        `<rect x="${rx}" y="${ry}" width="${rw}" height="${rh}" fill="rgba(59,130,246,0.22)" stroke="#60a5fa" stroke-width="2" ${dash} />`,
        `<text x="${rx + 4}" y="${Math.max(14, ry - 5)}" fill="#bfdbfe" font-size="11" font-weight="600" font-family="system-ui">Zone ${idx + 1} (${wm}m × ${hm}m)</text>`
      );
    });

    // 2. Room label pills (clickable!)
    for (const r of meta.rooms || []) {
      const selected = this._selectedRooms.has(Number(r.id));
      const label = selected ? `✓ ${r.name}` : r.name;
      const w = Math.max(46, label.length * 7.2 + 16);
      const h = 21;
      const x = r.px - w / 2;
      const y = r.py - h / 2;
      parts.push(
        `<g class="room-label ${selected ? 'selected' : ''}" data-room-id="${r.id}">`,
        `<rect x="${x}" y="${y}" width="${w}" height="${h}" />`,
        `<text x="${r.px}" y="${r.py}">${this._esc(label)}</text>`,
        `</g>`
      );
    }

    // 3. Go-To Pin
    if (this._gotoPin) {
      const { px, py } = this._gotoPin;
      parts.push(
        `<circle cx="${px}" cy="${py}" r="10" fill="rgba(245,158,11,0.28)" />`,
        `<circle cx="${px}" cy="${py}" r="5" fill="#f59e0b" stroke="#ffffff" stroke-width="1.5" />`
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
    description: 'Interactive floorplan map with room tap, drag zone clean, go-to pin, and vacuum controls via MQTT.',
    preview: false,
  });
}
