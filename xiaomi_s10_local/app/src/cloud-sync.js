// Xiaomi Cloud client for one-time or on-demand map blob syncing (Node 18+ built-in fetch + crypto)
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { loadConfig } = require('./config');
const { MiioClient } = require('./miio');
const { S10Robot } = require('./s10');
const { decodeAndParseMap, saveCachedMap } = require('./map-parser');

const REGIONS = ['de', 'us', 'ru', 'cn', 'sg', 'i2', 'tw'];

function generateAgent() {
  const letters = (len, min, max) =>
    Array.from({ length: len }, () => String.fromCharCode(min + Math.floor(Math.random() * (max - min + 1)))).join('');
  return `${letters(18, 97, 122)}-${letters(13, 65, 69)} APP/com.xiaomi.mihome APPV/10.5.201`;
}

function generateDeviceId() {
  return Array.from({ length: 6 }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join('');
}

// Pure-JS RC4 with 1024-byte keystream drop (used by Xiaomi Cloud API v2)
class RC4 {
  constructor(keyBuf) {
    this.s = new Uint8Array(256);
    for (let i = 0; i < 256; i++) this.s[i] = i;
    let j = 0;
    for (let i = 0; i < 256; i++) {
      j = (j + this.s[i] + keyBuf[i % keyBuf.length]) & 0xff;
      const tmp = this.s[i];
      this.s[i] = this.s[j];
      this.s[j] = tmp;
    }
    this.i = 0;
    this.j = 0;
    this.crypt(Buffer.alloc(1024));
  }

  crypt(buf) {
    const out = Buffer.alloc(buf.length);
    let { i, j } = this;
    const s = this.s;
    for (let k = 0; k < buf.length; k++) {
      i = (i + 1) & 0xff;
      j = (j + s[i]) & 0xff;
      const tmp = s[i];
      s[i] = s[j];
      s[j] = tmp;
      out[k] = buf[k] ^ s[(s[i] + s[j]) & 0xff];
    }
    this.i = i;
    this.j = j;
    return out;
  }
}

function generateNonce(millis = Date.now()) {
  const rand = crypto.randomBytes(8);
  const mins = Math.floor(millis / 60000);
  const ts = Buffer.alloc(4);
  ts.writeUInt32BE(mins >>> 0, 0);
  return Buffer.concat([rand, ts]).toString('base64');
}

function signedNonce(ssecurityB64, nonceB64) {
  const hash = crypto.createHash('sha256');
  hash.update(Buffer.from(ssecurityB64, 'base64'));
  hash.update(Buffer.from(nonceB64, 'base64'));
  return hash.digest('base64');
}

function generateEncSignature(apiPath, method, signedNonceB64, params) {
  const parts = [method.toUpperCase(), apiPath];
  for (const k of Object.keys(params)) {
    parts.push(`${k}=${params[k]}`);
  }
  parts.push(signedNonceB64);
  return crypto.createHash('sha1').update(parts.join('&'), 'utf8').digest('base64');
}

function generateEncParams(apiPath, method, signedNonceB64, nonceB64, rawParams, ssecurity) {
  const keyBuf = Buffer.from(signedNonceB64, 'base64');
  const params = { ...rawParams };
  params.rc4_hash__ = generateEncSignature(apiPath, method, signedNonceB64, params);
  const encrypted = {};
  for (const [k, v] of Object.entries(params)) {
    encrypted[k] = new RC4(keyBuf).crypt(Buffer.from(String(v), 'utf8')).toString('base64');
  }
  encrypted.signature = generateEncSignature(apiPath, method, signedNonceB64, encrypted);
  encrypted.ssecurity = ssecurity;
  encrypted._nonce = nonceB64;
  return encrypted;
}

function parseXiaomiJson(text) {
  const cleaned = String(text || '').replace(/^&&&START&&&/, '').trim();
  return JSON.parse(cleaned);
}

function extractSetCookies(res) {
  const map = {};
  const list =
    typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : (res.headers.get('set-cookie') || '').split(/,(?=[^;]+=[^;]+)/);
  for (const raw of list) {
    if (!raw) continue;
    const pair = raw.split(';')[0].trim();
    const eq = pair.indexOf('=');
    if (eq > 0) {
      const k = pair.slice(0, eq).trim();
      const v = pair.slice(eq + 1).trim();
      if (v && v !== 'EXPIRED') map[k] = v;
    }
  }
  return map;
}

class XiaomiCloudClient {
  constructor(session = null) {
    this.server = session?.server || 'de';
    this.userId = session?.userId || null;
    this.ssecurity = session?.ssecurity || null;
    this.serviceToken = session?.serviceToken || null;
    this.agent = session?.agent || generateAgent();
    this.deviceId = session?.clientDeviceId || generateDeviceId();

    // Persistent cookie jar for multi-step login, captcha, QR & 2FA
    this.cookies = {
      sdkVersion: 'accountsdk-18.8.15',
      deviceId: this.deviceId,
    };
    this.pending2FA = null;
    this.pendingCaptcha = null;
    this.pendingQr = null;
  }

  exportSession() {
    return {
      server: this.server,
      userId: this.userId,
      ssecurity: this.ssecurity,
      serviceToken: this.serviceToken,
      agent: this.agent,
      clientDeviceId: this.deviceId,
      savedAt: Date.now(),
    };
  }

  isAuthenticated() {
    return !!(this.userId && this.ssecurity && this.serviceToken);
  }

  _cookieHeader(extra = {}) {
    return Object.entries({ ...this.cookies, ...extra })
      .filter(([, v]) => v !== undefined && v !== null && v !== '')
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
  }

  async _fetchWithCookies(url, opts = {}, followRedirects = true, maxHops = 10) {
    let curUrl = url;
    let curOpts = { ...opts };

    for (let hop = 0; hop < maxHops; hop++) {
      const headers = {
        'User-Agent': this.agent,
        ...(curOpts.headers || {}),
        Cookie: this._cookieHeader(curOpts.extraCookies || {}),
      };
      const res = await fetch(curUrl, {
        method: curOpts.method || 'GET',
        headers,
        body: curOpts.body,
        redirect: 'manual',
      });
      Object.assign(this.cookies, extractSetCookies(res));

      if (followRedirects && [301, 302, 303, 307, 308].includes(res.status)) {
        const loc = res.headers.get('location');
        if (!loc) return { res, finalUrl: curUrl };
        curUrl = new URL(loc, curUrl).toString();
        curOpts = { method: 'GET', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } };
        continue;
      }
      return { res, finalUrl: curUrl };
    }
    throw new Error('Too many redirects during Xiaomi authentication');
  }

  async login(username, password, server = 'de') {
    this.server = server || 'de';
    this.cookies = {
      sdkVersion: 'accountsdk-18.8.15',
      deviceId: this.deviceId,
    };
    this.pending2FA = null;

    // Step 1: get _sign
    const { res: r1 } = await this._fetchWithCookies(
      'https://account.xiaomi.com/pass/serviceLogin?sid=xiaomiio&_json=true',
      {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        extraCookies: { userId: username },
      }
    );
    const step1 = parseXiaomiJson(await r1.text());

    if (step1.ssecurity && step1.location) {
      this.userId = String(step1.userId);
      this.ssecurity = step1.ssecurity;
      return this._finishSts(step1.location);
    }

    const sign = step1._sign || '';

    // Step 2: submit credentials
    const hash = crypto.createHash('md5').update(password, 'utf8').digest('hex').toUpperCase();
    const qs = new URLSearchParams({
      sid: 'xiaomiio',
      hash,
      callback: 'https://sts.api.io.mi.com/sts',
      qs: '%3Fsid%3Dxiaomiio%26_json%3Dtrue',
      user: username,
      _sign: sign,
      _json: 'true',
    });

    const { res: r2 } = await this._fetchWithCookies(
      `https://account.xiaomi.com/pass/serviceLoginAuth2?${qs.toString()}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      },
      false
    );
    const step2 = parseXiaomiJson(await r2.text());

    if (step2.ssecurity && String(step2.ssecurity).length > 4 && step2.location) {
      this.userId = String(step2.userId);
      this.ssecurity = step2.ssecurity;
      return this._finishSts(step2.location);
    }

    if (step2.notificationUrl) {
      return this.start2FA(step2.notificationUrl);
    }

    if (step2.captchaUrl) {
      let captchaUrl = step2.captchaUrl;
      if (captchaUrl.startsWith('/')) {
        captchaUrl = 'https://account.xiaomi.com' + captchaUrl;
      }
      const { res: capRes } = await this._fetchWithCookies(captchaUrl, { method: 'GET' });
      const capBuf = Buffer.from(await capRes.arrayBuffer());
      const mime = capRes.headers.get('content-type') || 'image/jpeg';
      this.pendingCaptcha = { username, password, sign };
      return {
        ok: false,
        requiresCaptcha: true,
        captchaDataUrl: `data:${mime};base64,${capBuf.toString('base64')}`,
        message: 'Enter the characters shown in the Xiaomi CAPTCHA image below.',
      };
    }

    return {
      ok: false,
      message: step2.desc || `Login failed (code ${step2.code ?? 'unknown'})`,
    };
  }

  async submitCaptcha(captCode) {
    if (!this.pendingCaptcha) {
      return { ok: false, message: 'CAPTCHA session expired. Please sign in again.' };
    }
    const { username, password, sign } = this.pendingCaptcha;
    const hash = crypto.createHash('md5').update(password, 'utf8').digest('hex').toUpperCase();
    const qs = new URLSearchParams({
      sid: 'xiaomiio',
      hash,
      callback: 'https://sts.api.io.mi.com/sts',
      qs: '%3Fsid%3Dxiaomiio%26_json%3Dtrue',
      user: username,
      _sign: sign,
      _json: 'true',
      captCode: String(captCode || '').trim(),
    });

    const { res: r2 } = await this._fetchWithCookies(
      `https://account.xiaomi.com/pass/serviceLoginAuth2?${qs.toString()}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      },
      false
    );
    const step2 = parseXiaomiJson(await r2.text());

    if (step2.code === 87001 || step2.captchaUrl) {
      let captchaUrl = step2.captchaUrl || '';
      let captchaDataUrl = null;
      if (captchaUrl) {
        if (captchaUrl.startsWith('/')) captchaUrl = 'https://account.xiaomi.com' + captchaUrl;
        const { res: capRes } = await this._fetchWithCookies(captchaUrl, { method: 'GET' });
        const capBuf = Buffer.from(await capRes.arrayBuffer());
        const mime = capRes.headers.get('content-type') || 'image/jpeg';
        captchaDataUrl = `data:${mime};base64,${capBuf.toString('base64')}`;
      }
      return {
        ok: false,
        requiresCaptcha: true,
        captchaDataUrl,
        message: 'Incorrect CAPTCHA code. Please try again.',
      };
    }

    this.pendingCaptcha = null;

    if (step2.ssecurity && String(step2.ssecurity).length > 4 && step2.location) {
      this.userId = String(step2.userId);
      this.ssecurity = step2.ssecurity;
      return this._finishSts(step2.location);
    }

    if (step2.notificationUrl) {
      return this.start2FA(step2.notificationUrl);
    }

    return {
      ok: false,
      message: step2.desc || `Login failed (code ${step2.code ?? 'unknown'})`,
    };
  }

  // Official Xiaomi QR Code Login (no password, no CAPTCHA)
  async startQrLogin(server = 'de') {
    this.server = server || 'de';
    this.cookies = {
      sdkVersion: 'accountsdk-18.8.15',
      deviceId: this.deviceId,
    };
    this.pendingQr = null;

    const qs = new URLSearchParams({
      _qrsize: '360',
      qs: '%3Fsid%3Dxiaomiio%26_json%3Dtrue',
      callback: 'https://sts.api.io.mi.com/sts',
      _hasLogo: 'false',
      sid: 'xiaomiio',
      serviceParam: '',
      _locale: 'en_GB',
      _dc: String(Date.now()),
    });

    const { res } = await this._fetchWithCookies(
      `https://account.xiaomi.com/longPolling/loginUrl?${qs.toString()}`,
      { method: 'GET' }
    );
    if (res.status !== 200) {
      throw new Error(`Xiaomi QR loginUrl returned HTTP ${res.status}`);
    }
    const data = parseXiaomiJson(await res.text());
    if (!data.qr || !data.lp) {
      throw new Error(`Unexpected QR login response: ${JSON.stringify(data).slice(0, 200)}`);
    }

    const { res: imgRes } = await this._fetchWithCookies(data.qr, { method: 'GET' });
    if (imgRes.status !== 200) {
      throw new Error(`Failed to fetch Xiaomi QR image (HTTP ${imgRes.status})`);
    }
    const imgBuf = Buffer.from(await imgRes.arrayBuffer());
    const mime = imgRes.headers.get('content-type') || 'image/png';
    const qrDataUrl = `data:${mime};base64,${imgBuf.toString('base64')}`;

    this.pendingQr = {
      lpUrl: data.lp,
      loginUrl: data.loginUrl || null,
      expiresAt: Date.now() + (Number(data.timeout) || 300) * 1000,
    };

    return {
      ok: true,
      qrDataUrl,
      loginUrl: data.loginUrl || null,
      timeoutSec: Number(data.timeout) || 300,
    };
  }

  async pollQrLogin(waitMs = 8000) {
    if (!this.pendingQr) {
      return { status: 'expired', message: 'QR session not found. Generate a new QR code.' };
    }
    if (Date.now() > this.pendingQr.expiresAt) {
      this.pendingQr = null;
      return { status: 'expired', message: 'QR code expired. Generate a new QR code.' };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), waitMs);
    try {
      const res = await fetch(this.pendingQr.lpUrl, {
        method: 'GET',
        headers: {
          'User-Agent': this.agent,
          Cookie: this._cookieHeader(),
        },
        signal: controller.signal,
      });
      clearTimeout(timer);
      Object.assign(this.cookies, extractSetCookies(res));

      if (res.status !== 200) {
        return { status: 'pending' };
      }

      const data = parseXiaomiJson(await res.text());
      if (!data.ssecurity || !data.location) {
        return { status: 'pending' };
      }

      this.userId = String(data.userId);
      this.ssecurity = data.ssecurity;
      this.pendingQr = null;

      const stsRes = await this._finishSts(data.location);
      if (!stsRes.ok) {
        return { status: 'error', message: stsRes.message };
      }
      return { status: 'done', session: stsRes.session };
    } catch (err) {
      clearTimeout(timer);
      if (err.name === 'AbortError') {
        return { status: 'pending' };
      }
      return { status: 'pending' };
    }
  }

  async start2FA(notificationUrl) {
    // 1) Open notificationUrl (authStart) to populate identity_session & ick cookies
    await this._fetchWithCookies(notificationUrl, {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    });

    const parsedNotif = new URL(notificationUrl);
    const context = parsedNotif.searchParams.get('context');
    if (!context) {
      return {
        ok: false,
        requires2FA: true,
        notificationUrl,
        message: 'Xiaomi requested 2FA but no context token was found in notificationUrl.',
      };
    }

    // 2) Fetch identity options (email vs phone)
    const listQs = new URLSearchParams({
      sid: 'xiaomiio',
      context,
      _locale: 'en_US',
    });
    const { res: listRes } = await this._fetchWithCookies(
      `https://account.xiaomi.com/identity/list?${listQs.toString()}`,
      { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }
    );
    let options = [];
    try {
      const listJson = parseXiaomiJson(await listRes.text());
      if (Array.isArray(listJson.options)) options = listJson.options;
    } catch (_) {}

    // Prefer email (flag 8) if available, otherwise phone (flag 4)
    // Xiaomi options: 8 = email, 4 = phone
    let method = 'email';
    if (options.length > 0 && !options.includes(8) && options.includes(4)) {
      method = 'phone';
    }

    this.pending2FA = { context, notificationUrl, method };

    // 3) Trigger Xiaomi to send the 6-digit ticket on THIS session
    const sendRes = await this.resend2FACode(method);
    if (!sendRes.ok && method === 'email') {
      // Try phone fallback automatically if email ticket failed
      this.pending2FA.method = 'phone';
      const phoneRes = await this.resend2FACode('phone');
      if (phoneRes.ok) {
        return {
          ok: false,
          requires2FA: true,
          method: 'phone',
          message: 'A 6-digit verification code was sent to your phone (SMS). Enter it below.',
        };
      }
    }

    return {
      ok: false,
      requires2FA: true,
      method: this.pending2FA.method,
      notificationUrl,
      message:
        this.pending2FA.method === 'phone'
          ? 'A 6-digit verification code was sent via SMS. Enter it below.'
          : 'A 6-digit verification code was sent to your Xiaomi account email. Enter it below.',
    };
  }

  async resend2FACode(methodOverride = null) {
    if (!this.pending2FA) {
      return { ok: false, message: 'No active 2FA session. Start login again.' };
    }
    const method = methodOverride || this.pending2FA.method || 'email';
    this.pending2FA.method = method;

    const endpoint =
      method === 'phone'
        ? 'https://account.xiaomi.com/identity/auth/sendPhoneTicket'
        : 'https://account.xiaomi.com/identity/auth/sendEmailTicket';

    const sendParams = new URLSearchParams({
      _dc: String(Date.now()),
      sid: 'xiaomiio',
      context: this.pending2FA.context,
      mask: '0',
      _locale: 'en_US',
    });
    const sendBody = new URLSearchParams({
      retry: '0',
      icode: '',
      _json: 'true',
      ick: this.cookies.ick || '',
    });

    const { res } = await this._fetchWithCookies(
      `${endpoint}?${sendParams.toString()}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: sendBody.toString(),
      }
    );

    let jr = {};
    try {
      jr = parseXiaomiJson(await res.text());
    } catch (_) {}

    if (res.status === 200 && (jr.code === 0 || jr.code === undefined)) {
      return { ok: true, method };
    }
    return { ok: false, method, message: jr.tips || jr.desc || `Failed to send ${method} code (code ${jr.code})` };
  }

  async verify2FA(code) {
    if (!this.pending2FA) {
      return { ok: false, message: '2FA session expired. Please sign in again.' };
    }
    const cleanCode = String(code || '').trim();
    if (!cleanCode) {
      return { ok: false, message: 'Please enter the verification code.' };
    }

    const { context, method } = this.pending2FA;
    const isPhone = method === 'phone';
    const flag = isPhone ? '4' : '8';
    const endpoint = isPhone
      ? 'https://account.xiaomi.com/identity/auth/verifyPhone'
      : 'https://account.xiaomi.com/identity/auth/verifyEmail';

    const verifyParams = new URLSearchParams({
      _flag: flag,
      _json: 'true',
      sid: 'xiaomiio',
      context,
      mask: '0',
      _locale: 'en_US',
    });
    const verifyBody = new URLSearchParams({
      _flag: flag,
      ticket: cleanCode,
      trust: 'false',
      _json: 'true',
      ick: this.cookies.ick || '',
    });

    const { res } = await this._fetchWithCookies(
      `${endpoint}?${verifyParams.toString()}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: verifyBody.toString(),
      },
      false
    );

    const bodyText = await res.text();
    if (res.status !== 200) {
      return { ok: false, message: `2FA verification HTTP ${res.status}` };
    }

    let finishLoc = null;
    try {
      const jr = parseXiaomiJson(bodyText);
      if (jr.code && jr.code !== 0) {
        return { ok: false, message: jr.tips || jr.desc || `Invalid 2FA code (code ${jr.code})` };
      }
      finishLoc = jr.location || null;
    } catch (_) {
      finishLoc = res.headers.get('location');
      if (!finishLoc && bodyText) {
        const m = bodyText.match(/https:\/\/account\.xiaomi\.com\/identity\/result\/check\?[^"'\s]+/);
        if (m) finishLoc = m[0];
      }
    }

    // Fallback: directly call identity/result/check with existing session cookies
    if (!finishLoc) {
      const checkQs = new URLSearchParams({ sid: 'xiaomiio', context, _locale: 'en_US' });
      const { res: r0 } = await this._fetchWithCookies(
        `https://account.xiaomi.com/identity/result/check?${checkQs.toString()}`,
        { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } },
        false
      );
      if ((r0.status === 301 || r0.status === 302) && r0.headers.get('location')) {
        finishLoc = r0.headers.get('location');
      }
    }

    if (!finishLoc) {
      return { ok: false, message: 'Verification succeeded but could not locate finish URL. Check code and retry.' };
    }

    // Hop 1: identity/result/check -> Auth2/end
    let endUrl = finishLoc;
    if (finishLoc.includes('identity/result/check')) {
      const { res: rCheck } = await this._fetchWithCookies(
        finishLoc,
        { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } },
        false
      );
      endUrl = rCheck.headers.get('location');
    }
    if (!endUrl) {
      return { ok: false, message: 'Could not find Auth2/end redirect URL after 2FA.' };
    }

    // Hop 2: Auth2/end WITHOUT redirects to capture extension-pragma header (contains ssecurity)
    let { res: rEnd } = await this._fetchWithCookies(
      endUrl,
      { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } },
      false
    );
    let endText = await rEnd.text();

    // Some Xiaomi servers return 200 "Xiaomi Account - Tips" first, then 302 on second call
    if (rEnd.status === 200 && endText.includes('Xiaomi Account - Tips')) {
      const second = await this._fetchWithCookies(
        endUrl,
        { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } },
        false
      );
      rEnd = second.res;
      endText = await rEnd.text();
    }

    const extPrag = rEnd.headers.get('extension-pragma');
    if (extPrag) {
      try {
        const ep = JSON.parse(extPrag);
        if (ep.ssecurity) this.ssecurity = ep.ssecurity;
      } catch (_) {}
    }

    if (!this.ssecurity) {
      return { ok: false, message: 'Missing ssecurity in Xiaomi Auth2/end response.' };
    }

    // Hop 3: Find STS redirect URL and complete login
    let stsUrl = rEnd.headers.get('location');
    if (!stsUrl && endText) {
      const m = endText.match(/https:\/\/sts\.api\.io\.mi\.com\/sts[^"'\s<]+/);
      if (m) stsUrl = m[0];
    }
    if (!stsUrl) {
      return { ok: false, message: 'Auth2/end did not provide STS redirect URL.' };
    }

    this.pending2FA = null;
    return this._finishSts(stsUrl);
  }

  async _finishSts(stsUrl) {
    const { res } = await this._fetchWithCookies(
      stsUrl,
      { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } },
      true
    );
    if (res.status !== 200) {
      return { ok: false, message: `Xiaomi STS failed with HTTP ${res.status}` };
    }
    if (!this.cookies.serviceToken) {
      return { ok: false, message: 'Did not receive serviceToken cookie from Xiaomi STS.' };
    }
    this.serviceToken = this.cookies.serviceToken;
    if (!this.userId && this.cookies.userId) {
      this.userId = String(this.cookies.userId);
    }
    return { ok: true, session: this.exportSession() };
  }

  apiHost() {
    return this.server === 'cn'
      ? 'https://api.io.mi.com/app'
      : `https://${this.server}.api.io.mi.com/app`;
  }

  async callEncryptedApi(apiPath, dataObj) {
    if (!this.isAuthenticated()) {
      throw new Error('Xiaomi Cloud client is not authenticated');
    }
    const nonce = generateNonce();
    const sNonce = signedNonce(this.ssecurity, nonce);
    const encParams = generateEncParams(
      apiPath,
      'POST',
      sNonce,
      nonce,
      { data: JSON.stringify(dataObj) },
      this.ssecurity
    );

    const qs = new URLSearchParams(encParams);
    const cookieStr = [
      `userId=${this.userId}`,
      `yetAnotherServiceToken=${this.serviceToken}`,
      `serviceToken=${this.serviceToken}`,
      `locale=en_GB`,
      `timezone=GMT+02:00`,
      `is_daylight=1`,
      `dst_offset=3600000`,
      `channel=MI_APP_STORE`,
    ].join('; ');

    const res = await fetch(`${this.apiHost()}${apiPath}?${qs.toString()}`, {
      method: 'POST',
      headers: {
        'Accept-Encoding': 'identity',
        'User-Agent': this.agent,
        'Content-Type': 'application/x-www-form-urlencoded',
        'x-xiaomi-protocal-flag-cli': 'PROTOCAL-HTTP2',
        'MIOT-ENCRYPT-ALGORITHM': 'ENCRYPT-RC4',
        Cookie: cookieStr,
      },
    });

    const respText = await res.text();
    if (!res.ok) {
      throw new Error(`Xiaomi Cloud HTTP ${res.status}: ${respText.slice(0, 200)}`);
    }

    const decBuf = new RC4(Buffer.from(sNonce, 'base64')).crypt(Buffer.from(respText.trim(), 'base64'));
    const parsed = JSON.parse(decBuf.toString('utf8'));
    if (parsed.code !== 0) {
      throw new Error(`Xiaomi Cloud API error ${parsed.code}: ${parsed.message || JSON.stringify(parsed)}`);
    }
    return parsed.result;
  }

  async getInterimFileUrl(did, objName) {
    const result = await this.callEncryptedApi('/v2/home/get_interim_file_url_pro', {
      did: String(did),
      obj_name: objName,
    });
    if (!result || !result.url) {
      throw new Error(`No download URL returned for ${objName}`);
    }
    return result.url;
  }

  async downloadMapBlob(did, objName) {
    const url = await this.getInterimFileUrl(did, objName);
    const res = await fetch(url);
    if (!res.ok) {
      throw new Error(`Failed downloading map blob (${res.status}) from FDS`);
    }
    return Buffer.from(await res.arrayBuffer());
  }
}

