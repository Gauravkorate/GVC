'use strict';

const http = require('http');
const path = require('path');
const express = require('express');

const { loadConfig } = require('./config');
const { createDatabase } = require('./db');
const { createAuthModule } = require('./auth');
const { createPaymentsModule } = require('./payments');
const { attachMatchmaking } = require('./matchmaking');
const {
  blockSourceMapsMiddleware,
  securityHeadersMiddleware,
  strictCorsMiddleware,
  csrfCookieMiddleware,
  csrfProtectionMiddleware,
  createRateLimiter,
  errorHandlerMiddleware
} = require('./security');

function createAppServer(configOverrides = {}) {
  const config = loadConfig(configOverrides);
  const database = createDatabase(config);
  const auth = createAuthModule(config, database);
  const payments = createPaymentsModule(config, database, auth.requireAuth);

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  app.use(blockSourceMapsMiddleware);
  app.use(securityHeadersMiddleware(config));
  app.use(strictCorsMiddleware(config));
  app.use(csrfCookieMiddleware(config));

  // Raw body webhook must be mounted BEFORE express.json() for HMAC signature verification
  app.post(
    '/api/payments/webhook',
    express.raw({ type: 'application/json', limit: '256kb' }),
    payments.handleWebhook
  );

  app.use(express.json({ limit: '100kb' }));

  const apiGeneralLimiter = createRateLimiter({
    windowMs: 60 * 1000,
    max: 120,
    enabled: config.enableRateLimiting
  });

  app.use('/api', apiGeneralLimiter, csrfProtectionMiddleware(config));

  // Public static assets with proper PWA MIME/cache rules and Range support for /ads/*.mp4
  const publicDir = path.join(__dirname, '..', 'public');
  app.use(express.static(publicDir, {
    setHeaders(res, filePath) {
      if (filePath.endsWith('.webmanifest')) {
        res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
      } else if (filePath.endsWith(`${path.sep}sw.js`) || filePath.endsWith('/sw.js')) {
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      }
    }
  }));

  app.get('/api/health', (req, res) => {
    res.json({ ok: true });
  });

  app.get('/terms', (req, res) => {
    return res.sendFile(path.join(publicDir, 'terms.html'));
  });

  app.get('/api/rtc-config', auth.requireAuth, (req, res) => {
    if (!req.user.hasPaid) {
      return res.status(403).json({ error: 'Complete the ₹99 access pass first.' });
    }
    const iceServers = [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun1.l.google.com:19302' }
    ];
    if (config.turnConfig) {
      iceServers.push(config.turnConfig);
    }
    return res.json({ iceServers });
  });

  app.use('/api/auth', auth.router);
  app.use('/api/payments', payments.router);

  // Fallback to index.html for unknown non-API GET routes
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api/') || req.path === '/ws') {
      return next();
    }
    return res.sendFile(path.join(publicDir, 'index.html'));
  });

  app.use(errorHandlerMiddleware(config));

  const server = http.createServer(app);
  const wss = attachMatchmaking(server, config, database, auth);

  return {
    app,
    server,
    wss,
    config,
    database,
    async start() {
      await database.init();
      return new Promise((resolve) => {
        server.listen(config.port, '0.0.0.0', () => {
          const addr = server.address();
          resolve(addr && typeof addr === 'object' ? addr.port : config.port);
        });
      });
    },
    stop() {
      return new Promise((resolve) => {
        wss.clients.forEach((client) => client.terminate());
        wss.close(() => {
          server.close(() => {
            Promise.resolve(database.close()).then(resolve, resolve);
          });
        });
      });
    }
  };
}

if (require.main === module) {
  const instance = createAppServer();
  instance.start().then((port) => {
    const dbKind = instance.database.isMysql ? 'MySQL/TiDB Cloud' : 'local SQLite';
    console.log(`GirlVcallAI PWA server running at http://localhost:${port} (${dbKind})`);
  }).catch((err) => {
    console.error('Failed to start GirlVcallAI server:', err?.message || err);
    process.exit(1);
  });
}

module.exports = { createAppServer };
