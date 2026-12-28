// Home Assistant MQTT Auto-Discovery Bridge for Xiaomi Robot Vacuum S10 (ijai.vacuum.v17)
// Automatically discovers Mosquitto via HA Supervisor when running as an HAOS Add-on,
// or connects using manual MQTT_HOST / options.json settings.

const mqtt = require('mqtt');
const { renderMapPng, getRenderGeometry, buildLiveOverlay } = require('./map-renderer');

const HA_VACUUM_STATE = {
  0: 'docked',     // Sleep (often on dock)
  1: 'idle',
  2: 'paused',
  3: 'returning',
  4: 'docked',     // Charging
  5: 'cleaning',   // Sweeping
  6: 'cleaning',   // Sweeping & Mopping
  7: 'cleaning',   // Mopping
  8: 'idle',       // Upgrading
};

const MODE_OPTIONS = ['Sweep', 'Sweep & Mop', 'Mop'];
const SUCTION_OPTIONS = ['Silent', 'Standard', 'Medium', 'Turbo'];
const WATER_OPTIONS = ['Low', 'Medium', 'High'];
const MOP_ROUTE_OPTIONS = ['S-Pattern', 'Y-Pattern'];

async function resolveSupervisorMqtt() {
  const token = process.env.SUPERVISOR_TOKEN;
  if (!token) return null;
  try {
    const res = await fetch('http://supervisor/services/mqtt', {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) return null;
    const json = await res.json();
    const d = json?.data;
    if (!d || !d.host) return null;
    return {
      host: d.host,
      port: Number(d.port) || 1883,
      username: d.username || '',
      password: d.password || '',
      ssl: !!d.ssl,
    };
  } catch (_) {
    return null;
  }
}

class HaMqttBridge {
  constructor({ cfg, robot, store, getCachedMap, onActionDone, onSyncMap, onSelectMap }) {
    this.cfg = cfg;
    this.robot = robot;
    this.store = store;
    this.getCachedMap = getCachedMap;
    this.onActionDone = onActionDone;
    this.onSyncMap = onSyncMap;
    this.onSelectMap = onSelectMap;

    this.client = null;
    this.connected = false;
    this.prefix = cfg.mqtt?.topicPrefix || 'xiaomi_s10';
    this.discoveryPrefix = cfg.mqtt?.discoveryPrefix || 'homeassistant';
    this.deviceSlug = null;
    this.discoveredRoomsKey = '';
    this.discoveredMapsKey = '';
    this.mapOptions = []; // [{ id, label }]
    this.lastMapListFetchMs = 0;
    this.mapListFetchInFlight = false;
    this.lastMapPublishMs = 0;
    this.lastMapSig = '';
    this.lastOverlayPublishMs = 0;
    this.lastOverlaySig = '';
    this.lastState = null;
    this.lastLivePath = [];
    this.lastPose = null;
  }

  async start() {
    if (this.cfg.mqtt?.enabled === false) {
      console.log('MQTT bridge disabled in configuration.');
      return false;
    }

    let host = this.cfg.mqtt?.host || '';
    let port = this.cfg.mqtt?.port || 1883;
    let username = this.cfg.mqtt?.username || '';
    let password = this.cfg.mqtt?.password || '';
    let ssl = !!this.cfg.mqtt?.ssl;

    if (!host) {
      const sup = await resolveSupervisorMqtt();
      if (sup) {
        host = sup.host;
        port = sup.port;
        username = sup.username;
        password = sup.password;
        ssl = sup.ssl;
        console.log(`MQTT: Auto-discovered HA Supervisor Mosquitto at ${host}:${port}`);
      }
    }

    if (!host) {
      console.log('MQTT: No broker configured (running standalone HTTP/LAN mode).');
      return false;
    }

    const proto = ssl ? 'mqtts' : 'mqtt';
    const brokerUrl = `${proto}://${host}:${port}`;
    this.deviceSlug = `s10_${String(this.cfg.ip).replace(/\./g, '_')}`;

    this.client = mqtt.connect(brokerUrl, {
      username: username || undefined,
      password: password || undefined,
      clientId: `xiaomi_s10_local_${Math.random().toString(16).slice(2, 8)}`,
      reconnectPeriod: 5000,
      will: {
        topic: this._topic('availability'),
        payload: 'offline',
        qos: 1,
        retain: true,
      },
    });

    this.client.on('connect', () => {
      this.connected = true;
      console.log(`MQTT: Connected to ${brokerUrl}`);
      this._pub('availability', 'online', true);
      this.client.subscribe(`${this.prefix}/${this.deviceSlug}/cmd/#`);
      this.client.subscribe(`${this.discoveryPrefix}/status`);
      if (this.lastState) {
        this._publishDiscovery(this.lastState);
        this.publishState(this.lastState, this.lastLivePath, this.lastPose, true);
      }
    });

    this.client.on('close', () => {
      this.connected = false;
    });

    this.client.on('error', (err) => {
      console.error('MQTT error:', err.message);
    });

    this.client.on('message', (topic, msgBuf) => {
      this._handleMessage(topic, msgBuf.toString('utf8')).catch((err) => {
        console.error('MQTT command error:', err.message);
      });
    });

    return true;
  }

  stop() {
    if (this.client) {
      try {
        this._pub('availability', 'offline', true);
        this.client.end(true);
      } catch (_) {}
      this.client = null;
      this.connected = false;
    }
  }

  _topic(sub) {
    return `${this.prefix}/${this.deviceSlug}/${sub}`;
  }

  _pub(sub, payload, retain = true) {
    if (!this.client || !this.connected) return;
    const data = Buffer.isBuffer(payload)
      ? payload
      : typeof payload === 'string'
      ? payload
      : JSON.stringify(payload);
    this.client.publish(this._topic(sub), data, { retain });
  }

  _pubDiscovery(component, objectId, config) {
    if (!this.client || !this.connected) return;
    const topic = `${this.discoveryPrefix}/${component}/${this.deviceSlug}/${objectId}/config`;
    this.client.publish(topic, JSON.stringify(config), { retain: true });
  }

  _deviceBlock(state) {
    return {
      identifiers: [`xiaomi_${this.deviceSlug}`, state?.deviceId ? String(state.deviceId) : this.deviceSlug],
      name: 'Xiaomi Robot Vacuum S10',
      manufacturer: 'Xiaomi (ijai)',
      model: state?.info?.model || this.cfg.model || 'ijai.vacuum.v17',
      sw_version: state?.info?.fw_ver || undefined,
    };
  }

  _publishDiscovery(state) {
    if (!this.client || !this.connected) return;
    const dev = this._deviceBlock(state);
    const avail = this._topic('availability');

    // 1. Vacuum entity (HA MQTT Vacuum - state schema)
    this._pubDiscovery('vacuum', 'vacuum', {
      name: null, // uses device name
      unique_id: `${this.deviceSlug}_vacuum`,
      schema: 'state',
      state_topic: this._topic('vacuum/state'),
      command_topic: this._topic('cmd/vacuum'),
      set_fan_speed_topic: this._topic('cmd/fan_speed'),
      send_command_topic: this._topic('cmd/send_command'),
      availability_topic: avail,
      fan_speed_list: SUCTION_OPTIONS,
      supported_features: ['start', 'pause', 'stop', 'return_home', 'locate', 'fan_speed', 'send_command', 'status'],
      device: dev,
    });

    // 2. Live Floorplan Camera entity + Vector Geometry & Live Overlay sensors
    this._pubDiscovery('camera', 'map', {
      name: 'Floorplan Map',
      unique_id: `${this.deviceSlug}_map`,
      topic: this._topic('map/image'),
      availability_topic: avail,
      icon: 'mdi:floor-plan',
      device: dev,
    });
    this._pubDiscovery('sensor', 'map_meta', {
      name: 'Map Metadata',
      unique_id: `${this.deviceSlug}_map_meta`,
      state_topic: this._topic('map/meta'),
      value_template: '{{ value_json.mapId }}',
      json_attributes_topic: this._topic('map/meta'),
      entity_category: 'diagnostic',
      icon: 'mdi:map-marker-radius',
      availability_topic: avail,
      device: dev,
    });
    this._pubDiscovery('sensor', 'map_overlay', {
      name: 'Map Live Overlay',
      unique_id: `${this.deviceSlug}_map_overlay`,
      state_topic: this._topic('map/overlay'),
      value_template: '{{ value_json.pointCount | default(0) }}',
      json_attributes_topic: this._topic('map/overlay'),
      entity_category: 'diagnostic',
      icon: 'mdi:vector-polyline',
      availability_topic: avail,
      device: dev,
    });

    // 3. Binary Sensor: Needs Attention (Problem)
    this._pubDiscovery('binary_sensor', 'needs_attention', {
      name: 'Needs Attention',
      unique_id: `${this.deviceSlug}_needs_attention`,
      state_topic: this._topic('alerts/state'),
      value_template: '{{ value_json.needs_attention }}',
      json_attributes_topic: this._topic('alerts/state'),
      payload_on: 'ON',
      payload_off: 'OFF',
      device_class: 'problem',
      availability_topic: avail,
      device: dev,
    });

    // 4. Sensors
    const sensors = [
      { id: 'status', name: 'Status', tpl: '{{ value_json.statusText }}', icon: 'mdi:robot-vacuum' },
      { id: 'active_task', name: 'Active Task', tpl: '{{ value_json.activeTask or "Idle" }}', icon: 'mdi:clipboard-list-outline' },
      { id: 'battery', name: 'Battery', tpl: '{{ value_json.battery }}', unit: '%', dc: 'battery', sc: 'measurement' },
      { id: 'cleaning_area', name: 'Cleaning Area', tpl: '{{ value_json.cleaningArea }}', unit: 'm²', icon: 'mdi:texture-box', sc: 'measurement' },
      { id: 'cleaning_time', name: 'Cleaning Time', tpl: '{{ value_json.cleaningTime }}', unit: 'min', icon: 'mdi:timer-outline', sc: 'measurement' },
      { id: 'main_brush', name: 'Main Brush Life', tpl: '{{ value_json.consumables.mainBrush.life }}', unit: '%', icon: 'mdi:broom', ec: 'diagnostic' },
      { id: 'side_brush', name: 'Side Brush Life', tpl: '{{ value_json.consumables.sideBrush.life }}', unit: '%', icon: 'mdi:fan', ec: 'diagnostic' },
      { id: 'hepa_filter', name: 'HEPA Filter Life', tpl: '{{ value_json.consumables.hepa.life }}', unit: '%', icon: 'mdi:air-filter', ec: 'diagnostic' },
      { id: 'mop_pad', name: 'Mop Pad Life', tpl: '{{ value_json.consumables.mop.life }}', unit: '%', icon: 'mdi:water', ec: 'diagnostic' },
      { id: 'tank', name: 'Tank Attached', tpl: '{{ value_json.doorStateText }}', icon: 'mdi:cup-water', ec: 'diagnostic' },
      { id: 'mop_attached', name: 'Mop Pad Attached', tpl: '{{ value_json.clothStateText }}', icon: 'mdi:tshirt-crew-outline', ec: 'diagnostic' },
    ];
    for (const s of sensors) {
      this._pubDiscovery('sensor', s.id, {
        name: s.name,
        unique_id: `${this.deviceSlug}_${s.id}`,
        state_topic: this._topic('state'),
        value_template: s.tpl,
        unit_of_measurement: s.unit,
        device_class: s.dc,
        state_class: s.sc,
        entity_category: s.ec,
        icon: s.icon,
        availability_topic: avail,
        device: dev,
      });
    }

    // Last Alert + History summary sensors
    this._pubDiscovery('sensor', 'last_alert', {
      name: 'Last Alert',
      unique_id: `${this.deviceSlug}_last_alert`,
      state_topic: this._topic('alerts/state'),
      value_template: '{{ value_json.last_title }}',
      json_attributes_topic: this._topic('alerts/state'),
      icon: 'mdi:bell-alert-outline',
      availability_topic: avail,
      device: dev,
    });
    this._pubDiscovery('sensor', 'total_cleanings', {
      name: 'Total Cleanings',
      unique_id: `${this.deviceSlug}_total_cleanings`,
      state_topic: this._topic('history/summary'),
      value_template: '{{ value_json.totalRuns }}',
      state_class: 'total_increasing',
      icon: 'mdi:counter',
      availability_topic: avail,
      device: dev,
    });
    this._pubDiscovery('sensor', 'total_area', {
      name: 'Total Cleaned Area',
      unique_id: `${this.deviceSlug}_total_area`,
      state_topic: this._topic('history/summary'),
      value_template: '{{ value_json.totalAreaM2 }}',
      unit_of_measurement: 'm²',
      state_class: 'total_increasing',
      icon: 'mdi:floor-plan',
      availability_topic: avail,
      device: dev,
    });

    // 5. Selects (Mode, Suction, Water Flow, Mop Pattern)
    const selects = [
      { id: 'cleaning_mode', name: 'Cleaning Mode', tpl: '{{ value_json.modeText }}', options: MODE_OPTIONS, icon: 'mdi:vacuum' },
      { id: 'suction_power', name: 'Suction Power', tpl: '{{ value_json.suctionText }}', options: SUCTION_OPTIONS, icon: 'mdi:fan' },
      { id: 'water_flow', name: 'Water Flow', tpl: '{{ value_json.waterLevelText }}', options: WATER_OPTIONS, icon: 'mdi:water-percent' },
      { id: 'mop_pattern', name: 'Mop Pattern', tpl: '{{ value_json.mopRouteText }}', options: MOP_ROUTE_OPTIONS, icon: 'mdi:gesture' },
    ];
    for (const sel of selects) {
      this._pubDiscovery('select', sel.id, {
        name: sel.name,
        unique_id: `${this.deviceSlug}_${sel.id}`,
        state_topic: this._topic('state'),
        value_template: sel.tpl,
        command_topic: this._topic(`cmd/select/${sel.id}`),
        options: sel.options,
        icon: sel.icon,
        availability_topic: avail,
        device: dev,
      });
    }

    // 6. Switches (Double Clean, Carpet Boost, Carpet Avoidance, Do Not Disturb)
    const switches = [
      { id: 'repeat_clean', name: 'Double Clean (2x)', tpl: '{{ "ON" if value_json.repeatClean else "OFF" }}', icon: 'mdi:repeat' },
      { id: 'carpet_boost', name: 'Carpet Boost', tpl: '{{ "ON" if value_json.carpetBoost else "OFF" }}', icon: 'mdi:rug' },
      { id: 'carpet_avoid', name: 'Carpet Avoidance', tpl: '{{ "ON" if value_json.carpetAvoid else "OFF" }}', icon: 'mdi:cancel' },
      { id: 'dnd', name: 'Do Not Disturb', tpl: '{{ "ON" if value_json.dnd.enabled else "OFF" }}', icon: 'mdi:weather-night', ec: 'config' },
    ];
    for (const sw of switches) {
      this._pubDiscovery('switch', sw.id, {
        name: sw.name,
        unique_id: `${this.deviceSlug}_${sw.id}`,
        state_topic: this._topic('state'),
        value_template: sw.tpl,
        command_topic: this._topic(`cmd/switch/${sw.id}`),
        payload_on: 'ON',
        payload_off: 'OFF',
        entity_category: sw.ec,
        icon: sw.icon,
        availability_topic: avail,
        device: dev,
      });
    }

    // 6b. Number: Voice Volume (0-10)
    this._pubDiscovery('number', 'voice_volume', {
      name: 'Voice Volume',
      unique_id: `${this.deviceSlug}_voice_volume`,
      state_topic: this._topic('state'),
      value_template: '{{ value_json.volume }}',
      command_topic: this._topic('cmd/number/voice_volume'),
      min: 0,
      max: 10,
      step: 1,
      mode: 'slider',
      icon: 'mdi:volume-high',
      entity_category: 'config',
      availability_topic: avail,
      device: dev,
    });

    // 7. Utility & Maintenance Buttons (Acknowledge Alerts, Sync Map, Edge Clean, Calibrate, Reset Consumables)
    const resetButtons = [
      { id: 'reset_main_brush', name: 'Reset Main Brush', icon: 'mdi:broom' },
      { id: 'reset_side_brush', name: 'Reset Side Brush', icon: 'mdi:fan' },
      { id: 'reset_hepa_filter', name: 'Reset HEPA Filter', icon: 'mdi:air-filter' },
      { id: 'reset_mop_pad', name: 'Reset Mop Pad', icon: 'mdi:water' },
    ];
    for (const rb of resetButtons) {
      this._pubDiscovery('button', rb.id, {
        name: rb.name,
        unique_id: `${this.deviceSlug}_${rb.id}`,
        command_topic: this._topic(`cmd/button/${rb.id}`),
        icon: rb.icon,
        entity_category: 'config',
        availability_topic: avail,
        device: dev,
      });
    }
    this._pubDiscovery('button', 'ack_alerts', {
      name: 'Acknowledge Alerts',
      unique_id: `${this.deviceSlug}_ack_alerts`,
      command_topic: this._topic('cmd/button/ack_alerts'),
      icon: 'mdi:bell-check-outline',
      availability_topic: avail,
      device: dev,
    });
    this._pubDiscovery('button', 'sync_map', {
      name: 'Sync Map from Cloud',
      unique_id: `${this.deviceSlug}_sync_map`,
      command_topic: this._topic('cmd/button/sync_map'),
      icon: 'mdi:cloud-download-outline',
      entity_category: 'config',
      availability_topic: avail,
      device: dev,
    });
    this._pubDiscovery('button', 'edge_clean', {
      name: 'Edge Clean',
      unique_id: `${this.deviceSlug}_edge_clean`,
      command_topic: this._topic('cmd/button/edge_clean'),
      icon: 'mdi:border-outside',
      availability_topic: avail,
      device: dev,
    });
    this._pubDiscovery('button', 'calibrate_sensors', {
      name: 'Calibrate Sensors',
      unique_id: `${this.deviceSlug}_calibrate_sensors`,
      command_topic: this._topic('cmd/button/calibrate_sensors'),
      icon: 'mdi:compass-outline',
      entity_category: 'config',
      availability_topic: avail,
      device: dev,
    });

    // 8. Dynamic per-room Clean buttons & Map Selector from saved maps
    this._publishRoomButtons(state);
    this.refreshMapSelector(state, true).catch(() => {});
  }

  _buildMapOptions(maps) {
    const nameCounts = new Map();
    for (const m of maps) {
      const n = String(m.name || '').trim();
      if (n) nameCounts.set(n, (nameCounts.get(n) || 0) + 1);
    }
    return maps.map((m) => {
      const id = Number(m.id);
      const rawName = String(m.name || '').trim();
      const label =
        rawName && nameCounts.get(rawName) === 1
          ? rawName
          : `${rawName || 'Map'} (#${id})`;
      return { id, label, cur: !!m.cur };
    });
  }

  async refreshMapSelector(state = this.lastState, force = false) {
    if (!this.client || !this.connected || !this.robot?.getMapList) return;
    const now = Date.now();
    if (!force && (this.mapListFetchInFlight || now - this.lastMapListFetchMs < 60000)) {
      this._publishActiveMapState(state);
      return;
    }
    this.mapListFetchInFlight = true;
    try {
      const maps = await this.robot.getMapList();
      this.lastMapListFetchMs = Date.now();
      if (!Array.isArray(maps) || maps.length === 0) return;

      this.mapOptions = this._buildMapOptions(maps);
      const key = this.mapOptions.map((o) => `${o.id}:${o.label}`).join('|');
      if (force || key !== this.discoveredMapsKey) {
        this.discoveredMapsKey = key;
        this._pubDiscovery('select', 'active_map', {
          name: 'Active Map',
          unique_id: `${this.deviceSlug}_active_map`,
          state_topic: this._topic('map/active'),
          command_topic: this._topic('cmd/select/active_map'),
          options: this.mapOptions.map((o) => o.label),
          icon: 'mdi:layers-outline',
          entity_category: 'config',
          availability_topic: this._topic('availability'),
          device: this._deviceBlock(state),
        });
      }
      this._publishActiveMapState(state);
    } catch (_) {
      // non-fatal; retry on next refresh window
    } finally {
      this.mapListFetchInFlight = false;
    }
  }

  _publishActiveMapState(state) {
    if (!this.client || !this.connected || !this.mapOptions.length) return;
    const curId = state?.map?.curMapId;
    const match =
      this.mapOptions.find((o) => Number(o.id) === Number(curId)) ||
      this.mapOptions.find((o) => o.cur) ||
      this.mapOptions[0];
    if (match) {
      this._pub('map/active', match.label, true);
    }
  }

  _publishRoomButtons(state) {
    const cachedMap = state?.map?.curMapId ? this.getCachedMap(state.map.curMapId) : null;
    if (!cachedMap?.rooms?.length) return;

    const key = cachedMap.rooms.map((r) => `${r.id}:${r.name}`).join('|');
    if (key === this.discoveredRoomsKey) return;
    this.discoveredRoomsKey = key;

    const dev = this._deviceBlock(state);
    const avail = this._topic('availability');

    for (const r of cachedMap.rooms) {
      this._pubDiscovery('button', `clean_room_${r.id}`, {
        name: `Clean ${r.name}`,
        unique_id: `${this.deviceSlug}_clean_room_${r.id}`,
        command_topic: this._topic(`cmd/room/${r.id}`),
        icon: 'mdi:door-open',
        availability_topic: avail,
        device: dev,
      });
    }
  }

  publishState(state, livePath = [], latestPose = null, forceMap = false) {
    this.lastState = state;
    this.lastLivePath = Array.isArray(livePath) ? livePath : [];
    this.lastPose = latestPose;
    if (!this.client || !this.connected) return;

    if (!this.discoveredRoomsKey || forceMap) {
      this._publishDiscovery(state);
    }

    if (!state.online) {
      this._pub('availability', 'offline', true);
      return;
    }

    this._pub('availability', 'online', true);
    this._pub('state', state, true);

    const haState = state.faultIsError
      ? 'error'
      : HA_VACUUM_STATE[state.status] || 'idle';

    this._pub(
      'vacuum/state',
      {
        state: haState,
        battery_level: state.battery ?? 0,
        fan_speed: state.suctionText || 'Standard',
        status: state.activeTask || state.statusText || 'Idle',
      },
      true
    );

    this.publishAlertsAndHistory();
    this.publishMapImage(state, livePath, latestPose, forceMap);
    this.refreshMapSelector(state, forceMap).catch(() => {});
  }

  publishAlertsAndHistory() {
    if (!this.client || !this.connected || !this.store) return;
    const alerts = this.store.getNotifications({ limit: 10 });
    const latest = alerts.items[0] || null;
    this._pub(
      'alerts/state',
      {
        needs_attention: alerts.activeIssuesCount > 0 ? 'ON' : 'OFF',
        unread_count: alerts.unreadCount,
        active_issues_count: alerts.activeIssuesCount,
        last_title: latest ? latest.title : 'None',
        last_message: latest ? latest.message : '',
        last_severity: latest ? latest.severity : 'info',
        last_category: latest ? latest.category : '',
        last_timestamp: latest ? new Date(latest.timestamp).toISOString() : null,
      },
      true
    );

    const hist = this.store.getHistory({ limit: 1 });
    this._pub('history/summary', hist.summary, true);
  }

  publishMapImage(state, livePath = [], latestPose = null, force = false) {
    if (!this.client || !this.connected) return;
    const mapId = state?.map?.curMapId;
    const cachedMap = mapId ? this.getCachedMap(mapId) : null;
    const isCharging = state?.status === 4;
    const now = Date.now();

    // 1. Static base floorplan PNG + static vector geometry (only re-publish when map changes!)
    const mapSig = `${mapId}:${cachedMap?.parsedAt || 0}`;
    if (force || mapSig !== this.lastMapSig) {
      this.lastMapSig = mapSig;
      this.lastMapPublishMs = now;
      try {
        const pngBuf = renderMapPng(cachedMap);
        this._pub('map/image', pngBuf, true);
        const meta = getRenderGeometry(cachedMap);
        if (meta) {
          this._pub('map/meta', meta, true);
        }
      } catch (err) {
        console.error('MQTT map render failed:', err.message);
      }
    }

    // 2. Lightweight live vector overlay (robot pose + segmented cleaning/navigation path + battery)
    this.lastLivePath = Array.isArray(livePath) ? livePath : [];
    this.lastPose = latestPose;
    const lastPt = this.lastLivePath.length ? this.lastLivePath[this.lastLivePath.length - 1] : null;
    const batVal = Number.isFinite(Number(state?.battery)) ? Math.round(Number(state.battery)) : null;
    const overlaySig = `${mapId}:${isCharging}:${!!state?.isActive}:${batVal}:${this.lastLivePath.length}:${lastPt?.x?.toFixed?.(2)}:${lastPt?.y?.toFixed?.(2)}:${latestPose?.x?.toFixed?.(2)}:${latestPose?.y?.toFixed?.(2)}`;
    if (force || (overlaySig !== this.lastOverlaySig && now - this.lastOverlayPublishMs >= 1800)) {
      this.lastOverlaySig = overlaySig;
      this.lastOverlayPublishMs = now;
      try {
        const overlay = buildLiveOverlay(cachedMap, {
          livePath: this.lastLivePath,
          latestPose,
          isCharging,
          isActive: !!state?.isActive,
          battery: batVal,
        });
        this._pub('map/overlay', overlay, true);
      } catch (err) {
        console.error('MQTT overlay publish failed:', err.message);
      }
    }
  }

  async _handleMessage(topic, payload) {
    // Re-publish discovery when Home Assistant restarts
    if (topic === `${this.discoveryPrefix}/status` && payload === 'online') {
      if (this.lastState) {
        this.discoveredRoomsKey = '';
        this.discoveredMapsKey = '';
        this._publishDiscovery(this.lastState);
        this.publishState(this.lastState, this.lastLivePath, this.lastPose, true);
      }
      return;
    }

    const base = `${this.prefix}/${this.deviceSlug}/cmd/`;
    if (!topic.startsWith(base)) return;
    const sub = topic.slice(base.length);

    if (sub === 'vacuum') {
      switch (payload.toLowerCase()) {
        case 'start':
          this.store?.noteCommandTrigger('full');
          await this.robot.startClean();
          break;
        case 'pause':
        case 'stop':
          await this.robot.stopOrPause();
          break;
        case 'return_to_base':
          await this.robot.returnToDock();
          break;
        case 'locate':
          await this.robot.locate();
          break;
      }
      this.onActionDone?.();
      return;
    }

    if (sub === 'fan_speed' || sub === 'select/suction_power') {
      const idx = SUCTION_OPTIONS.findIndex((o) => o.toLowerCase() === payload.toLowerCase());
      if (idx !== -1) {
        await this.robot.setSuction(idx);
        this.onActionDone?.();
      }
      return;
    }

    if (sub === 'select/cleaning_mode') {
      const idx = MODE_OPTIONS.findIndex((o) => o.toLowerCase() === payload.toLowerCase());
      if (idx !== -1) {
        await this.robot.setMode(idx);
        this.onActionDone?.();
      }
      return;
    }

    if (sub === 'select/water_flow') {
      const idx = WATER_OPTIONS.findIndex((o) => o.toLowerCase() === payload.toLowerCase());
      if (idx !== -1) {
        await this.robot.setWaterLevel(idx);
        this.onActionDone?.();
      }
      return;
    }

    if (sub === 'select/mop_pattern') {
      const idx = MOP_ROUTE_OPTIONS.findIndex((o) => o.toLowerCase() === payload.toLowerCase());
      if (idx !== -1) {
        await this.robot.setMopRoute(idx);
        this.onActionDone?.();
      }
      return;
    }

    if (sub === 'select/active_map') {
      const found =
        this.mapOptions.find((o) => o.label === payload) ||
        this.mapOptions.find((o) => String(o.id) === String(payload).trim());
      if (found) {
        if (this.onSelectMap) {
          await this.onSelectMap(found.id);
        } else {
          await this.robot.setCurrentMap(found.id);
          this.onActionDone?.();
        }
        this._pub('map/active', found.label, true);
      }
      return;
    }

    if (sub === 'number/voice_volume') {
      const vol = Number(payload);
      if (Number.isFinite(vol)) {
        await this.robot.setVolume(Math.max(0, Math.min(10, Math.round(vol))));
        this.onActionDone?.();
      }
      return;
    }

    if (sub === 'switch/repeat_clean') {
      await this.robot.setRepeatClean(payload === 'ON');
      this.onActionDone?.();
      return;
    }

    if (sub === 'switch/carpet_boost') {
      await this.robot.setCarpetBoost(payload === 'ON');
      this.onActionDone?.();
      return;
    }

    if (sub === 'switch/carpet_avoid') {
      await this.robot.setCarpetAvoid(payload === 'ON');
      this.onActionDone?.();
      return;
    }

    if (sub === 'switch/dnd') {
      const dnd = this.lastState?.dnd || { startHour: 22, startMinute: 0, endHour: 8, endMinute: 0 };
      await this.robot.setDnd({
        enabled: payload === 'ON',
        startHour: dnd.startHour ?? 22,
        startMinute: dnd.startMinute ?? 0,
        endHour: dnd.endHour ?? 8,
        endMinute: dnd.endMinute ?? 0,
      });
      this.onActionDone?.();
      return;
    }

    const resetMap = {
      'button/reset_main_brush': 'main',
      'button/reset_side_brush': 'side',
      'button/reset_hepa_filter': 'hepa',
      'button/reset_mop_pad': 'mop',
    };
    if (resetMap[sub]) {
      await this.robot.resetConsumable(resetMap[sub]);
      this.onActionDone?.();
      return;
    }

    if (sub === 'button/ack_alerts') {
      this.store?.acknowledgeNotification(null);
      this.publishAlertsAndHistory();
      return;
    }

    if (sub === 'button/sync_map') {
      await this.onSyncMap?.();
      return;
    }

    if (sub === 'button/edge_clean') {
      this.store?.noteCommandTrigger('edge');
      await this.robot.startEdgeClean();
      this.onActionDone?.();
      return;
    }

    if (sub === 'button/calibrate_sensors') {
      await this.robot.calibrateSensors();
      this.onActionDone?.();
      return;
    }

    if (sub.startsWith('room/')) {
      const roomId = Number(sub.slice('room/'.length));
      if (Number.isFinite(roomId)) {
        const cached = this.lastState?.map?.curMapId ? this.getCachedMap(this.lastState.map.curMapId) : null;
        const found = cached?.rooms?.find((r) => Number(r.id) === roomId);
        this.store?.noteCommandTrigger('rooms', {
          roomIds: [roomId],
          roomNames: [found ? found.name : `Room #${roomId}`],
        });
        await this.robot.cleanRooms([roomId]);
        this.onActionDone?.();
      }
      return;
    }

    // Generic HA vacuum.send_command (JSON payload for rooms / zones / goto / sync_map)
    if (sub === 'send_command') {
      let cmd = {};
      try {
        cmd = JSON.parse(payload);
      } catch (_) {
        cmd = { action: payload };
      }
      const action = cmd.action || cmd.command;
      if (action === 'clean_rooms' && Array.isArray(cmd.rooms)) {
        const cached = this.lastState?.map?.curMapId ? this.getCachedMap(this.lastState.map.curMapId) : null;
        const ids = [];
        const names = [];
        for (const r of cmd.rooms) {
          if (typeof r === 'number' || /^\d+$/.test(String(r))) {
            const id = Number(r);
            ids.push(id);
            const found = cached?.rooms?.find((x) => Number(x.id) === id);
            names.push(found ? found.name : `Room #${id}`);
          } else if (cached?.rooms) {
            const found = cached.rooms.find((x) => x.name.toLowerCase() === String(r).toLowerCase());
            if (found) {
              ids.push(Number(found.id));
              names.push(found.name);
            }
          }
        }
        if (ids.length) {
          this.store?.noteCommandTrigger('rooms', { roomIds: ids, roomNames: names });
          await this.robot.cleanRooms(ids);
          this.onActionDone?.();
        }
      } else if (action === 'clean_zone' && Array.isArray(cmd.zones)) {
        this.store?.noteCommandTrigger('zone', { zoneCount: cmd.zones.length });
        await this.robot.startZoneClean(cmd.zones);
        this.onActionDone?.();
      } else if (action === 'goto' && Number.isFinite(Number(cmd.x)) && Number.isFinite(Number(cmd.y))) {
        this.store?.noteCommandTrigger('goto', { x: Number(cmd.x), y: Number(cmd.y) });
        await this.robot.startPointClean(Number(cmd.x), Number(cmd.y));
        this.onActionDone?.();
      } else if (action === 'edge_clean') {
        this.store?.noteCommandTrigger('edge');
        await this.robot.startEdgeClean();
        this.onActionDone?.();
      } else if (action === 'sync_map') {
        await this.onSyncMap?.();
      }
    }
  }
}

module.exports = { HaMqttBridge, resolveSupervisorMqtt };
