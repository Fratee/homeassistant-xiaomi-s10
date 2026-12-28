const crypto = require('crypto');
const dgram = require('dgram');

const MIIO_PORT = 54321;
const HELLO_PACKET = Buffer.from(
  '21310020ffffffffffffffffffffffffffffffffffffffffffffffffffffffff',
  'hex'
);

function md5(buf) {
  return crypto.createHash('md5').update(buf).digest();
}

class MiioClient {
  constructor({ ip, token, timeoutMs = 4000, retries = 2 }) {
    this.ip = ip;
    this.tokenHex = token.toLowerCase();
    this.token = Buffer.from(this.tokenHex, 'hex');
    if (this.token.length !== 16) {
      throw new Error('MiIO token must be 32 hex characters (16 bytes)');
    }
    this.key = md5(this.token);
    this.iv = md5(Buffer.concat([this.key, this.token]));
    this.timeoutMs = timeoutMs;
    this.retries = retries;

    this.deviceId = null;
    this.stamp = null;
    this.stampTimeMs = 0;
    this.reqId = Math.floor(Math.random() * 1000) + 1;
    this._queue = Promise.resolve();
  }

  _nextId() {
    this.reqId = (this.reqId % 60000) + 1;
    return this.reqId;
  }

  _currentStamp() {
    if (this.stamp === null) return 0;
    const elapsedSec = Math.floor((Date.now() - this.stampTimeMs) / 1000);
    return (this.stamp + elapsedSec) >>> 0;
  }

  _encrypt(plaintextBuf) {
    const cipher = crypto.createCipheriv('aes-128-cbc', this.key, this.iv);
    return Buffer.concat([cipher.update(plaintextBuf), cipher.final()]);
  }

  _decrypt(ciphertextBuf) {
    const decipher = crypto.createDecipheriv('aes-128-cbc', this.key, this.iv);
    return Buffer.concat([decipher.update(ciphertextBuf), decipher.final()]);
  }

  _buildPacket(payloadObj) {
    const jsonBuf = Buffer.from(JSON.stringify(payloadObj), 'utf8');
    const encrypted = this._encrypt(jsonBuf);
    const totalLen = 32 + encrypted.length;

    const header = Buffer.alloc(32);
    header.writeUInt16BE(0x2131, 0);
    header.writeUInt16BE(totalLen, 2);
    header.writeUInt32BE(0, 4);
    header.writeUInt32BE(this.deviceId >>> 0, 8);
    header.writeUInt32BE(this._currentStamp(), 12);

    const checksum = md5(Buffer.concat([header.subarray(0, 16), this.token, encrypted]));
    checksum.copy(header, 16);

    return Buffer.concat([header, encrypted]);
  }

  _sendRaw(packet, timeoutMs = this.timeoutMs) {
    return new Promise((resolve, reject) => {
      const socket = dgram.createSocket('udp4');
      let settled = false;

      const finish = (err, res) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          socket.close();
        } catch (_) {
          // ignore close errors
        }
        if (err) reject(err);
        else resolve(res);
      };

      const timer = setTimeout(() => {
        finish(new Error(`MiIO UDP timeout (${timeoutMs}ms) talking to ${this.ip}:${MIIO_PORT}`));
      }, timeoutMs);

      socket.on('error', (err) => finish(err));
      socket.on('message', (msg) => {
        if (msg.length < 32 || msg.readUInt16BE(0) !== 0x2131) return;
        finish(null, msg);
      });

      socket.send(packet, MIIO_PORT, this.ip, (err) => {
        if (err) finish(err);
      });
    });
  }

  async _handshakeUnlocked() {
    const resp = await this._sendRaw(HELLO_PACKET);
    this.deviceId = resp.readUInt32BE(8);
    this.stamp = resp.readUInt32BE(12);
    this.stampTimeMs = Date.now();
    return { deviceId: this.deviceId, stamp: this.stamp };
  }

  async _callUnlocked(method, params = []) {
    let lastErr;
    for (let attempt = 0; attempt <= this.retries; attempt++) {
      try {
        if (this.deviceId === null || Date.now() - this.stampTimeMs > 120000 || attempt > 0) {
          await this._handshakeUnlocked();
        }
        const id = this._nextId();
        const packet = this._buildPacket({ id, method, params });
        const resp = await this._sendRaw(packet);

        this.deviceId = resp.readUInt32BE(8);
        this.stamp = resp.readUInt32BE(12);
        this.stampTimeMs = Date.now();

        const encryptedPayload = resp.subarray(32);
        if (encryptedPayload.length === 0) {
          throw new Error('Empty response payload from robot (check token)');
        }

        const decrypted = this._decrypt(encryptedPayload);
        // Strip trailing null bytes that Xiaomi firmware appends
        let str = decrypted.toString('utf8').replace(/\0+$/g, '').trim();
        const parsed = JSON.parse(str);

        if (parsed.error) {
          const err = new Error(
            `MiIO error ${parsed.error.code}: ${parsed.error.message || JSON.stringify(parsed.error)}`
          );
          err.code = parsed.error.code;
          throw err;
        }
        return parsed.result;
      } catch (err) {
        lastErr = err;
        // Don't retry protocol-level application errors returned by the device
        if (typeof err.code === 'number') throw err;
        this.stamp = null;
      }
    }
    throw lastErr;
  }

  call(method, params = []) {
    const run = this._queue.then(() => this._callUnlocked(method, params));
    this._queue = run.catch(() => {});
    return run;
  }

  handshake() {
    const run = this._queue.then(() => this._handshakeUnlocked());
    this._queue = run.catch(() => {});
    return run;
  }

  async getProperties(props, chunkSize = 10) {
    if (this.deviceId === null) await this.handshake();
    const did = String(this.deviceId);
    const results = [];
    for (let i = 0; i < props.length; i += chunkSize) {
      const batch = props.slice(i, i + chunkSize).map((p) => ({
        did,
        siid: p.siid,
        piid: p.piid,
      }));
      const res = await this.call('get_properties', batch);
      if (Array.isArray(res)) results.push(...res);
    }
    return results;
  }

  async setProperties(props) {
    if (this.deviceId === null) await this.handshake();
    const did = String(this.deviceId);
    const params = props.map((p) => ({
      did,
      siid: p.siid,
      piid: p.piid,
      value: p.value,
    }));
    return this.call('set_properties', params);
  }

  async action(siid, aiid, inArgs = []) {
    if (this.deviceId === null) await this.handshake();
    const did = String(this.deviceId);
    return this.call('action', {
      did,
      siid,
      aiid,
      in: inArgs,
    });
  }
}

module.exports = { MiioClient };
