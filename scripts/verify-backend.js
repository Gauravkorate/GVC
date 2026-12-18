'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { WebSocket } = require('ws');
const { createAppServer } = require('../server/index');
const { loadConfig } = require('../server/config');

function createCookieJar() {
  const cookies = new Map();
  return {
    ingest(res) {
      const setCookies = typeof res.headers.getSetCookie === 'function'
        ? res.headers.getSetCookie()
        : (res.headers.get('set-cookie') ? [res.headers.get('set-cookie')] : []);
      for (const raw of setCookies) {
        const pair = raw.split(';')[0];
        const eq = pair.indexOf('=');
        if (eq > 0) {
          cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
        }
      }
    },
    header() {
      return [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
    },
    get(name) {
      return cookies.get(name) || '';
    }
  };
}

async function apiJson(baseUrl, pathname, options = {}, jar = null) {
  const headers = { ...(options.headers || {}) };
  if (jar) {
    const cookieStr = jar.header();
    if (cookieStr && !headers.Cookie) headers.Cookie = cookieStr;
    const method = (options.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD' && !('X-CSRF-Token' in headers)) {
      const csrf = jar.get('lumicall_csrf');
      if (csrf) headers['X-CSRF-Token'] = csrf;
    }
  }
  const res = await fetch(`${baseUrl}${pathname}`, { ...options, headers });
  if (jar) jar.ingest(res);
  const data = await res.json().catch(() => ({}));
  return { res, data };
}

class WsClient {
  constructor(url, cookie, extraHeaders = {}) {
    this.ws = new WebSocket(url, {
      headers: {
        ...(cookie ? { Cookie: cookie } : {}),
        ...extraHeaders
      }
    });
    this.queue = [];
    this.waiters = [];
    this.closed = new Promise((resolve) => {
      this.ws.on('close', (code, reason) => {
        resolve({ code, reason: reason.toString() });
      });
    });
    this.ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8'));
      if (this.waiters.length > 0) {
        const idx = this.waiters.findIndex((w) => w.predicate(msg));
        if (idx !== -1) {
          const [waiter] = this.waiters.splice(idx, 1);
          waiter.resolve(msg);
          return;
        }
      }
      this.queue.push(msg);
    });
  }

  waitFor(predicate, timeoutMs = 4000) {
    const existingIdx = this.queue.findIndex(predicate);
    if (existingIdx !== -1) {
      const [msg] = this.queue.splice(existingIdx, 1);
      return Promise.resolve(msg);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.indexOf(waiter);
        if (idx !== -1) this.waiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for WebSocket message. Queue: ${JSON.stringify(this.queue)}`));
      }, timeoutMs);
      const waiter = {
        predicate,
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        }
      };
      this.waiters.push(waiter);
    });
  }

  send(payload) {
    this.ws.send(JSON.stringify(payload));
  }

  close() {
    this.ws.close();
  }
}

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumicall-test-'));
  const dbPath = path.join(tmpDir, 'test.db');

  const appInstance = createAppServer({
    port: 0,
    nodeEnv: 'test',
    sessionSecret: 'test-session-secret-0123456789abcdef',
    razorpayWebhookSecret: 'test-webhook-secret-0123456789abcdef',
    dbPath,
    razorpayKeyId: '',
    razorpayKeySecret: ''
  });

  const port = await appInstance.start();
  const baseUrl = `http://127.0.0.1:${port}`;
  const wsUrl = `ws://127.0.0.1:${port}/ws`;

  try {
    // 1. Static privacy check: ensure private daily limit (11) is NEVER in public/ HTML/JS/manifest/SW
    const noNumberElevenFiles = [
      'public/index.html',
      'public/terms.html',
      'public/js/app.js',
      'public/js/vcall.js',
      'public/manifest.webmanifest',
      'public/sw.js'
    ];
    for (const rel of noNumberElevenFiles) {
      const text = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
      assert.ok(!/\b11\b/.test(text), `Private limit number 11 leaked in ${rel}`);
    }
    const allPublicFiles = [...noNumberElevenFiles, 'public/css/styles.css'];
    for (const rel of allPublicFiles) {
      const text = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
      assert.ok(
        !/dailyCallCount|daily_call_count|DAILY_CALL_LIMIT|callsRemaining|remainingCalls/i.test(text),
        `Limit identifier leaked in ${rel}`
      );
    }
    console.log('[PASS] Client bundle contains zero exposure of private daily limit');

    // 2. Verify PWA, Terms page, security headers, source-map blocking, strict CORS, and CSRF protection
    for (const route of ['/', '/terms', '/manifest.webmanifest', '/sw.js', '/icons/icon-192.png', '/icons/icon-512.png', '/api/health']) {
      const res = await fetch(`${baseUrl}${route}`);
      assert.strictEqual(res.status, 200, `Expected 200 for ${route}, got ${res.status}`);
      if (route === '/') {
        assert.ok(res.headers.get('content-security-policy'), 'Expected CSP header');
        assert.strictEqual(res.headers.get('x-content-type-options'), 'nosniff');
        assert.strictEqual(res.headers.get('x-frame-options'), 'DENY');
        assert.strictEqual(res.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
        assert.ok(res.headers.get('permissions-policy'), 'Expected Permissions-Policy header');
        assert.strictEqual(res.headers.get('x-powered-by'), null, 'X-Powered-By must be disabled');
      }
      if (route === '/terms') {
        const html = await res.text();
        assert.ok(/maintaining and operating the website/i.test(html), 'Terms page must disclose site maintenance fee usage');
        assert.ok(/men and women/i.test(html), 'Terms page must disclose random matching with men and women');
      }
    }
    const mapRes = await fetch(`${baseUrl}/js/app.js.map`);
    assert.strictEqual(mapRes.status, 404, 'Source map requests must be blocked');

    const evilCors = await fetch(`${baseUrl}/api/health`, {
      headers: { Origin: 'https://evil.example' }
    });
    assert.strictEqual(evilCors.status, 403, 'Untrusted CORS origin must be rejected');

    const health = await (await fetch(`${baseUrl}/api/health`)).json();
    assert.strictEqual(health.ok, true);
    assert.strictEqual('adsLoaded' in health, false, 'Ad system must be removed');
    console.log('[PASS] PWA shell, Terms page, security headers, source-map block, and strict CORS verified');

    const aliceJar = createCookieJar();
    const bobJar = createCookieJar();
    // Bootstrap CSRF cookies for both clients
    await apiJson(baseUrl, '/api/payments/config', {}, aliceJar);
    await apiJson(baseUrl, '/api/payments/config', {}, bobJar);
    assert.ok(aliceJar.get('lumicall_csrf'), 'Expected CSRF cookie');

    // CSRF rejection check without X-CSRF-Token
    const csrfBlocked = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: aliceJar.header() },
      body: JSON.stringify({ phone: '9876543210', password: 'Password@123' })
    });
    assert.strictEqual(csrfBlocked.status, 403, 'POST without X-CSRF-Token must be rejected');

    // 3. Mobile OTP verification + Signup + Login for Alice & Bob
    const unverifiedSignup = await apiJson(baseUrl, '/api/auth/signup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fullName: 'Alice Sharma',
        phone: '9876543210',
        password: 'Password@123',
        gender: 'female',
        isAdult: true
      })
    }, aliceJar);
    assert.strictEqual(unverifiedSignup.res.status, 400, 'Signup without OTP verification must fail');

    async function registerWithOtp(fullName, rawPhone, gender, jar) {
      const otpSend = await apiJson(baseUrl, '/api/auth/send-otp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone: rawPhone, purpose: 'signup' })
      }, jar);
      assert.strictEqual(otpSend.res.status, 200);
      assert.match(String(otpSend.data.demoOtp), /^\d{6}$/);

      const wrongVerify = await apiJson(baseUrl, '/api/auth/verify-otp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          phone: rawPhone,
          otp: otpSend.data.demoOtp === '000000' ? '111111' : '000000'
        })
      }, jar);
      assert.strictEqual(wrongVerify.res.status, 400, 'Wrong OTP must be rejected');

      const otpVerify = await apiJson(baseUrl, '/api/auth/verify-otp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone: rawPhone, otp: otpSend.data.demoOtp })
      }, jar);
      assert.strictEqual(otpVerify.res.status, 200);
      assert.strictEqual(otpVerify.data.verified, true);
      assert.ok(otpVerify.data.verificationToken);

      const noTermsRes = await apiJson(baseUrl, '/api/auth/signup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fullName,
          phone: rawPhone,
          verificationToken: otpVerify.data.verificationToken,
          password: 'Password@123',
          gender,
          isAdult: true,
          acceptedTerms: false
        })
      }, jar);
      assert.strictEqual(noTermsRes.res.status, 400, 'Signup without acceptedTerms must be rejected');

      const signupRes = await apiJson(baseUrl, '/api/auth/signup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fullName,
          phone: rawPhone,
          verificationToken: otpVerify.data.verificationToken,
          password: 'Password@123',
          gender,
          isAdult: true,
          acceptedTerms: true
        })
      }, jar);
      assert.strictEqual(signupRes.res.status, 201);
      assert.strictEqual(signupRes.data.user.hasPaid, false);
      assert.strictEqual(signupRes.data.user.phone, otpVerify.data.phone);
      assert.strictEqual('email' in signupRes.data.user, false);
      assert.strictEqual('dailyCallCount' in signupRes.data.user, false);
      return jar.header();
    }

    const aliceCookie = await registerWithOtp('Alice Sharma', '9876543210', 'female', aliceJar);
    const bobCookie = await registerWithOtp('Bob Verma', '9876543211', 'male', bobJar);

    const aliceLogin = await apiJson(baseUrl, '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '+919876543210', password: 'Password@123' })
    }, aliceJar);
    assert.strictEqual(aliceLogin.res.status, 200);
    assert.strictEqual(aliceLogin.data.user.phone, '+919876543210');
    console.log('[PASS] CSRF enforcement, mobile OTP verification, signup, and login');

    // 4. Unpaid user rejected from WebSocket, untrusted WS origin rejected, and /api/rtc-config blocked
    const unpaidRtc = await apiJson(baseUrl, '/api/rtc-config', {}, aliceJar);
    assert.strictEqual(unpaidRtc.res.status, 403, 'Unpaid user must not access /api/rtc-config');

    const evilWs = new WsClient(wsUrl, aliceCookie, { Origin: 'https://evil.example' });
    const evilClose = await evilWs.closed;
    assert.strictEqual(evilClose.code, 4403, 'Untrusted WebSocket origin must be closed with 4403');

    const unpaidWs = new WsClient(wsUrl, aliceCookie);
    const errMsg = await unpaidWs.waitFor((m) => m.type === 'error');
    assert.strictEqual(errMsg.code, 'PAYMENT_REQUIRED');
    const closeInfo = await unpaidWs.closed;
    assert.strictEqual(closeInfo.code, 4402);
    console.log('[PASS] Unpaid user blocked from /api/rtc-config & WS; untrusted WS origin blocked');

    // 5. ₹99 Payment flow (Alice via webhook signature verification, Bob via verify endpoint)
    const aliceOrder = await apiJson(baseUrl, '/api/payments/create-order', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}'
    }, aliceJar);
    assert.strictEqual(aliceOrder.res.status, 200);

    const webhookPayload = JSON.stringify({
      event: 'payment.captured',
      payload: {
        payment: {
          entity: {
            id: 'pay_wh_alice_123',
            order_id: aliceOrder.data.orderId,
            amount: 9900
          }
        }
      }
    });
    const badWebhook = await fetch(`${baseUrl}/api/payments/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Razorpay-Signature': 'bad-signature'
      },
      body: webhookPayload
    });
    assert.strictEqual(badWebhook.status, 400, 'Invalid webhook signature must be rejected');

    const validSig = crypto
      .createHmac('sha256', 'test-webhook-secret-0123456789abcdef')
      .update(webhookPayload)
      .digest('hex');
    const goodWebhook = await fetch(`${baseUrl}/api/payments/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Razorpay-Signature': validSig
      },
      body: webhookPayload
    });
    assert.strictEqual(goodWebhook.status, 200, 'Valid webhook signature must succeed');

    const bobOrder = await apiJson(baseUrl, '/api/payments/create-order', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}'
    }, bobJar);
    assert.strictEqual(bobOrder.res.status, 200);
    assert.strictEqual(bobOrder.data.amountInr, 99);

    const bobVerify = await apiJson(baseUrl, '/api/payments/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderId: bobOrder.data.orderId })
    }, bobJar);
    assert.strictEqual(bobVerify.res.status, 200);
    assert.strictEqual(bobVerify.data.verified, true);
    assert.strictEqual(bobVerify.data.user.hasPaid, true);
    console.log('[PASS] ₹99 payment verification and HMAC webhook signature verification');

    // 6. Connect paid WebSockets and simulate 11 calls (no ads) + 24h cooldown
    const aliceWs = new WsClient(wsUrl, aliceCookie);
    const bobWs = new WsClient(wsUrl, bobCookie);
    await aliceWs.waitFor((m) => m.type === 'ready');
    await bobWs.waitFor((m) => m.type === 'ready');

    let matchedCalls = 0;

    while (matchedCalls < 11) {
      aliceWs.send({ type: 'join-queue' });
      const aSearch = await aliceWs.waitFor((m) => m.type === 'searching' || m.type === 'matched');
      assert.notStrictEqual(aSearch.type, 'show-ad');

      bobWs.send({ type: 'join-queue' });
      const bSearch = await bobWs.waitFor((m) => m.type === 'searching' || m.type === 'matched');
      assert.notStrictEqual(bSearch.type, 'show-ad');

      const aliceMatch = await aliceWs.waitFor((m) => m.type === 'matched');
      const bobMatch = await bobWs.waitFor((m) => m.type === 'matched');
      assert.strictEqual(aliceMatch.roomId, bobMatch.roomId);
      matchedCalls += 1;

      if (matchedCalls === 1) {
        // Test WebRTC offer + chat relay on first call
        aliceWs.send({ type: 'webrtc-offer', roomId: aliceMatch.roomId, payload: { type: 'offer', sdp: 'v=0' } });
        const relayedOffer = await bobWs.waitFor((m) => m.type === 'webrtc-offer');
        assert.strictEqual(relayedOffer.payload.sdp, 'v=0');

        bobWs.send({ type: 'chat-message', roomId: bobMatch.roomId, text: 'Hello from Bob!' });
        const relayedChat = await aliceWs.waitFor((m) => m.type === 'chat-message');
        assert.strictEqual(relayedChat.text, 'Hello from Bob!');
      }

      // End call cleanly
      aliceWs.send({ type: 'end-call' });
      const aliceAfterEnd = await aliceWs.waitFor((m) => m.type === 'call-ended' || m.type === 'access-cooldown');
      const bobPartnerLeft = await bobWs.waitFor((m) => m.type === 'partner-left');

      if (matchedCalls < 11) {
        assert.strictEqual(aliceAfterEnd.type, 'call-ended');
        assert.strictEqual(bobPartnerLeft.inCooldown, false);
      } else {
        assert.strictEqual(aliceAfterEnd.type, 'access-cooldown');
        assert.ok(aliceAfterEnd.cooldownUntil > Date.now() + 23 * 3600 * 1000);
        assert.strictEqual(bobPartnerLeft.inCooldown, true);
        assert.ok(bobPartnerLeft.cooldownUntil > Date.now() + 23 * 3600 * 1000);
      }
    }

    console.log('[PASS] Random matching, WebRTC/chat relay, zero ads, and 11-call 24h cooldown');

    // 7. Verify /api/auth/me reflects cooldown without leaking numeric limit
    const meRes = await apiJson(baseUrl, '/api/auth/me', { headers: { Cookie: aliceCookie } });
    assert.strictEqual(meRes.res.status, 200);
    assert.strictEqual(meRes.data.user.accessStatus, 'cooldown');
    assert.ok(meRes.data.user.cooldownUntil > Date.now());
    assert.strictEqual('dailyCallCount' in meRes.data.user, false);

    // Verify Alice cannot join queue during cooldown
    aliceWs.send({ type: 'join-queue' });
    const blockedCooldown = await aliceWs.waitFor((m) => m.type === 'access-cooldown');
    assert.ok(blockedCooldown.cooldownUntil > Date.now());
    console.log('[PASS] Cooldown blocks new calls and /api/auth/me keeps limit private');

    // 8. Simulate 24h cooldown expiration in DB and verify auto-unlock
    appInstance.database.db.prepare('UPDATE users SET cooldown_until = ?').run(Date.now() - 1000);
    const meAfterExpiry = await apiJson(baseUrl, '/api/auth/me', { headers: { Cookie: aliceCookie } });
    assert.strictEqual(meAfterExpiry.data.user.accessStatus, 'ready');
    assert.strictEqual(meAfterExpiry.data.user.cooldownUntil, null);

    aliceWs.send({ type: 'join-queue' });
    const searchAfterExpiry = await aliceWs.waitFor((m) => m.type === 'searching');
    assert.strictEqual(searchAfterExpiry.type, 'searching');
    console.log('[PASS] Expired 24-hour cooldown resets cleanly and unlocks video calling');

    aliceWs.close();
    bobWs.close();

    // 9. Paid user can access /api/rtc-config
    const paidRtc = await apiJson(baseUrl, '/api/rtc-config', {}, aliceJar);
    assert.strictEqual(paidRtc.res.status, 200);
    assert.ok(Array.isArray(paidRtc.data.iceServers));

    // 10. Production config rejects weak/placeholder SESSION_SECRET
    assert.throws(
      () => loadConfig({ nodeEnv: 'production', sessionSecret: 'replace-with-long-random-hex-secret' }),
      /SESSION_SECRET/
    );

    // 11. Auth rate limiter returns 429 + Retry-After when exceeded
    const rlDbPath = path.join(tmpDir, 'rl.db');
    const rlInstance = createAppServer({
      port: 0,
      nodeEnv: 'test',
      sessionSecret: 'test-session-secret-0123456789abcdef',
      dbPath: rlDbPath,
      authRateLimitMax: 2
    });
    const rlPort = await rlInstance.start();
    const rlUrl = `http://127.0.0.1:${rlPort}`;
    try {
      const rlJar = createCookieJar();
      await apiJson(rlUrl, '/api/payments/config', {}, rlJar);
      const r1 = await apiJson(rlUrl, '/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone: '9876543210', password: 'WrongPassword@1' })
      }, rlJar);
      const r2 = await apiJson(rlUrl, '/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone: '9876543210', password: 'WrongPassword@1' })
      }, rlJar);
      const r3 = await apiJson(rlUrl, '/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone: '9876543210', password: 'WrongPassword@1' })
      }, rlJar);
      assert.strictEqual(r1.res.status, 401);
      assert.strictEqual(r2.res.status, 401);
      assert.strictEqual(r3.res.status, 429);
      assert.ok(r3.res.headers.get('retry-after'), 'Expected Retry-After header on 429');
    } finally {
      await rlInstance.stop();
    }
    console.log('[PASS] Paid /api/rtc-config, production secret enforcement, and 429 rate limiting');

    // 12. mynkdev-21/upi-gateway integration (order creation, X-Signature webhook, replay/dedup, status polling)
    let mockRemoteStatus = 'pending';
    const mockGateway = http.createServer((req, res) => {
      if (req.headers['x-api-key'] !== 'key_test_123' || req.headers['x-api-secret'] !== 'sec_test_123') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
        return;
      }
      if (req.method === 'POST' && req.url === '/api/v1/orders') {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
          const parsed = JSON.parse(body || '{}');
          assert.strictEqual(parsed.amount, 99);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            success: true,
            data: {
              order_id: 'ORD_MOCK_99',
              client_order_id: parsed.client_order_id,
              amount: '99.00',
              currency: 'INR',
              status: 'pending',
              payment_url: 'https://gateway.example/pay/ORD_MOCK_99',
              upi_intent: 'upi://pay?pa=merchant@upi&am=99.00&tr=ORD_MOCK_99',
              expires_at: '2026-12-31T23:59:59+05:30'
            }
          }));
        });
        return;
      }
      if (req.method === 'GET' && req.url === '/api/v1/orders/ORD_MOCK_99') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          success: true,
          data: {
            order_id: 'ORD_MOCK_99',
            status: mockRemoteStatus,
            utr: mockRemoteStatus === 'paid' ? 'UTR123456789' : null
          }
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise((resolve) => mockGateway.listen(0, '127.0.0.1', resolve));
    const mockPort = mockGateway.address().port;
    const upiDbPath = path.join(tmpDir, 'upi.db');
    const upiWebhookSecret = 'whsec_upi_gateway_0123456789abcdef';
    const upiInstance = createAppServer({
      port: 0,
      nodeEnv: 'test',
      sessionSecret: 'test-session-secret-0123456789abcdef',
      dbPath: upiDbPath,
      upiGatewayUrl: `http://127.0.0.1:${mockPort}`,
      upiGatewayApiKey: 'key_test_123',
      upiGatewayApiSecret: 'sec_test_123',
      upiGatewayWebhookSecret: upiWebhookSecret
    });
    const upiPort = await upiInstance.start();
    const upiUrl = `http://127.0.0.1:${upiPort}`;

    try {
      const charlieJar = createCookieJar();
      await apiJson(upiUrl, '/api/payments/config', {}, charlieJar);
      const cfg = await apiJson(upiUrl, '/api/payments/config', {}, charlieJar);
      assert.strictEqual(cfg.data.mode, 'upi_gateway');

      const otpSend = await apiJson(upiUrl, '/api/auth/send-otp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone: '9876543212', purpose: 'signup' })
      }, charlieJar);
      const otpVerify = await apiJson(upiUrl, '/api/auth/verify-otp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone: '9876543212', otp: otpSend.data.demoOtp })
      }, charlieJar);
      await apiJson(upiUrl, '/api/auth/signup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fullName: 'Charlie Patel',
          phone: '9876543212',
          verificationToken: otpVerify.data.verificationToken,
          password: 'Password@123',
          gender: 'male',
          isAdult: true,
          acceptedTerms: true
        })
      }, charlieJar);

      const orderRes = await apiJson(upiUrl, '/api/payments/create-order', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}'
      }, charlieJar);
      assert.strictEqual(orderRes.res.status, 200);
      assert.strictEqual(orderRes.data.mode, 'upi_gateway');
      assert.strictEqual(orderRes.data.orderId, 'ORD_MOCK_99');
      assert.ok(orderRes.data.paymentUrl.includes('ORD_MOCK_99'));
      assert.ok(orderRes.data.upiIntent.startsWith('upi://pay?'));

      const pendingStatus = await apiJson(upiUrl, '/api/payments/status/ORD_MOCK_99', {}, charlieJar);
      assert.strictEqual(pendingStatus.data.paid, false);

      const nowSec = Math.floor(Date.now() / 1000);
      const upiBody = JSON.stringify({
        event_id: 'evt_upi_001',
        event_sequence: 1,
        event: 'order.paid',
        data: { order_id: 'ORD_MOCK_99', utr: 'UTR123456789' }
      });

      // Reject expired timestamp (> 5 minutes)
      const oldTs = String(nowSec - 400);
      const oldSig = crypto.createHmac('sha256', upiWebhookSecret).update(`${oldTs}.${upiBody}`).digest('hex');
      const expiredWh = await fetch(`${upiUrl}/api/payments/webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Signature': `t=${oldTs},v1=${oldSig}` },
        body: upiBody
      });
      assert.strictEqual(expiredWh.status, 401, 'Expired UPI webhook timestamp must be rejected');

      // Reject invalid signature
      const badWh = await fetch(`${upiUrl}/api/payments/webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Signature': `t=${nowSec},v1=${'a'.repeat(64)}` },
        body: upiBody
      });
      assert.strictEqual(badWh.status, 401, 'Invalid UPI webhook signature must be rejected');

      // Accept valid timestamped signature
      const goodSig = crypto.createHmac('sha256', upiWebhookSecret).update(`${nowSec}.${upiBody}`).digest('hex');
      const goodWh = await fetch(`${upiUrl}/api/payments/webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Signature': `t=${nowSec},v1=${goodSig}` },
        body: upiBody
      });
      assert.strictEqual(goodWh.status, 200);

      // Deduplicate repeat delivery of same event_id
      const dupWh = await fetch(`${upiUrl}/api/payments/webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Signature': `t=${nowSec},v1=${goodSig}` },
        body: upiBody
      });
      const dupJson = await dupWh.json();
      assert.strictEqual(dupWh.status, 200);
      assert.strictEqual(dupJson.duplicate, true);

      // Verify user unlocked
      const paidStatus = await apiJson(upiUrl, '/api/payments/status/ORD_MOCK_99', {}, charlieJar);
      assert.strictEqual(paidStatus.data.paid, true);
      assert.strictEqual(paidStatus.data.user.hasPaid, true);
    } finally {
      await upiInstance.stop();
      await new Promise((resolve) => mockGateway.close(resolve));
    }
    console.log('[PASS] mynkdev-21/upi-gateway order, X-Signature webhook, deduplication, and status check');

    // 13. Single user searching alone gets no-users-online notification after searchTimeoutMs
    const soloDbPath = path.join(tmpDir, 'solo.db');
    const soloInstance = createAppServer({
      port: 0,
      nodeEnv: 'test',
      sessionSecret: 'test-session-secret-0123456789abcdef',
      dbPath: soloDbPath,
      searchTimeoutMs: 150
    });
    const soloPort = await soloInstance.start();
    const soloUrl = `http://127.0.0.1:${soloPort}`;
    const soloWsUrl = `ws://127.0.0.1:${soloPort}/ws`;
    try {
      const soloJar = createCookieJar();
      await apiJson(soloUrl, '/api/payments/config', {}, soloJar);
      const otpSend = await apiJson(soloUrl, '/api/auth/send-otp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone: '9876543219', purpose: 'signup' })
      }, soloJar);
      const otpVerify = await apiJson(soloUrl, '/api/auth/verify-otp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone: '9876543219', otp: otpSend.data.demoOtp })
      }, soloJar);
      await apiJson(soloUrl, '/api/auth/signup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fullName: 'Solo User',
          phone: '9876543219',
          verificationToken: otpVerify.data.verificationToken,
          password: 'Password@123',
          gender: 'female',
          isAdult: true,
          acceptedTerms: true
        })
      }, soloJar);
      const soloOrder = await apiJson(soloUrl, '/api/payments/create-order', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}'
      }, soloJar);
      await apiJson(soloUrl, '/api/payments/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderId: soloOrder.data.orderId })
      }, soloJar);

      const soloWs = new WsClient(soloWsUrl, soloJar.header());
      await soloWs.waitFor((m) => m.type === 'ready');
      soloWs.send({ type: 'join-queue' });
      const searchingMsg = await soloWs.waitFor((m) => m.type === 'searching');
      assert.strictEqual(searchingMsg.type, 'searching');
      const noUsersMsg = await soloWs.waitFor((m) => m.type === 'no-users-online');
      assert.ok(/no users are online right now/i.test(noUsersMsg.message));
      soloWs.close();
    } finally {
      await soloInstance.stop();
    }
    console.log('[PASS] No-users-online search timeout notification verified');
    console.log('\nALL VERIFICATION CHECKS PASSED!');
  } finally {
    await appInstance.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('VERIFICATION FAILED:', err);
  process.exit(1);
});
