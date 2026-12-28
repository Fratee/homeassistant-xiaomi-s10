const assert = require('assert');
const { HaMqttBridge } = require('../src/mqtt-bridge');

async function run() {
  const published = [];
  const robotCalls = [];
  let selectedMap = null;

  const mockRobot = {
    getMapList: async () => [
      { id: 100, name: 'Ground Floor', cur: true },
      { id: 200, name: 'Upstairs', cur: false },
    ],
    setVolume: async (v) => robotCalls.push(['setVolume', v]),
    setDnd: async (cfg) => robotCalls.push(['setDnd', cfg]),
    resetConsumable: async (t) => robotCalls.push(['resetConsumable', t]),
    setCurrentMap: async (id) => robotCalls.push(['setCurrentMap', id]),
    setCarpetAvoid: async (v) => robotCalls.push(['setCarpetAvoid', v]),
    startEdgeClean: async () => robotCalls.push(['startEdgeClean']),
    calibrateSensors: async () => robotCalls.push(['calibrateSensors']),
  };

  const bridge = new HaMqttBridge({
    cfg: { ip: '192.168.1.50', model: 'ijai.vacuum.v17', mqtt: {} },
    robot: mockRobot,
    store: null,
    getCachedMap: () => null,
    onActionDone: () => {},
    onSelectMap: async (id) => {
      selectedMap = id;
    },
  });
  bridge.deviceSlug = 's10_192_168_1_50';
  bridge.connected = true;
  bridge.client = {
    publish: (topic, payload) => {
      published.push({ topic, payload: Buffer.isBuffer(payload) ? payload : String(payload) });
    },
  };

  const state = {
    online: true,
    deviceId: '999',
    volume: 6,
    dnd: { enabled: true, startHour: 23, startMinute: 15, endHour: 7, endMinute: 30 },
    map: { curMapId: 100 },
  };
  bridge.lastState = state;
  bridge._publishDiscovery(state);
  await bridge.refreshMapSelector(state, true);

  const findDiscovery = (comp, objId) => {
    const t = `homeassistant/${comp}/${bridge.deviceSlug}/${objId}/config`;
    const hit = published.find((p) => p.topic === t);
    assert.ok(hit, `Missing discovery topic: ${t}`);
    return JSON.parse(hit.payload);
  };

  // 1. Verify discovery configs for all new entities
  const volCfg = findDiscovery('number', 'voice_volume');
  assert.strictEqual(volCfg.min, 0);
  assert.strictEqual(volCfg.max, 10);

  const dndCfg = findDiscovery('switch', 'dnd');
  assert.strictEqual(dndCfg.entity_category, 'config');

  const mapCfg = findDiscovery('select', 'active_map');
  assert.deepStrictEqual(mapCfg.options, ['Ground Floor', 'Upstairs']);

  findDiscovery('button', 'reset_main_brush');
  findDiscovery('button', 'reset_side_brush');
  findDiscovery('button', 'reset_hepa_filter');
  findDiscovery('button', 'reset_mop_pad');

  const activeMapState = published.find((p) => p.topic === `xiaomi_s10/${bridge.deviceSlug}/map/active`);
  assert.ok(activeMapState && activeMapState.payload === 'Ground Floor');

  // 2. Verify inbound MQTT command handlers
  const prefix = `xiaomi_s10/${bridge.deviceSlug}/cmd/`;
  await bridge._handleMessage(`${prefix}number/voice_volume`, '8');
  assert.deepStrictEqual(robotCalls[0], ['setVolume', 8]);

  await bridge._handleMessage(`${prefix}switch/dnd`, 'OFF');
  assert.deepStrictEqual(robotCalls[1], [
    'setDnd',
    { enabled: false, startHour: 23, startMinute: 15, endHour: 7, endMinute: 30 },
  ]);

  await bridge._handleMessage(`${prefix}select/active_map`, 'Upstairs');
  assert.strictEqual(selectedMap, 200);

  await bridge._handleMessage(`${prefix}button/reset_main_brush`, 'PRESS');
  await bridge._handleMessage(`${prefix}button/reset_side_brush`, 'PRESS');
  await bridge._handleMessage(`${prefix}button/reset_hepa_filter`, 'PRESS');
  await bridge._handleMessage(`${prefix}button/reset_mop_pad`, 'PRESS');
  assert.deepStrictEqual(robotCalls.slice(2, 6), [
    ['resetConsumable', 'main'],
    ['resetConsumable', 'side'],
    ['resetConsumable', 'hepa'],
    ['resetConsumable', 'mop'],
  ]);

  // 3. Verify duplicate map names are disambiguated with (#id)
  const opts = bridge._buildMapOptions([
    { id: 1, name: 'Map', cur: true },
    { id: 2, name: 'Map', cur: false },
    { id: 3, name: 'Attic', cur: false },
  ]);
  assert.deepStrictEqual(
    opts.map((o) => o.label),
    ['Map (#1)', 'Map (#2)', 'Attic']
  );

  // 4. Verify map/overlay carries live battery percentage and re-publishes on battery change
  bridge.publishMapImage({ online: true, status: 4, battery: 87, map: { curMapId: 100 } }, [], null, true);
  const ov1 = published.filter((p) => p.topic === `xiaomi_s10/${bridge.deviceSlug}/map/overlay`).pop();
  assert.ok(ov1, 'Expected map/overlay publish');
  assert.strictEqual(JSON.parse(ov1.payload).battery, 87);

  bridge.lastOverlayPublishMs = 0;
  bridge.publishMapImage({ online: true, status: 4, battery: 88, map: { curMapId: 100 } }, [], null, false);
  const ov2 = published.filter((p) => p.topic === `xiaomi_s10/${bridge.deviceSlug}/map/overlay`).pop();
  assert.strictEqual(JSON.parse(ov2.payload).battery, 88);

  console.log('ALL MQTT BRIDGE TESTS PASSED!');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
