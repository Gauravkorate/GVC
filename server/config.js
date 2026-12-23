'use strict';

const path = require('path');
const crypto = require('crypto');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

function loadConfig(overrides = {}) {
  const port = Number(overrides.port ?? process.env.PORT ?? 3000);
  const dailyCallLimit = Math.max(1, Number(overrides.dailyCallLimit ?? process.env.DAILY_CALL_LIMIT ?? 11));
  const cooldownHours = Math.max(1, Number(overrides.cooldownHours ?? process.env.COOLDOWN_HOURS ?? 24));
  const passDurationDays = Math.max(1, Number(overrides.passDurationDays ?? process.env.PASS_DURATION_DAYS ?? 30));
  const searchTimeoutMs = Math.max(100, Number(overrides.searchTimeoutMs ?? process.env.SEARCH_TIMEOUT_MS ?? 20000));
  const paymentAmountInr = Math.max(1, Number(overrides.paymentAmountInr ?? process.env.PAYMENT_AMOUNT_INR ?? 99));
  const razorpayKeyId = String(overrides.razorpayKeyId ?? process.env.RAZORPAY_KEY_ID ?? '').trim();
  const razorpayKeySecret = String(overrides.razorpayKeySecret ?? process.env.RAZORPAY_KEY_SECRET ?? '').trim();

  const turnUrl = String(overrides.turnUrl ?? process.env.TURN_URL ?? '').trim();
  const turnUsername = String(overrides.turnUsername ?? process.env.TURN_USERNAME ?? '').trim();
  const turnCredential = String(overrides.turnCredential ?? process.env.TURN_CREDENTIAL ?? '').trim();

  const dbHost = String(overrides.dbHost ?? process.env.DB_HOST ?? '').trim();
  const dbPort = Number(overrides.dbPort ?? process.env.DB_PORT ?? 4000);
  const dbName = String(overrides.dbName ?? process.env.DB_DATABASE ?? '').trim();
  const dbUser = String(overrides.dbUser ?? process.env.DB_USERNAME ?? '').trim();
  let dbPassword = String(overrides.dbPassword ?? process.env.DB_PASSWORD ?? '').trim();
  if (
    (dbPassword.startsWith('"') && dbPassword.endsWith('"')) ||
    (dbPassword.startsWith("'") && dbPassword.endsWith("'"))
  ) {
    dbPassword = dbPassword.slice(1, -1);
  }
  const dbSsl = String(overrides.dbSsl ?? process.env.DB_SSL ?? 'true').toLowerCase() !== 'false';

  const razorpayWebhookSecret = String(
    overrides.razorpayWebhookSecret ?? process.env.RAZORPAY_WEBHOOK_SECRET ?? ''
  ).trim();
  const upiGatewayUrl = String(overrides.upiGatewayUrl ?? process.env.UPI_GATEWAY_URL ?? '').trim().replace(/\/+$/, '');
  const upiGatewayApiKey = String(overrides.upiGatewayApiKey ?? process.env.UPI_GATEWAY_API_KEY ?? '').trim();
  const upiGatewayApiSecret = String(overrides.upiGatewayApiSecret ?? process.env.UPI_GATEWAY_API_SECRET ?? '').trim();
  const upiGatewayWebhookSecret = String(
    overrides.upiGatewayWebhookSecret ?? process.env.UPI_GATEWAY_WEBHOOK_SECRET ?? ''
  ).trim();
  const appBaseUrl = String(overrides.appBaseUrl ?? process.env.APP_BASE_URL ?? '').trim().replace(/\/+$/, '');
  const allowedOriginsRaw = String(
    overrides.allowedOrigins ?? process.env.ALLOWED_ORIGINS ?? ''
  ).trim();
  const allowedOrigins = allowedOriginsRaw
    ? allowedOriginsRaw.split(',').map((o) => o.trim().replace(/\/+$/, '')).filter(Boolean)
    : [];
  const allowDemoPaymentsInProd =
    String(overrides.allowDemoPaymentsInProd ?? process.env.ALLOW_DEMO_PAYMENTS ?? '').toLowerCase() === 'true';
  const enableRateLimiting = overrides.enableRateLimiting !== undefined
    ? Boolean(overrides.enableRateLimiting)
    : true;
  const authRateLimitMax = Math.max(1, Number(overrides.authRateLimitMax ?? 15));
  const nodeEnv = overrides.nodeEnv ?? process.env.NODE_ENV ?? 'development';

  const rawSecret = overrides.sessionSecret ?? process.env.SESSION_SECRET;
  const sessionSecret = String(
    rawSecret ||
    (nodeEnv === 'production' ? '' : crypto.randomBytes(32).toString('hex'))
  ).trim();

  if (
    nodeEnv === 'production' &&
    (!sessionSecret || sessionSecret.length < 32 || sessionSecret === 'replace-with-long-random-hex-secret')
  ) {
    throw new Error('SESSION_SECRET must be set to a random string of at least 32 characters in production.');
  }

  return {
    port,
    nodeEnv,
    sessionSecret,
    dailyCallLimit,
    cooldownMs: cooldownHours * 60 * 60 * 1000,
    passDurationDays,
    passDurationMs: passDurationDays * 24 * 60 * 60 * 1000,
    searchTimeoutMs,
    paymentAmountInr,
    paymentAmountPaise: paymentAmountInr * 100,
    razorpayKeyId,
    razorpayKeySecret,
    razorpayWebhookSecret,
    isRazorpayEnabled: Boolean(razorpayKeyId && razorpayKeySecret),
    upiGatewayUrl,
    upiGatewayApiKey,
    upiGatewayApiSecret,
    upiGatewayWebhookSecret,
    appBaseUrl,
    isUpiGatewayEnabled: Boolean(upiGatewayUrl && upiGatewayApiKey && upiGatewayApiSecret),
    allowDemoPaymentsInProd,
    allowedOrigins,
    enableRateLimiting,
    authRateLimitMax,
    dbHost,
    dbPort,
    dbName,
    dbUser,
    dbPassword,
    dbSsl,
    useMysql: Boolean(dbHost && dbName && dbUser && dbPassword),
    turnConfig: turnUrl
      ? { urls: turnUrl, username: turnUsername, credential: turnCredential }
      : null,
    dbPath: overrides.dbPath ?? path.join(__dirname, '..', 'data', 'lumicall.db')
  };
}

module.exports = { loadConfig };
