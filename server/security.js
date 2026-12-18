'use strict';

const crypto = require('crypto');

const CSRF_COOKIE_NAME = 'lumicall_csrf';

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

function safeTokenEqual(a, b) {
  if (!a || !b || typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function getAllowedOrigins(req, config) {
  const allowed = new Set(config.allowedOrigins || []);
  const host = String(req.headers.host || '').trim();
  if (host) {
    const proto = req.secure || req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http';
    allowed.add(`${proto}://${host}`);
  }
  return allowed;
}

function blockSourceMapsMiddleware(req, res, next) {
  if (req.path.toLowerCase().endsWith('.map')) {
    return res.status(404).end();
  }
  return next();
}

function securityHeadersMiddleware(config) {
  const csp = [
    "default-src 'self'",
    "script-src 'self' https://checkout.razorpay.com",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "media-src 'self' blob:",
    "connect-src 'self' ws: wss: https://api.razorpay.com https://lumberjack.razorpay.com",
    "frame-src https://api.razorpay.com https://checkout.razorpay.com",
    "object-src 'none'",
    "base-uri 'self'",
    "frame-ancestors 'none'",
    "form-action 'self'"
  ].join('; ');

  return (req, res, next) => {
    res.setHeader('Content-Security-Policy', csp);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(self), microphone=(self), geolocation=(), payment=(self)');

    if (req.secure || req.headers['x-forwarded-proto'] === 'https' || config.nodeEnv === 'production') {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    return next();
  };
}

function strictCorsMiddleware(config) {
  return (req, res, next) => {
    const originHeader = req.headers.origin;
    if (!originHeader) {
      if (req.method === 'OPTIONS') return res.status(204).end();
      return next();
    }

    const origin = String(originHeader).trim().replace(/\/+$/, '');
    const allowed = getAllowedOrigins(req, config);

    if (!allowed.has(origin)) {
      return res.status(403).json({ error: 'Origin not allowed.' });
    }

    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-CSRF-Token');
    res.setHeader('Vary', 'Origin');

    if (req.method === 'OPTIONS') {
      return res.status(204).end();
    }
    return next();
  };
}

function csrfCookieMiddleware(config) {
  return (req, res, next) => {
    const cookies = parseCookies(req.headers.cookie);
    let token = cookies[CSRF_COOKIE_NAME];
    if (!token || token.length < 32) {
      token = crypto.randomBytes(24).toString('hex');
      const isSecure = Boolean(
        req.secure || req.headers['x-forwarded-proto'] === 'https' || config.nodeEnv === 'production'
      );
      res.cookie(CSRF_COOKIE_NAME, token, {
        httpOnly: false,
        sameSite: 'lax',
        secure: isSecure,
        path: '/'
      });
    }
    req.csrfToken = token;
    return next();
  };
}

function csrfProtectionMiddleware(config) {
  const safeMethods = new Set(['GET', 'HEAD', 'OPTIONS']);

  return (req, res, next) => {
    if (safeMethods.has(req.method)) return next();
    if (req.originalUrl === '/api/payments/webhook' || req.path === '/payments/webhook') {
      return next();
    }

    const allowed = getAllowedOrigins(req, config);
    const originHeader = req.headers.origin;
    if (originHeader) {
      const normalizedOrigin = String(originHeader).trim().replace(/\/+$/, '');
      if (!allowed.has(normalizedOrigin)) {
        return res.status(403).json({ error: 'CSRF origin check failed.' });
      }
    } else if (req.headers.referer) {
      try {
        const refOrigin = new URL(req.headers.referer).origin;
        if (!allowed.has(refOrigin)) {
          return res.status(403).json({ error: 'CSRF referer check failed.' });
        }
      } catch {
        return res.status(403).json({ error: 'Invalid referer header.' });
      }
    }

    const cookies = parseCookies(req.headers.cookie);
    const cookieToken = cookies[CSRF_COOKIE_NAME];
    const headerToken = String(req.headers['x-csrf-token'] || '');

    if (!cookieToken || !headerToken || !safeTokenEqual(cookieToken, headerToken)) {
      return res.status(403).json({ error: 'Invalid or missing CSRF token.' });
    }

    return next();
  };
}

function createRateLimiter({ windowMs, max, message, enabled = true }) {
  const hits = new Map();

  const cleanup = setInterval(() => {
    const cutoff = Date.now() - windowMs;
    for (const [key, timestamps] of hits.entries()) {
      const fresh = timestamps.filter((t) => t > cutoff);
      if (fresh.length === 0) hits.delete(key);
      else hits.set(key, fresh);
    }
  }, Math.min(windowMs, 60000));
  cleanup.unref();

  return (req, res, next) => {
    if (!enabled) return next();

    const ip = req.ip || req.socket?.remoteAddress || 'unknown';
    const now = Date.now();
    const cutoff = now - windowMs;
    const timestamps = (hits.get(ip) || []).filter((t) => t > cutoff);

    if (timestamps.length >= max) {
      const oldest = timestamps[0];
      const retryAfterSec = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      return res.status(429).json({
        error: message || 'Too many requests. Please try again shortly.'
      });
    }

    timestamps.push(now);
    hits.set(ip, timestamps);
    return next();
  };
}

function isAllowedWsOrigin(req, config) {
  const originHeader = req.headers.origin;
  if (!originHeader) return true;
  const origin = String(originHeader).trim().replace(/\/+$/, '');
  const allowed = getAllowedOrigins(req, config);
  return allowed.has(origin);
}

function errorHandlerMiddleware(config) {
  return (err, req, res, next) => {
    if (res.headersSent) return next(err);

    if (err && (err.type === 'entity.parse.failed' || (err instanceof SyntaxError && err.status === 400))) {
      return res.status(400).json({ error: 'Malformed JSON request body.' });
    }

    if (config.nodeEnv !== 'test') {
      console.error(`[Error] ${req.method} ${req.path}: ${err?.message || 'Internal error'}`);
    }

    return res.status(500).json({ error: 'An internal server error occurred.' });
  };
}

module.exports = {
  CSRF_COOKIE_NAME,
  parseCookies,
  blockSourceMapsMiddleware,
  securityHeadersMiddleware,
  strictCorsMiddleware,
  csrfCookieMiddleware,
  csrfProtectionMiddleware,
  createRateLimiter,
  isAllowedWsOrigin,
  errorHandlerMiddleware
};
