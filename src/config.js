const fs = require('fs');
const path = require('path');

const ROOT_DIR = path.resolve(__dirname, '..');

function parseKeyValueFile(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const text = fs.readFileSync(filePath, 'utf8');
  const out = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    const colonIdx = line.indexOf(':');
    let sepIdx = -1;
    if (eqIdx !== -1 && (colonIdx === -1 || eqIdx < colonIdx)) sepIdx = eqIdx;
    else if (colonIdx !== -1) sepIdx = colonIdx;
    if (sepIdx === -1) continue;
    const key = line.slice(0, sepIdx).trim().toLowerCase();
    const val = line.slice(sepIdx + 1).trim().replace(/^["']|["']$/g, '');
    if (key) out[key] = val;
  }
  return out;
}

function loadConfig() {
  const fromRobotMd = parseKeyValueFile(path.join(ROOT_DIR, 'robot.md'));
  const fromEnvFile = parseKeyValueFile(path.join(ROOT_DIR, '.env'));

  const merged = { ...fromRobotMd, ...fromEnvFile };

  const ip = process.env.ROBOT_IP || merged.robot_ip || merged.ip || '';
  const token = process.env.ROBOT_TOKEN || merged.robot_token || merged.token || '';
  const model = process.env.ROBOT_MODEL || merged.robot_model || merged.model || 'ijai.vacuum.v17';
  const port = parseInt(process.env.PORT || merged.port || '3000', 10);
  const host = process.env.HOST || merged.host || '0.0.0.0';
  const pollIntervalMs = parseInt(process.env.POLL_INTERVAL_MS || merged.poll_interval_ms || '4000', 10);

  if (!ip) throw new Error('Missing robot IP (set ip in robot.md or ROBOT_IP in .env)');
  if (!/^[0-9a-fA-F]{32}$/.test(token)) {
    throw new Error('Missing or invalid 32-char hex robot token (set token in robot.md or ROBOT_TOKEN in .env)');
  }

  return {
    ip,
    token: token.toLowerCase(),
    model,
    port,
    host,
    pollIntervalMs,
    dataDir: path.join(ROOT_DIR, 'data'),
  };
}

module.exports = { loadConfig, ROOT_DIR };
