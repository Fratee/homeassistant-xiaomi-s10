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

function loadHaOptions(optionsPath) {
  if (!optionsPath || !fs.existsSync(optionsPath)) return {};
  try {
    return JSON.parse(fs.readFileSync(optionsPath, 'utf8'));
  } catch (_) {
    return {};
  }
}

function loadConfig() {
  const haOptionsPath = process.env.HA_OPTIONS_PATH || '/data/options.json';
  const isHaAddon = fs.existsSync(haOptionsPath);
  const haOpts = isHaAddon ? loadHaOptions(haOptionsPath) : {};

  const fromRobotMd = parseKeyValueFile(path.join(ROOT_DIR, 'robot.md'));
  const fromEnvFile = parseKeyValueFile(path.join(ROOT_DIR, '.env'));
  const merged = { ...fromRobotMd, ...fromEnvFile };

  const ip = process.env.ROBOT_IP || haOpts.robot_ip || merged.robot_ip || merged.ip || '';
  const token = process.env.ROBOT_TOKEN || haOpts.robot_token || merged.robot_token || merged.token || '';
  const model = process.env.ROBOT_MODEL || haOpts.robot_model || merged.robot_model || merged.model || 'ijai.vacuum.v17';
  const port = parseInt(process.env.PORT || haOpts.port || merged.port || '3000', 10);
  const host = process.env.HOST || merged.host || '0.0.0.0';
  const pollIntervalMs = parseInt(
    process.env.POLL_INTERVAL_MS || haOpts.poll_interval_ms || merged.poll_interval_ms || '4000',
    10
  );

  const dataDir =
    process.env.DATA_DIR ||
    (isHaAddon ? '/data' : path.join(ROOT_DIR, 'data'));

  const webhookUrl =
    process.env.WEBHOOK_URL || haOpts.webhook_url || merged.webhook_url || '';

  const mqttEnabled =
    process.env.MQTT_ENABLED !== undefined
      ? process.env.MQTT_ENABLED !== 'false' && process.env.MQTT_ENABLED !== '0'
      : haOpts.mqtt_enabled !== undefined
      ? !!haOpts.mqtt_enabled
      : true;

  const mqtt = {
    enabled: mqttEnabled,
    host: process.env.MQTT_HOST || haOpts.mqtt_host || merged.mqtt_host || '',
    port: parseInt(process.env.MQTT_PORT || haOpts.mqtt_port || merged.mqtt_port || '1883', 10),
    username: process.env.MQTT_USERNAME || haOpts.mqtt_username || merged.mqtt_username || '',
    password: process.env.MQTT_PASSWORD || haOpts.mqtt_password || merged.mqtt_password || '',
    ssl: process.env.MQTT_SSL === 'true' || !!haOpts.mqtt_ssl,
    topicPrefix: process.env.MQTT_TOPIC_PREFIX || haOpts.mqtt_topic_prefix || merged.mqtt_topic_prefix || 'xiaomi_s10',
    discoveryPrefix:
      process.env.MQTT_DISCOVERY_PREFIX || haOpts.mqtt_discovery_prefix || merged.mqtt_discovery_prefix || 'homeassistant',
  };

  if (!ip) {
    throw new Error('Missing robot IP (configure robot_ip in HA Add-on options, robot.md, or ROBOT_IP in .env)');
  }
  if (!/^[0-9a-fA-F]{32}$/.test(token)) {
    throw new Error('Missing or invalid 32-char hex robot token (configure robot_token in HA Add-on options, robot.md, or .env)');
  }

  return {
    ip,
    token: token.toLowerCase(),
    model,
    port,
    host,
    pollIntervalMs,
    dataDir,
    webhookUrl,
    mqtt,
    isHaAddon,
  };
}

module.exports = { loadConfig, ROOT_DIR };
