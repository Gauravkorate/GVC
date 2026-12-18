'use strict';

const crypto = require('crypto');
const express = require('express');
const { createRateLimiter } = require('./security');

const SESSION_COOKIE_NAME = 'lumicall_session';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const OTP_TTL_MS = 5 * 60 * 1000;
const VERIFIED_TOKEN_TTL_MS = 10 * 60 * 1000;
const MAX_OTP_ATTEMPTS = 5;
const PASSWORD_REGEX = /^(?=.*\d)(?=.*[a-z])(?=.*[A-Z])(?=.*[\W_]).{8,}$/;
const OTP_CODE_REGEX = /^\d{6}$/;
const ALLOWED_GENDERS = new Set(['male', 'female', 'other']);
const DUMMY_PASSWORD_HASH = `${'0'.repeat(32)}:${'0'.repeat(128)}`;

function normalizePhone(raw) {
  const cleaned = String(raw || '').trim().replace(/[\s\-()]/g, '');
  if (!cleaned) return null;
  if (/^[6-9]\d{9}$/.test(cleaned)) {
    return `+91${cleaned}`;
  }
  if (/^91[6-9]\d{9}$/.test(cleaned)) {
    return `+${cleaned}`;
  }
  if (/^\+[1-9]\d{7,14}$/.test(cleaned)) {
    return cleaned;
  }
  return null;
}

function hashOtpCode(code) {
  return crypto.createHash('sha256').update(String(code), 'utf8').digest('hex');
}