// Session file persistence (inside data/, gitignored)
function getSessionPath(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  return path.join(dataDir, 'cloud-session.json');
}

function loadCloudSession(dataDir) {
  const p = getSessionPath(dataDir);
  if (!fs.existsSync(p)) return null;
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (_) {
    return null;
  }
}

function saveCloudSession(dataDir, session) {
  const p = getSessionPath(dataDir);
  fs.writeFileSync(p, JSON.stringify(session, null, 2), { encoding: 'utf8', mode: 0o600 });
  try {
    fs.chmodSync(p, 0o600);
  } catch (_) {}
  return p;
}

function clearCloudSession(dataDir) {
  const p = getSessionPath(dataDir);
  if (fs.existsSync(p)) fs.unlinkSync(p);
}

async function syncMapsFromCloud({ robot, dataDir, cloudClient, mapIds = null }) {
  const cryptoParams = await robot.getMapCryptoParams();
  const maps = await robot.getMapList();
  const targetMaps = mapIds ? maps.filter((m) => mapIds.includes(Number(m.id))) : maps;

  if (targetMaps.length === 0) {
    const state = await robot.getState();
    if (state.map?.curMapId) {
      targetMaps.push({ id: state.map.curMapId, name: 'Active Map', cur: true });
    }
  }

  const synced = [];
  const errors = [];

  for (const m of targetMaps) {
    const mapId = Number(m.id);
    try {
      try {
        await robot.requestMapUpload(mapId);
        await new Promise((r) => setTimeout(r, 1200));
      } catch (_) {}

      const candidates = [
        `${cryptoParams.ownerId}/${cryptoParams.deviceId}/${mapId}`,
        `${cryptoParams.ownerId}/${cryptoParams.deviceId}/0`,
      ];

      let rawBuf = null;
      let lastErr = null;
      for (const objName of candidates) {
        try {
          rawBuf = await cloudClient.downloadMapBlob(cryptoParams.deviceId, objName);
          if (rawBuf && rawBuf.length > 0) break;
        } catch (err) {
          lastErr = err;
        }
      }

      if (!rawBuf) {
        throw lastErr || new Error(`Could not download map ${mapId}`);
      }

      const parsed = decodeAndParseMap(rawBuf, cryptoParams);
      // Only use LAN room names as fallback when Protobuf room name is missing or generic
      try {
        const lanRooms = await robot.getRoomList(mapId);
        if (lanRooms.rooms?.length) {
          for (const lr of lanRooms.rooms) {
            const match = parsed.rooms.find((r) => r.id === Number(lr.id));
            const isGeneric = !match?.name || /^Room \d+$/i.test(match.name);
            if (match && isGeneric && lr.name) match.name = lr.name;
          }
        }
      } catch (_) {}

      const savedPath = saveCachedMap(dataDir, mapId, parsed, rawBuf);
      synced.push({
        mapId,
        name: m.name || `Map ${mapId}`,
        sizeX: parsed.head.sizeX,
        sizeY: parsed.head.sizeY,
        rooms: parsed.rooms.length,
        savedPath,
      });
    } catch (err) {
      errors.push({ mapId, name: m.name, error: err.message });
    }
  }

  return { synced, errors };
}

