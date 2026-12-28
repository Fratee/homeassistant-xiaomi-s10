const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { S10Robot, normalizeRestrictedAreas, serializeRestrictPoints } = require('../src/s10');
const { saveCachedMap, loadCachedMap, deleteCachedMap } = require('../src/map-parser');

async function run() {
  // 1. Empty restricted areas -> "[0]"
  assert.strictEqual(serializeRestrictPoints({}), '[0]');
  assert.strictEqual(
    serializeRestrictPoints({ virtualWalls: [], noGoAreas: [], noMopAreas: [] }),
    '[0]'
  );

  // 2. Mixed virtual walls (type 2), no-go (type 3), no-mop (type 6)
  const serialized = serializeRestrictPoints({
    virtualWalls: [{ x1: -1.25, y1: 0.5, x2: 2.3456, y2: -3.1 }],
    noGoAreas: [
      { x1: 1, y1: 2, x2: 3, y2: 4 },
    ],
    noMopAreas: [
      [
        { x: -2, y: 1 },
        { x: -2, y: 0 },
        { x: -1, y: 0 },
        { x: -1, y: 1 },
      ],
    ],
  });
  const parsed = JSON.parse(serialized);
  assert.strictEqual(parsed[0], 3);
  assert.strictEqual(parsed[1], '1_2_-1.250_0.500_2.346_-3.100');
  assert.strictEqual(parsed[2], '2_3_1.000_4.000_1.000_2.000_3.000_2.000_3.000_4.000');
  assert.strictEqual(parsed[3], '3_6_-2.000_1.000_-2.000_0.000_-1.000_0.000_-1.000_1.000');

  // 3. Coordinate & input validation
  assert.throws(() => normalizeRestrictedAreas({ virtualWalls: [{ x1: NaN, y1: 0, x2: 1, y2: 1 }] }));
  assert.throws(() => normalizeRestrictedAreas({ virtualWalls: [{ x1: 0, y1: 0, x2: 99, y2: 0 }] }));
  assert.throws(() => normalizeRestrictedAreas({ virtualWalls: [{ x1: 1, y1: 1, x2: 1.01, y2: 1 }] }));
  assert.throws(() => normalizeRestrictedAreas({ noGoAreas: [[{ x: 0, y: 0 }, { x: 1, y: 1 }]] }));
  assert.throws(() =>
    normalizeRestrictedAreas({
      virtualWalls: Array.from({ length: 51 }, (_, i) => ({ x1: 0, y1: 0, x2: 1, y2: 0.1 + i * 0.01 })),
    })
  );

  // 4. S10Robot MIoT action dispatch verification
  const calls = [];
  const mockMiio = {
    action: async (siid, aiid, inArgs) => {
      calls.push({ siid, aiid, inArgs });
      return { code: 0, out: [] };
    },
  };
  const robot = new S10Robot(mockMiio);

  await robot.setRestrictedAreas({
    virtualWalls: [{ x1: 0, y1: 0, x2: 1, y2: 0 }],
  });
  assert.deepStrictEqual(calls[0], {
    siid: 9,
    aiid: 6,
    inArgs: [{ piid: 3, value: '[1,"1_2_0.000_0.000_1.000_0.000"]' }],
  });

  await robot.renameRoom(1760890149, 10, '  Master Bath  ');
  assert.deepStrictEqual(calls[1], {
    siid: 10,
    aiid: 7,
    inArgs: [
      { piid: 6, value: 1760890149 },
      { piid: 9, value: 10 },
      { piid: 10, value: 'Master Bath' },
    ],
  });

  await robot.mergeRooms(1760890149, [10, 13], 'en');
  assert.deepStrictEqual(calls[2], {
    siid: 10,
    aiid: 8,
    inArgs: [
      { piid: 6, value: 1760890149 },
      { piid: 11, value: '10,13' },
      { piid: 13, value: 'en' },
    ],
  });

  await robot.splitRoom(1760890149, 15, 1.25, -0.5, 3.75, 2.1, 'en');
  assert.deepStrictEqual(calls[3], {
    siid: 10,
    aiid: 9,
    inArgs: [
      { piid: 6, value: 1760890149 },
      { piid: 9, value: 15 },
      { piid: 12, value: '1.250,-0.500|3.750,2.100' },
      { piid: 13, value: 'en' },
    ],
  });

  await robot.renameMap(1760890149, 'Downstairs');
  assert.deepStrictEqual(calls[4], {
    siid: 10,
    aiid: 5,
    inArgs: [
      { piid: 6, value: 1760890149 },
      { piid: 8, value: 'Downstairs' },
    ],
  });

  await robot.deleteMap(1760890149);
  assert.deepStrictEqual(calls[5], {
    siid: 10,
    aiid: 4,
    inArgs: [{ piid: 6, value: 1760890149 }],
  });

  // 5. deleteCachedMap safely deletes json + raw bin and rejects traversal
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 's10-editor-'));
  try {
    saveCachedMap(tmpDir, '12345', { head: { mapHeadId: 12345 }, rooms: [] }, Buffer.from('raw'));
    assert.ok(loadCachedMap(tmpDir, '12345'));
    assert.strictEqual(deleteCachedMap(tmpDir, '../escape'), false);
    assert.strictEqual(deleteCachedMap(tmpDir, '12345'), true);
    assert.strictEqual(loadCachedMap(tmpDir, '12345'), null);
    assert.strictEqual(fs.existsSync(path.join(tmpDir, 'maps', 'raw', '12345.bin')), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log('ALL MAP EDITOR TESTS PASSED');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
