'use strict';

const crypto = require('crypto');
const express = require('express');
const { createRateLimiter } = require('./security');

const SESSION_COOKIE_NAME = 'lumicall_session';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const ALLOWED_GENDERS = new Set(['male', 'female', 'other']);

function createSessionToken(userId, secret) {
  const payload = Buffer.from(
    JSON.stringify({ uid: userId, exp: Date.now() + SESSION_TTL_MS }),
    'utf8'
  ).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifySessionToken(token, secret) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  const expectedSig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expectedBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expectedBuf.length) return null;
  if (!crypto.timingSafeEqual(sigBuf, expectedBuf)) return null;

  try {
    const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!decoded || !decoded.uid || typeof decoded.exp !== 'number') return null;
    if (Date.now() > decoded.exp) return null;
    return decoded;
  } catch {
    return null;
  }
}

function parseCookies(cookieHeader) {
  const map = Object.create(null);
  if (!cookieHeader || typeof cookieHeader !== 'string') return map;
  for (const pair of cookieHeader.split(';')) {
    const idx = pair.indexOf('=');
    if (idx === -1) continue;
    const key = pair.slice(0, idx).trim();
    const val = pair.slice(idx + 1).trim();
    try {
      map[key] = decodeURIComponent(val);
    } catch {
      map[key] = val;
    }
  }
  return map;
}

function createAuthModule(config, database) {
  async function parseSessionFromCookieHeader(cookieHeader) {
    const cookies = parseCookies(cookieHeader);
    const token = cookies[SESSION_COOKIE_NAME];
    const session = verifySessionToken(token, config.sessionSecret);
    if (!session) return null;
    return database.getUserById(session.uid);
  }

  function setSessionCookie(req, res, userId) {
    const token = createSessionToken(userId, config.sessionSecret);
    const isSecure = Boolean(
      req.secure || req.headers['x-forwarded-proto'] === 'https' || config.nodeEnv === 'production'
    );
    res.cookie(SESSION_COOKIE_NAME, token, {
      httpOnly: true,
      sameSite: 'lax',
      secure: isSecure,
      maxAge: SESSION_TTL_MS,
      path: '/'
    });
  }

  function clearSessionCookie(req, res) {
    const isSecure = Boolean(
      req.secure || req.headers['x-forwarded-proto'] === 'https' || config.nodeEnv === 'production'
    );
    res.clearCookie(SESSION_COOKIE_NAME, {
      httpOnly: true,
      sameSite: 'lax',
      secure: isSecure,
      path: '/'
    });
  }

  async function requireAuth(req, res, next) {
    try {
      const userRow = await parseSessionFromCookieHeader(req.headers.cookie);
      if (!userRow) {
        return res.status(401).json({ error: 'Please enter your details to continue.' });
      }
      req.userRow = userRow;
      req.user = await database.sanitizeUser(userRow);
      return next();
    } catch (err) {
      return next(err);
    }
  }

  const router = express.Router();
  const authStrictLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: config.authRateLimitMax,
    message: 'Too many requests. Please wait a few minutes before retrying.',
    enabled: config.enableRateLimiting
  });

  // Direct marketing flow: Name + Gender + 18+ & Terms agreement -> ₹99 UPI payment
  router.post('/start-session', authStrictLimiter, async (req, res, next) => {
    try {
      const fullName = String(req.body?.fullName || '').trim();
      const gender = String(req.body?.gender || '').trim().toLowerCase();
      const isAdult = req.body?.isAdult === true;
      const acceptedTerms = req.body?.acceptedTerms === true;

      if (fullName.length < 2 || fullName.length > 80) {
        return res.status(400).json({ error: 'Please enter your name (at least 2 characters).' });
      }
      if (!ALLOWED_GENDERS.has(gender)) {
        return res.status(400).json({ error: 'Please select a valid gender option.' });
      }
      if (!isAdult || !acceptedTerms) {
        return res.status(400).json({ error: 'You must confirm you are 18+ and agree to the Terms & Conditions.' });
      }

      // Reuse existing valid session cleanly if user resubmits
      const existing = await parseSessionFromCookieHeader(req.headers.cookie);
      if (existing) {
        await database.updateGuestProfile({ id: existing.id, fullName, gender });
        const refreshed = await database.getUserById(existing.id);
        setSessionCookie(req, res, refreshed.id);
        return res.json({ user: await database.sanitizeUser(refreshed) });
      }

      const id = crypto.randomUUID();
      await database.insertGuestUser({ id, fullName, gender, createdAt: Date.now() });
      const created = await database.getUserById(id);
      setSessionCookie(req, res, id);
      return res.status(201).json({ user: await database.sanitizeUser(created) });
    } catch (err) {
      return next(err);
    }
  });

  // Allow returning paid users to restore their ₹99 pass using their Order / Pass ID
  router.post('/restore-pass', authStrictLimiter, async (req, res, next) => {
    try {
      const orderId = String(req.body?.orderId || '').trim();
      if (!orderId || orderId.length > 128) {
        return res.status(400).json({ error: 'Please enter a valid Order / Pass ID.' });
      }

      const paymentRow = await database.getPaymentByOrderId(orderId);
      if (!paymentRow || paymentRow.status !== 'paid') {
        return res.status(404).json({ error: 'No active paid pass found for that Order ID.' });
      }

      const userRow = await database.getUserById(paymentRow.user_id);
      if (!userRow || !Number(userRow.has_paid)) {
        return res.status(404).json({ error: 'No active paid pass found for that Order ID.' });
      }
      if (!database.isPassActive(userRow)) {
        return res.status(403).json({
          error: 'Your 1-month pass has expired. Please renew for ₹99 to continue.'
        });
      }

      setSessionCookie(req, res, userRow.id);
      return res.json({ user: await database.sanitizeUser(userRow) });
    } catch (err) {
      return next(err);
    }
  });

  router.post('/logout', (req, res) => {
    clearSessionCookie(req, res);
    return res.json({ ok: true });
  });

  router.get('/me', requireAuth, (req, res) => {
    return res.json({ user: req.user });
  });

  return {
    router,
    requireAuth,
    parseSessionFromCookieHeader
  };
}

module.exports = { createAuthModule };
