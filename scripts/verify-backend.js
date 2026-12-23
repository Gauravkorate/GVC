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

async function startGuest(baseUrl, jar, fullName, gender) {
  const res = await apiJson(baseUrl, '/api/auth/start-session', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      fullName,
      gender,
      isAdult: true,
      acceptedTerms: true
    })
  }, jar);
  assert.strictEqual(res.res.status, 201);
  assert.strictEqual(res.data.user.hasPaid, false);
  assert.strictEqual('dailyCallCount' in res.data.user, false);
  return res.data.user;
}

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gvc-test-'));
  const dbPath = path.join(tmpDir, 'test.db');

  const appInstance = createAppServer({
    port: 0,
    nodeEnv: 'test',
    sessionSecret: 'test-session-secret-0123456789abcdef',
    razorpayWebhookSecret: 'test-webhook-secret-0123456789abcdef',
    dbPath,
    dbHost: '',
    razorpayKeyId: '',
    razorpayKeySecret: '',
    upiGatewayUrl: ''
  });

  const port = await appInstance.start();
  const baseUrl = `http://127.0.0.1:${port}`;
  const wsUrl = `ws://127.0.0.1:${port}/ws`;

  try {
    // 1. Static privacy check: private daily limit (11) is NEVER exposed in public/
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

    // 2. PWA routes, Terms content, security headers, source-map block, strict CORS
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
        assert.ok(/maintaining and operating the website/i.test(html), 'Terms page must disclose maintenance fee usage');
        assert.ok(/men and women/i.test(html), 'Terms page must disclose random matching with men and women');
      }
    }
    const mapRes = await fetch(`${baseUrl}/js/app.js.map`);
    assert.strictEqual(mapRes.status, 404);
    const evilCors = await fetch(`${baseUrl}/api/health`, {
      headers: { Origin: 'https://evil.example' }
    });
    assert.strictEqual(evilCors.status, 403);
    console.log('[PASS] PWA shell, Terms page, security headers, source-map block, and strict CORS verified');

    const aliceJar = createCookieJar();
    const bobJar = createCookieJar();
    const payCfg = await apiJson(baseUrl, '/api/payments/config', {}, aliceJar);
    assert.strictEqual(payCfg.data.passDurationDays, 30, 'Expected 30-day pass duration in payment config');
    await apiJson(baseUrl, '/api/payments/config', {}, bobJar);

    // 3. CSRF enforcement & Direct Entry flow (no login/signup/OTP required)
    const csrfBlocked = await fetch(`${baseUrl}/api/auth/start-session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: aliceJar.header() },
      body: JSON.stringify({ fullName: 'Alice', gender: 'female', isAdult: true, acceptedTerms: true })
    });
    assert.strictEqual(csrfBlocked.status, 403);

    const noTermsRes = await apiJson(baseUrl, '/api/auth/start-session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fullName: 'Alice', gender: 'female', isAdult: true, acceptedTerms: false })
    }, aliceJar);
    assert.strictEqual(noTermsRes.res.status, 400);

    await startGuest(baseUrl, aliceJar, 'Alice Sharma', 'female');
    await startGuest(baseUrl, bobJar, 'Bob Verma', 'male');
    const aliceCookie = aliceJar.header();
    const bobCookie = bobJar.header();
    console.log('[PASS] CSRF enforcement and direct guest entry with Terms acceptance');

    // 4. Unpaid user blocked from /api/rtc-config & WS; untrusted WS origin blocked
    const unpaidRtc = await apiJson(baseUrl, '/api/rtc-config', {}, aliceJar);
    assert.strictEqual(unpaidRtc.res.status, 403);

    const evilWs = new WsClient(wsUrl, aliceCookie, { Origin: 'https://evil.example' });
    const evilClose = await evilWs.closed;
    assert.strictEqual(evilClose.code, 4403);

    const unpaidWs = new WsClient(wsUrl, aliceCookie);
    const errMsg = await unpaidWs.waitFor((m) => m.type === 'error');
    assert.strictEqual(errMsg.code, 'PAYMENT_REQUIRED');
    const closeInfo = await unpaidWs.closed;
    assert.strictEqual(closeInfo.code, 4402);
    console.log('[PASS] Unpaid guest blocked from /api/rtc-config & WS; untrusted WS origin blocked');

    // 5. ₹99 Payment flow (Alice via webhook, Bob via verify) + Restore Pass check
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
      headers: { 'Content-Type': 'application/json', 'X-Razorpay-Signature': 'bad-sig' },
      body: webhookPayload
    });
    assert.strictEqual(badWebhook.status, 400);

    const validSig = crypto
      .createHmac('sha256', 'test-webhook-secret-0123456789abcdef')
      .update(webhookPayload)
      .digest('hex');
    const goodWebhook = await fetch(`${baseUrl}/api/payments/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Razorpay-Signature': validSig },
      body: webhookPayload
    });
    assert.strictEqual(goodWebhook.status, 200);

    const bobOrder = await apiJson(baseUrl, '/api/payments/create-order', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}'
    }, bobJar);
    const bobVerify = await apiJson(baseUrl, '/api/payments/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderId: bobOrder.data.orderId })
    }, bobJar);
    assert.strictEqual(bobVerify.data.user.hasPaid, true);
    assert.strictEqual(bobVerify.data.user.paidOrderId, bobOrder.data.orderId);
    const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;
    assert.ok(
      bobVerify.data.user.passExpiresAt > Date.now() + thirtyDaysMs - 60000 &&
      bobVerify.data.user.passExpiresAt <= Date.now() + thirtyDaysMs + 60000,
      'Expected passExpiresAt to be ~30 days in the future'
    );

    const aliceAfterWh = await apiJson(baseUrl, '/api/auth/me', {}, aliceJar);
    assert.strictEqual(aliceAfterWh.data.user.hasPaid, true);
    assert.ok(
      aliceAfterWh.data.user.passExpiresAt > Date.now() + thirtyDaysMs - 60000 &&
      aliceAfterWh.data.user.passExpiresAt <= Date.now() + thirtyDaysMs + 60000,
      'Expected webhook-activated passExpiresAt to be ~30 days in the future'
    );

    // Verify restore-pass restores paid session in a fresh browser cookie jar
    const freshJar = createCookieJar();
    await apiJson(baseUrl, '/api/payments/config', {}, freshJar);
    const badRestore = await apiJson(baseUrl, '/api/auth/restore-pass', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderId: 'ORD_DOES_NOT_EXIST' })
    }, freshJar);
    assert.strictEqual(badRestore.res.status, 404);

    const goodRestore = await apiJson(baseUrl, '/api/auth/restore-pass', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderId: bobOrder.data.orderId })
    }, freshJar);
    assert.strictEqual(goodRestore.res.status, 200);
    assert.strictEqual(goodRestore.data.user.hasPaid, true);
    assert.strictEqual(goodRestore.data.user.fullName, 'Bob Verma');
    console.log('[PASS] ₹99 payment verification, HMAC webhook, and Order ID pass restore verified');

    // 6. Matchmaking, WebRTC/chat relay, zero ads, and private 11-call 24h cooldown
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
        aliceWs.send({ type: 'webrtc-offer', roomId: aliceMatch.roomId, payload: { type: 'offer', sdp: 'v=0' } });
        const relayedOffer = await bobWs.waitFor((m) => m.type === 'webrtc-offer');
        assert.strictEqual(relayedOffer.payload.sdp, 'v=0');

        bobWs.send({ type: 'chat-message', roomId: bobMatch.roomId, text: 'Hello from Bob!' });
        const relayedChat = await aliceWs.waitFor((m) => m.type === 'chat-message');
        assert.strictEqual(relayedChat.text, 'Hello from Bob!');
      }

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
      }
    }
    console.log('[PASS] Random matching, WebRTC/chat relay, zero ads, and 11-call 24h cooldown');

    // 7. Cooldown blocks calls and hides numeric limit
    const meRes = await apiJson(baseUrl, '/api/auth/me', {}, aliceJar);
    assert.strictEqual(meRes.data.user.accessStatus, 'cooldown');
    assert.strictEqual('dailyCallCount' in meRes.data.user, false);

    aliceWs.send({ type: 'join-queue' });
    await aliceWs.waitFor((m) => m.type === 'access-cooldown');

    // 8. Simulate 24h cooldown expiration
    await appInstance.database.runExec('UPDATE users SET cooldown_until = ?', [Date.now() - 1000]);
    const meAfterExpiry = await apiJson(baseUrl, '/api/auth/me', {}, aliceJar);
    assert.strictEqual(meAfterExpiry.data.user.accessStatus, 'ready');
    assert.strictEqual(meAfterExpiry.data.user.cooldownUntil, null);

    aliceWs.send({ type: 'join-queue' });
    const searchAfterExpiry = await aliceWs.waitFor((m) => m.type === 'searching');
    assert.strictEqual(searchAfterExpiry.type, 'searching');
    aliceWs.close();
    bobWs.close();
    console.log('[PASS] Cooldown lock and automatic 24h reset verified');

    // 9. Paid /api/rtc-config, production secret check, and rate limiting
    const paidRtc = await apiJson(baseUrl, '/api/rtc-config', {}, aliceJar);
    assert.strictEqual(paidRtc.res.status, 200);
    assert.throws(
      () => loadConfig({ nodeEnv: 'production', sessionSecret: 'replace-with-long-random-hex-secret' }),
      /SESSION_SECRET/
    );

    const rlInstance = createAppServer({
      port: 0,
      nodeEnv: 'test',
      sessionSecret: 'test-session-secret-0123456789abcdef',
      dbPath: path.join(tmpDir, 'rl.db'),
      dbHost: '',
      authRateLimitMax: 2
    });
    const rlPort = await rlInstance.start();
    const rlUrl = `http://127.0.0.1:${rlPort}`;
    try {
      const rlJar = createCookieJar();
      await apiJson(rlUrl, '/api/payments/config', {}, rlJar);
      const r1 = await apiJson(rlUrl, '/api/auth/restore-pass', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderId: 'bad1' })
      }, rlJar);
      const r2 = await apiJson(rlUrl, '/api/auth/restore-pass', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderId: 'bad2' })
      }, rlJar);
      const r3 = await apiJson(rlUrl, '/api/auth/restore-pass', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderId: 'bad3' })
      }, rlJar);
      assert.strictEqual(r1.res.status, 404);
      assert.strictEqual(r2.res.status, 404);
      assert.strictEqual(r3.res.status, 429);
      assert.ok(r3.res.headers.get('retry-after'));
    } finally {
      await rlInstance.stop();
    }
    console.log('[PASS] Paid /api/rtc-config, production secret check, and 429 rate limiting');

    // 10. mynkdev-21/upi-gateway integration (order, X-Signature webhook, dedup, status check)
    const mockGateway = http.createServer((req, res) => {
      if (req.headers['x-api-key'] !== 'key_test_123' || req.headers['x-api-secret'] !== 'sec_test_123') {
        res.writeHead(401);
        res.end();
        return;
      }
      if (req.method === 'POST' && req.url === '/api/v1/orders') {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
          const parsed = JSON.parse(body || '{}');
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
              upi_intent: 'upi://pay?pa=merchant@upi&am=99.00&tr=ORD_MOCK_99'
            }
          }));
        });
        return;
      }
      if (req.method === 'GET' && req.url === '/api/v1/orders/ORD_MOCK_99') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, data: { order_id: 'ORD_MOCK_99', status: 'pending' } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise((resolve) => mockGateway.listen(0, '127.0.0.1', resolve));
    const mockPort = mockGateway.address().port;
    const upiWebhookSecret = 'whsec_upi_gateway_0123456789abcdef';
    const upiInstance = createAppServer({
      port: 0,
      nodeEnv: 'test',
      sessionSecret: 'test-session-secret-0123456789abcdef',
      dbPath: path.join(tmpDir, 'upi.db'),
      dbHost: '',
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

      await startGuest(upiUrl, charlieJar, 'Charlie Patel', 'male');
      const orderRes = await apiJson(upiUrl, '/api/payments/create-order', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}'
      }, charlieJar);
      assert.strictEqual(orderRes.data.orderId, 'ORD_MOCK_99');

      const nowSec = Math.floor(Date.now() / 1000);
      const upiBody = JSON.stringify({
        event_id: 'evt_upi_001',
        event: 'order.paid',
        data: { order_id: 'ORD_MOCK_99', utr: 'UTR123456789' }
      });

      const oldTs = String(nowSec - 400);
      const oldSig = crypto.createHmac('sha256', upiWebhookSecret).update(`${oldTs}.${upiBody}`).digest('hex');
      assert.strictEqual((await fetch(`${upiUrl}/api/payments/webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Signature': `t=${oldTs},v1=${oldSig}` },
        body: upiBody
      })).status, 401);

      const goodSig = crypto.createHmac('sha256', upiWebhookSecret).update(`${nowSec}.${upiBody}`).digest('hex');
      assert.strictEqual((await fetch(`${upiUrl}/api/payments/webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Signature': `t=${nowSec},v1=${goodSig}` },
        body: upiBody
      })).status, 200);

      const dupJson = await (await fetch(`${upiUrl}/api/payments/webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Signature': `t=${nowSec},v1=${goodSig}` },
        body: upiBody
      })).json();
      assert.strictEqual(dupJson.duplicate, true);

      const paidStatus = await apiJson(upiUrl, '/api/payments/status/ORD_MOCK_99', {}, charlieJar);
      assert.strictEqual(paidStatus.data.paid, true);
      assert.strictEqual(paidStatus.data.user.hasPaid, true);
    } finally {
      await upiInstance.stop();
      await new Promise((resolve) => mockGateway.close(resolve));
    }
    console.log('[PASS] mynkdev-21/upi-gateway order, X-Signature webhook, dedup, and status check');

    // 11. Solo user gets no-users-online notification without consuming call count
    const soloInstance = createAppServer({
      port: 0,
      nodeEnv: 'test',
      sessionSecret: 'test-session-secret-0123456789abcdef',
      dbPath: path.join(tmpDir, 'solo.db'),
      dbHost: '',
      searchTimeoutMs: 150
    });
    const soloPort = await soloInstance.start();
    const soloUrl = `http://127.0.0.1:${soloPort}`;
    const soloWsUrl = `ws://127.0.0.1:${soloPort}/ws`;
    try {
      const soloJar = createCookieJar();
      await apiJson(soloUrl, '/api/payments/config', {}, soloJar);
      const soloUser = await startGuest(soloUrl, soloJar, 'Solo User', 'female');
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
      await soloWs.waitFor((m) => m.type === 'searching');
      const noUsersMsg = await soloWs.waitFor((m) => m.type === 'no-users-online');
      assert.ok(/no users are online right now/i.test(noUsersMsg.message));
      soloWs.close();

      const row = await soloInstance.database.getUserById(soloUser.id);
      assert.strictEqual(Number(row.daily_call_count), 0, 'Unmatched search must not consume daily call count');
    } finally {
      await soloInstance.stop();
    }
    console.log('[PASS] Solo user no-users-online alert verified (0 calls consumed)');

    // 12. 1-month (30-day) pass expiry, restore block, WS close 4402, renewal, and legacy paid_until NULL fallback
    const expiryInstance = createAppServer({
      port: 0,
      nodeEnv: 'test',
      sessionSecret: 'test-session-secret-0123456789abcdef',
      dbPath: path.join(tmpDir, 'expiry.db'),
      dbHost: ''
    });
    const expiryPort = await expiryInstance.start();
    const expiryUrl = `http://127.0.0.1:${expiryPort}`;
    const expiryWsUrl = `ws://127.0.0.1:${expiryPort}/ws`;
    try {
      const expJar = createCookieJar();
      await apiJson(expiryUrl, '/api/payments/config', {}, expJar);
      const expUser = await startGuest(expiryUrl, expJar, 'Expiry User', 'male');

      const firstOrder = await apiJson(expiryUrl, '/api/payments/create-order', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}'
      }, expJar);
      const firstVerify = await apiJson(expiryUrl, '/api/payments/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderId: firstOrder.data.orderId })
      }, expJar);
      assert.strictEqual(firstVerify.data.user.hasPaid, true);

      // Simulate expired pass (paid_until in the past)
      await expiryInstance.database.runExec(
        'UPDATE users SET paid_until = ? WHERE id = ?',
        [Date.now() - 1000, expUser.id]
      );

      const expiredMe = await apiJson(expiryUrl, '/api/auth/me', {}, expJar);
      assert.strictEqual(expiredMe.data.user.hasPaid, false);
      assert.strictEqual(expiredMe.data.user.passExpiresAt, null);

      const freshRestoreJar = createCookieJar();
      await apiJson(expiryUrl, '/api/payments/config', {}, freshRestoreJar);
      const expiredRestore = await apiJson(expiryUrl, '/api/auth/restore-pass', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderId: firstOrder.data.orderId })
      }, freshRestoreJar);
      assert.strictEqual(expiredRestore.res.status, 403);
      assert.ok(/expired/i.test(expiredRestore.data.error));

      const expiredWs = new WsClient(expiryWsUrl, expJar.header());
      const expiredWsErr = await expiredWs.waitFor((m) => m.type === 'error');
      assert.strictEqual(expiredWsErr.code, 'PAYMENT_REQUIRED');
      assert.ok(/expired/i.test(expiredWsErr.message));
      const expiredWsClose = await expiredWs.closed;
      assert.strictEqual(expiredWsClose.code, 4402);

      // Check legacy row fallback: paid_until IS NULL, paid_at > 30 days ago -> expired
      await expiryInstance.database.runExec(
        'UPDATE users SET paid_at = ?, paid_until = NULL WHERE id = ?',
        [Date.now() - (31 * 24 * 60 * 60 * 1000), expUser.id]
      );
      const legacyExpiredMe = await apiJson(expiryUrl, '/api/auth/me', {}, expJar);
      assert.strictEqual(legacyExpiredMe.data.user.hasPaid, false);

      // Renew for another 30 days
      const renewOrder = await apiJson(expiryUrl, '/api/payments/create-order', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}'
      }, expJar);
      assert.strictEqual(renewOrder.res.status, 200);
      assert.ok(renewOrder.data.orderId && !renewOrder.data.alreadyPaid);

      const renewVerify = await apiJson(expiryUrl, '/api/payments/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderId: renewOrder.data.orderId })
      }, expJar);
      assert.strictEqual(renewVerify.data.user.hasPaid, true);
      assert.ok(
        renewVerify.data.user.passExpiresAt > Date.now() + (30 * 24 * 60 * 60 * 1000) - 60000,
        'Renewed pass should have a fresh ~30-day expiry'
      );
      assert.strictEqual(renewVerify.data.user.paidOrderId, renewOrder.data.orderId);

      // Restore pass now succeeds
      const renewedRestore = await apiJson(expiryUrl, '/api/auth/restore-pass', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderId: renewOrder.data.orderId })
      }, freshRestoreJar);
      assert.strictEqual(renewedRestore.res.status, 200);
      assert.strictEqual(renewedRestore.data.user.hasPaid, true);
    } finally {
      await expiryInstance.stop();
    }
    console.log('[PASS] 1-month pass expiry, restore block, WS 4402, legacy fallback, and renewal verified');

    // 13. Unreachable MySQL/TiDB config falls back cleanly to SQLite so server stays online
    const fallbackInstance = createAppServer({
      port: 0,
      nodeEnv: 'test',
      sessionSecret: 'test-session-secret-0123456789abcdef',
      dbHost: '127.0.0.1',
      dbPort: 1,
      dbName: 'bad_db',
      dbUser: 'bad_user',
      dbPassword: 'bad_pass',
      dbPath: path.join(tmpDir, 'fallback.db')
    });
    const fallbackPort = await fallbackInstance.start();
    const fallbackUrl = `http://127.0.0.1:${fallbackPort}`;
    try {
      assert.strictEqual(fallbackInstance.database.isMysql, false, 'Expected fallback to SQLite when MySQL fails');
      const healthRes = await fetch(`${fallbackUrl}/api/health`);
      assert.strictEqual(healthRes.status, 200);
      const fbJar = createCookieJar();
      await apiJson(fallbackUrl, '/api/payments/config', {}, fbJar);
      const fbGuest = await startGuest(fallbackUrl, fbJar, 'Fallback User', 'other');
      assert.strictEqual(fbGuest.fullName, 'Fallback User');
    } finally {
      await fallbackInstance.stop();
    }
    console.log('[PASS] Unreachable MySQL/TiDB cleanly falls back to SQLite');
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