function safeHexEqual(a, b) {
  if (!a || !b || typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
  const parts = String(storedHash || '').split(':');
  if (parts.length !== 2) return false;
  const [salt, keyHex] = parts;
  const derived = crypto.scryptSync(password, salt, 64);
  const storedBuf = Buffer.from(keyHex, 'hex');
  if (derived.length !== storedBuf.length) return false;
  return crypto.timingSafeEqual(derived, storedBuf);
}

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
  function parseSessionFromCookieHeader(cookieHeader) {
    const cookies = parseCookies(cookieHeader);
    const token = cookies[SESSION_COOKIE_NAME];
    const session = verifySessionToken(token, config.sessionSecret);
    if (!session) return null;
    const userRow = database.stmts.getUserById.get(session.uid);
    return userRow || null;
  }

  function setSessionCookie(req, res, userId) {
    const token = createSessionToken(userId, config.sessionSecret);
    const isSecure = Boolean(req.secure || req.headers['x-forwarded-proto'] === 'https' || config.nodeEnv === 'production');
    res.cookie(SESSION_COOKIE_NAME, token, {
      httpOnly: true,
      sameSite: 'lax',
      secure: isSecure,
      maxAge: SESSION_TTL_MS,
      path: '/'
    });
  }

  function clearSessionCookie(req, res) {
    const isSecure = Boolean(req.secure || req.headers['x-forwarded-proto'] === 'https' || config.nodeEnv === 'production');
    res.clearCookie(SESSION_COOKIE_NAME, {
      httpOnly: true,
      sameSite: 'lax',
      secure: isSecure,
      path: '/'
    });
  }

  function requireAuth(req, res, next) {
    const userRow = parseSessionFromCookieHeader(req.headers.cookie);
    if (!userRow) {
      return res.status(401).json({ error: 'Authentication required.' });
    }
    req.userRow = userRow;
    req.user = database.sanitizeUser(userRow);
    return next();
  }

  const router = express.Router();
  const authStrictLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: config.authRateLimitMax,
    message: 'Too many authentication attempts. Please wait a few minutes before retrying.',
    enabled: config.enableRateLimiting
  });

  router.post('/send-otp', authStrictLimiter, async (req, res) => {
    const phone = normalizePhone(req.body?.phone);
    const purpose = String(req.body?.purpose || 'signup').trim();

    if (!phone) {
      return res.status(400).json({
        error: 'Please enter a valid 10-digit mobile number (or include country code like +91).'
      });
    }

    if (purpose === 'signup') {
      const existing = database.stmts.getUserByPhone.get(phone);
      if (existing) {
        return res.status(409).json({
          error: 'An account with this mobile number already exists. Please sign in.'
        });
      }
    }

    const now = Date.now();
    const prev = database.stmts.getOtpByPhone.get(phone);
    if (prev && config.otpResendCooldownMs > 0 && now - prev.sent_at < config.otpResendCooldownMs) {
      const waitSec = Math.ceil((config.otpResendCooldownMs - (now - prev.sent_at)) / 1000);
      return res.status(429).json({
        error: `Please wait ${waitSec} seconds before requesting another OTP.`
      });
    }

    const code = crypto.randomInt(100000, 1000000).toString();
    database.stmts.upsertOtp.run(phone, hashOtpCode(code), now + OTP_TTL_MS, now);

    const rawHost = String(req.headers.host || 'localhost').split(':')[0];
    const smsBody = `Your GirlVcallAI verification code is ${code}.\n\n@${rawHost} #${code}`;

    if (config.isSmsEnabled) {
      try {
        const authHeader = Buffer.from(
          `${config.twilioAccountSid}:${config.twilioAuthToken}`,
          'utf8'
        ).toString('base64');
        const params = new URLSearchParams({
          To: phone,
          From: config.twilioFromNumber,
          Body: smsBody
        });
        const smsRes = await fetch(
          `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(config.twilioAccountSid)}/Messages.json`,
          {
            method: 'POST',
            headers: {
              Authorization: `Basic ${authHeader}`,
              'Content-Type': 'application/x-www-form-urlencoded'
            },
            body: params.toString(),
            signal: AbortSignal.timeout(10000)
          }
        );
        if (!smsRes.ok) {
          return res.status(502).json({ error: 'Unable to send SMS verification code. Please try again.' });
        }
        return res.json({ ok: true, mode: 'sms', phone, expiresInSec: OTP_TTL_MS / 1000 });
      } catch {
        return res.status(502).json({ error: 'SMS provider connection failed. Please try again.' });
      }
    }

    if (config.nodeEnv !== 'test' && config.nodeEnv !== 'production') {
      console.log(`[OTP Demo] ${phone} -> ${code}`);
    }
    return res.json({
      ok: true,
      mode: 'demo',
      phone,
      demoOtp: code,
      expiresInSec: OTP_TTL_MS / 1000
    });
  });

  router.post('/verify-otp', authStrictLimiter, (req, res) => {
    const phone = normalizePhone(req.body?.phone);
    const otp = String(req.body?.otp || '').trim();

    if (!phone) {
      return res.status(400).json({ error: 'Please enter a valid mobile number.' });
    }
    if (!OTP_CODE_REGEX.test(otp)) {
      return res.status(400).json({ error: 'Please enter the 6-digit verification code.' });
    }

    const row = database.stmts.getOtpByPhone.get(phone);
    if (!row) {
      return res.status(400).json({ error: 'Please request a verification code first.' });
    }
    if (Date.now() > row.expires_at) {
      return res.status(400).json({ error: 'Verification code expired. Please request a new code.' });
    }
    if (row.attempts >= MAX_OTP_ATTEMPTS) {
      return res.status(429).json({ error: 'Too many invalid attempts. Please request a new code.' });
    }

    if (!safeHexEqual(hashOtpCode(otp), row.code_hash)) {
      database.stmts.incrementOtpAttempts.run(phone);
      return res.status(400).json({ error: 'Incorrect verification code. Please try again.' });
    }

    const verificationToken = crypto.randomBytes(24).toString('hex');
    database.stmts.markOtpVerified.run(verificationToken, Date.now() + VERIFIED_TOKEN_TTL_MS, phone);
    return res.json({ verified: true, phone, verificationToken });
  });

  router.post('/signup', authStrictLimiter, (req, res) => {
    const fullName = String(req.body?.fullName || '').trim();
    const phone = normalizePhone(req.body?.phone);
    const verificationToken = String(req.body?.verificationToken || '').trim();
    const password = String(req.body?.password || '');
    const gender = String(req.body?.gender || '').trim().toLowerCase();
    const isAdult = req.body?.isAdult === true;
    const acceptedTerms = req.body?.acceptedTerms === true;

    if (fullName.length < 2 || fullName.length > 80) {
      return res.status(400).json({ error: 'Please enter your full name (at least 2 characters).' });
    }
    if (!phone) {
      return res.status(400).json({ error: 'Please enter a valid mobile number.' });
    }
    if (!verificationToken) {
      return res.status(400).json({ error: 'Please verify your mobile number with the OTP code first.' });
    }

    const otpRow = database.stmts.getOtpByPhone.get(phone);
    if (
      !otpRow ||
      !otpRow.verified_token ||
      !otpRow.verified_until ||
      Date.now() > otpRow.verified_until ||
      !safeHexEqual(verificationToken, otpRow.verified_token)
    ) {
      return res.status(400).json({ error: 'Mobile verification expired or invalid. Please verify your OTP again.' });
    }

    if (!PASSWORD_REGEX.test(password)) {
      return res.status(400).json({
        error: 'Password must be at least 8 characters and include uppercase, lowercase, number, and symbol.'
      });
    }
    if (!ALLOWED_GENDERS.has(gender)) {
      return res.status(400).json({ error: 'Please select a valid gender option.' });
    }
    if (!isAdult || !acceptedTerms) {
      return res.status(400).json({ error: 'You must confirm you are 18+ and agree to the Terms & Conditions.' });
    }

    const existing = database.stmts.getUserByPhone.get(phone);
    if (existing) {
      return res.status(409).json({ error: 'An account with this mobile number already exists. Please sign in.' });
    }

    const id = crypto.randomUUID();
    const passwordHash = hashPassword(password);
    database.stmts.insertUser.run(id, fullName, phone, passwordHash, gender, 1, Date.now());
    database.stmts.deleteOtpByPhone.run(phone);

    const created = database.stmts.getUserById.get(id);
    setSessionCookie(req, res, id);
    return res.status(201).json({ user: database.sanitizeUser(created) });
  });

  router.post('/login', authStrictLimiter, (req, res) => {
    const phone = normalizePhone(req.body?.phone);
    const password = String(req.body?.password || '');

    if (!phone || !password) {
      return res.status(400).json({ error: 'Please enter your mobile number and password.' });
    }

    const userRow = database.stmts.getUserByPhone.get(phone);
    if (!userRow) {
      verifyPassword(password, DUMMY_PASSWORD_HASH);
      return res.status(401).json({ error: 'Invalid mobile number or password.' });
    }
    if (!verifyPassword(password, userRow.password_hash)) {
      return res.status(401).json({ error: 'Invalid mobile number or password.' });
    }

    setSessionCookie(req, res, userRow.id);
    return res.json({ user: database.sanitizeUser(userRow) });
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
