const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { sanitizeMapId, loadCachedMap, saveCachedMap } = require('../src/map-parser');
const { validateWebhookUrl } = require('../src/store');
const { redactSecrets, isAllowedIngressClient } = require('../src/server');

// 1. Path traversal protection on mapId
for (const bad of ['../cloud-session', '../../data/options', 'a/b', 'a\\b', '..\\secret', 'id.json', '', ' ', '../']) {
  assert.strictEqual(sanitizeMapId(bad), null, `Expected sanitizeMapId to reject: ${JSON.stringify(bad)}`);
}
for (const good of ['1760890149', 'imported', 'floor_1-main']) {
  assert.strictEqual(sanitizeMapId(good), good, `Expected sanitizeMapId to accept: ${good}`);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 's10-sec-test-'));
try {
  fs.writeFileSync(path.join(tmpDir, 'cloud-session.json'), JSON.stringify({ ssecurity: 'SECRET' }));
  assert.strictEqual(loadCachedMap(tmpDir, '../cloud-session'), null, 'Must not read parent directory file');
  assert.throws(() => saveCachedMap(tmpDir, '../evil', { head: {} }), /Invalid mapId/);
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

// 2. Webhook URL SSRF protection
assert.strictEqual(validateWebhookUrl(''), '');
assert.strictEqual(
  validateWebhookUrl('http://homeassistant.local:8123/api/webhook/s10'),
  'http://homeassistant.local:8123/api/webhook/s10'
);
assert.strictEqual(
  validateWebhookUrl('https://my-ha.example.com/api/webhook/abc'),
  'https://my-ha.example.com/api/webhook/abc'
);
for (const badUrl of [
  'file:///etc/passwd',
  'javascript:alert(1)',
  'http://supervisor/core/api',
  'http://hassio/homeassistant/api',
  'http://169.254.169.254/latest/meta-data/',
  'http://0.0.0.0:3000/',
  'not-a-url',
]) {
  assert.throws(() => validateWebhookUrl(badUrl), `Expected validateWebhookUrl to reject: ${badUrl}`);
}

// 3. Secret redaction in raw inspector responses
const redacted = redactSecrets({
  model: 'ijai.vacuum.v17',
  fw_ver: '4.3.9_0040',
  token: '0123456789abcdef0123456789abcdef',
  nested: { ssecurity: 'abc', serviceToken: 'xyz', ok: true },
});
assert.strictEqual(redacted.model, 'ijai.vacuum.v17');
assert.strictEqual(redacted.token, '[REDACTED]');
assert.strictEqual(redacted.nested.ssecurity, '[REDACTED]');
assert.strictEqual(redacted.nested.serviceToken, '[REDACTED]');
assert.strictEqual(redacted.nested.ok, true);

// 4. HA Ingress client IP enforcement
assert.strictEqual(isAllowedIngressClient({ socket: { remoteAddress: '172.30.32.2' } }), true);
assert.strictEqual(isAllowedIngressClient({ socket: { remoteAddress: '::ffff:172.30.32.2' } }), true);
assert.strictEqual(isAllowedIngressClient({ socket: { remoteAddress: '127.0.0.1' } }), true);
assert.strictEqual(isAllowedIngressClient({ socket: { remoteAddress: '::1' } }), true);
assert.strictEqual(isAllowedIngressClient({ socket: { remoteAddress: '192.168.1.50' } }), false);
assert.strictEqual(isAllowedIngressClient({ socket: { remoteAddress: '::ffff:192.168.1.50' } }), false);
assert.strictEqual(isAllowedIngressClient({ socket: { remoteAddress: '10.0.0.12' } }), false);

console.log('ALL SECURITY TESTS PASSED!');
