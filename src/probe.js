const { loadConfig } = require('./config');
const { MiioClient } = require('./miio');
const { S10Robot } = require('./s10');

async function main() {
  const cfg = loadConfig();
  console.log(`Probing ${cfg.model} at ${cfg.ip}...`);

  const client = new MiioClient({ ip: cfg.ip, token: cfg.token, timeoutMs: 4000, retries: 2 });
  const robot = new S10Robot(client);

  const hs = await client.handshake();
  console.log('Handshake OK:', hs);

  const info = await robot.getDeviceInfo();
  console.log('miIO.info:', JSON.stringify(info, null, 2));

  const state = await robot.getState();
  console.log('State:', JSON.stringify(state, null, 2));

  try {
    const maps = await robot.getMapList();
    console.log('getMapList (A10.1):', JSON.stringify(maps));
  } catch (e) {
    console.log('getMapList error:', e.message);
  }

  try {
    const rooms = await robot.getRoomList(state.map.curMapId);
    console.log('getRoomList (A10.13):', JSON.stringify(rooms));
  } catch (e) {
    console.log('getRoomList error:', e.message);
  }
}

main().catch((err) => {
  console.error('Probe failed:', err.message);
  process.exit(1);
});