// Interactive CLI entry point: `npm run sync-map`
async function runCli() {
  const cfg = loadConfig();
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ask = (q) => new Promise((resolve) => rl.question(q, (ans) => resolve(ans.trim())));

  try {
    console.log('=== Xiaomi S10 One-Time Cloud Map Sync ===');
    console.log(`Robot: ${cfg.model} @ ${cfg.ip}`);
    console.log('Downloads & decrypts your saved maps locally to data/maps/ so the app runs 100% over LAN.\n');

    let session = loadCloudSession(cfg.dataDir);
    let client = session ? new XiaomiCloudClient(session) : null;

    if (client && client.isAuthenticated()) {
      const reuse = await ask(
        `Found saved cloud session (server=${session.server}, uid=${session.userId}). Reuse it? [Y/n]: `
      );
      if (reuse.toLowerCase() === 'n') client = null;
    }

    if (!client) {
      const server = (await ask(`Xiaomi Cloud region (${REGIONS.join('/')}) [de]: `)) || 'de';
      const user = process.env.MI_USER || (await ask('Xiaomi account email / phone / ID: '));
      const pass = process.env.MI_PASS || (await ask('Xiaomi account password: '));

      client = new XiaomiCloudClient();
      console.log(`\nLogging into Xiaomi Cloud (${server})...`);
      let loginRes = await client.login(user, pass, server);

      if (!loginRes.ok && loginRes.requires2FA) {
        console.log(`\n${loginRes.message}`);
        const code = await ask('Enter 6-digit 2FA verification code: ');
        loginRes = await client.verify2FA(code);
      }

      if (!loginRes.ok) {
        console.error('\nLogin failed:', loginRes.message);
        process.exit(1);
      }

      const saveAns = await ask('Save cloud session token for optional Web UI re-sync? [y/N]: ');
      if (saveAns.toLowerCase() === 'y') {
        saveCloudSession(cfg.dataDir, loginRes.session);
        console.log('Saved session to data/cloud-session.json (gitignored).');
      } else {
        console.log('Not saving credentials — one-time sync only.');
      }
    }

    console.log('\nConnecting to S10 over LAN to read crypto keys & map list...');
    const miio = new MiioClient({ ip: cfg.ip, token: cfg.token, timeoutMs: 4000, retries: 2 });
    const robot = new S10Robot(miio);
    const result = await syncMapsFromCloud({ robot, dataDir: cfg.dataDir, cloudClient: client });

    console.log('\nSync complete!');
    for (const s of result.synced) {
      console.log(`  [OK] ${s.name} (id=${s.mapId}): ${s.sizeX}x${s.sizeY}, ${s.rooms} room(s) -> ${s.savedPath}`);
    }
    for (const e of result.errors) {
      console.log(`  [ERR] ${e.name || e.mapId}: ${e.error}`);
    }
  } finally {
    rl.close();
  }
}

if (require.main === module) {
  runCli().catch((err) => {
    console.error('Sync failed:', err.message);
    process.exit(1);
  });
}

module.exports = {
  RC4,
  XiaomiCloudClient,
  REGIONS,
  loadCloudSession,
  saveCloudSession,
  clearCloudSession,
  syncMapsFromCloud,
};
