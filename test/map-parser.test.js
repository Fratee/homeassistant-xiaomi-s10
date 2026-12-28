const assert = require('assert');
const crypto = require('crypto');
const zlib = require('zlib');
const {
  RobotMapType,
  genMd5Key,
  decodeAndParseMap,
  rleDecode,
} = require('../src/map-parser');
const { parseMultiPropWifiOwner, parseCurPathArray } = require('../src/s10');
const { RC4 } = require('../src/cloud-sync');

// Build a synthetic RobotMap protobuf matching ijai.vacuum.v17
const width = 20;
const height = 16;
const grid = Buffer.alloc(width * height, 0x00);

// Draw walls around a 12x10 room (#10)
for (let y = 2; y <= 11; y++) {
  for (let x = 3; x <= 14; x++) {
    const isBorder = y === 2 || y === 11 || x === 3 || x === 14;
    grid[y * width + x] = isBorder ? 0xff : 10;
  }
}

const protoMsg = RobotMapType.create({
  mapType: 3,
  mapHead: {
    mapHeadId: 1760890149,
    sizeX: width,
    sizeY: height,
    minX: -2.0,
    minY: -1.6,
    maxX: 2.0,
    maxY: 1.6,
    resolution: 0.05,
  },
  mapData: { mapData: grid },
  chargeStation: { x: 0.0, y: 0.0, phi: 1.57, roomId: 10 },
  currentPose: { poseId: 42, update: 1, x: 0.5, y: -0.25, phi: 0.0 },
  historyPose: {
    poseId: 42,
    points: [
      { update: 1, x: 0.0, y: 0.0 },
      { update: 1, x: 0.5, y: -0.25 },
    ],
  },
  roomDataInfo: [
    {
      roomId: 10,
      roomName: 'Living Room',
      colorId: 2,
      roomNamePost: { x: 0.1, y: 0.2 },
    },
  ],
  virtualWalls: [
    {
      status: 1,
      type: 2,
      areaIndex: 1,
      points: [
        { x: -1, y: 0 },
        { x: -1, y: 0 },
        { x: 1, y: 0 },
        { x: 1, y: 0 },
      ],
    },
  ],
});

const protoBytes = Buffer.from(RobotMapType.encode(protoMsg).finish());
const zlibBytes = zlib.deflateSync(protoBytes);

// Encrypt exactly like Xiaomi ijai.vacuum.v17 cloud upload:
// hex(zlib) -> UTF-8 -> AES-128-ECB(md5Key) -> base64
const cryptoParams = {
  wifiSn: '000000SD0000A00000',
  ownerId: '1000000001',
  deviceId: '1000000002',
  model: 'ijai.vacuum.v17',
  deviceMac: 'aa:bb:cc:dd:ee:ff',
};

const { keyBuf, isHex } = genMd5Key(cryptoParams);
assert.strictEqual(isHex, true, 'v17 must use hex MD5 key');
assert.strictEqual(keyBuf.length, 16, 'AES-128 key must be 16 bytes');

const hexText = zlibBytes.toString('hex');
const cipher = crypto.createCipheriv('aes-128-ecb', keyBuf, null);
const encrypted = Buffer.concat([cipher.update(Buffer.from(hexText, 'utf8')), cipher.final()]);
const b64CloudPayload = Buffer.from(encrypted.toString('base64'), 'utf8');

// Test both base64 cloud payload and raw encrypted bytes and unencrypted zlib
for (const [label, payload] of [
  ['base64-encrypted', b64CloudPayload],
  ['raw-encrypted', encrypted],
  ['raw-zlib', zlibBytes],
  ['raw-protobuf', protoBytes],
]) {
  const parsed = decodeAndParseMap(payload, cryptoParams);
  assert.strictEqual(parsed.head.mapHeadId, 1760890149, `${label}: mapHeadId`);
  assert.strictEqual(parsed.head.sizeX, width, `${label}: sizeX`);
  assert.strictEqual(parsed.head.sizeY, height, `${label}: sizeY`);
  assert.strictEqual(parsed.rooms.length, 1, `${label}: rooms count`);
  assert.strictEqual(parsed.rooms[0].id, 10, `${label}: room id`);
  assert.strictEqual(parsed.rooms[0].name, 'Living Room', `${label}: room name`);
  assert.strictEqual(parsed.rooms[0].pixelCount, 10 * 8, `${label}: room pixels`);
  assert.strictEqual(parsed.virtualWalls.length, 1, `${label}: virtual walls`);
  assert.strictEqual(parsed.historyPath.length, 2, `${label}: history path`);
  assert.ok(Math.abs(parsed.currentPose.x - 0.5) < 1e-5, `${label}: currentPose.x`);

  const decodedGrid = rleDecode(parsed.gridRle, width * height);
  assert.strictEqual(Buffer.compare(Buffer.from(decodedGrid), grid), 0, `${label}: RLE grid lossless`);
}

// Test P7.45 multi-prop parsing (S10 format)
const wifiOwner = parseMultiPropWifiOwner(
  '[0,3,0,2,1,1,-3600,3,3.4,0,"en_US","000000SD0000A00000;1000000001","it_IT",3,-1,0,0,1,2,1]'
);
assert.strictEqual(wifiOwner.wifiSn, '000000SD0000A00000');
assert.strictEqual(wifiOwner.ownerId, '1000000001');

// Test A10.12 get-cur-path parsing
const idlePath = parseCurPathArray('[1798459234]');
assert.strictEqual(idlePath.points.length, 0);

const activePath = parseCurPathArray('[10, 0.12, -0.45, 1.57, 1, 0.30, -0.45, 1.57, 1]');
assert.strictEqual(activePath.firstPoseId, 10);
assert.strictEqual(activePath.points.length, 2);
assert.strictEqual(activePath.points[0].poseId, 10);
assert.strictEqual(activePath.points[1].poseId, 11);
assert.ok(Math.abs(activePath.points[1].x - 0.30) < 1e-6);

// Test Xiaomi Cloud RC4-drop-1024 symmetry
const key = crypto.randomBytes(32);
const sample = Buffer.from('{"did":"1000000002","obj_name":"1000000001/1000000002/1760890149"}', 'utf8');
const encRc4 = new RC4(key).crypt(sample);
const decRc4 = new RC4(key).crypt(encRc4);
assert.strictEqual(decRc4.toString('utf8'), sample.toString('utf8'), 'RC4-drop-1024 roundtrip');

console.log('ALL MAP PARSER, S10, AND CLOUD CRYPTO TESTS PASSED!');
