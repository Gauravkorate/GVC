'use strict';

const path = require('path');
const crypto = require('crypto');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

function loadConfig(overrides = {}) {
  const port = Number(overrides.port ?? process.env.PORT ?? 3000);
  const dailyCallLimit = Math.max(1, Number(overrides.dailyCallLimit ?? process.env.DAILY_CALL_LIMIT ?? 11));
  const cooldownHours = Math.max(1, Number(overrides.cooldownHours ?? process.env.COOLDOWN_HOURS ?? 24));
  const searchTimeoutMs = Math.max(100, Number(overrides.searchTimeoutMs ?? process.env.SEARCH_TIMEOUT_MS ?? 20000));
  const paymentAmountInr = Math.max(1, Number(overrides.paymentAmountInr ?? process.env.PAYMENT_AMOUNT_INR ?? 99));
  const razorpayKeyId = String(overrides.razorpayKeyId ?? process.env.RAZORPAY_KEY_ID ?? '').trim();
  const razorpayKeySecret = String(overrides.razorpayKeySecret ?? process.env.RAZORPAY_KEY_SECRET ?? '').trim();

  const turnUrl = String(overrides.turnUrl ?? process.env.TURN_URL ?? '').trim();
  const turnUsername = String(overrides.turnUsername ?? process.env.TURN_USERNAME ?? '').trim();
  const turnCredential = String(overrides.turnCredential ?? process.env.TURN_CREDENTIAL ?? '').trim();

  const twilioAccountSid = String(overrides.twilioAccountSid ?? process.env.TWILIO_ACCOUNT_SID ?? '').trim();
  const twilioAuthToken = String(overrides.twilioAuthToken ?? process.env.TWILIO_AUTH_TOKEN ?? '').trim();
  const twilioFromNumber = String(overrides.twilioFromNumber ?? process.env.TWILIO_FROM_NUMBER ?? '').trim();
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
  const otpResendCooldownMs = Number(
    overrides.otpResendCooldownMs ?? (nodeEnv === 'test' ? 0 : 30000)
  );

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
    twilioAccountSid,
    twilioAuthToken,
    twilioFromNumber,
    isSmsEnabled: Boolean(twilioAccountSid && twilioAuthToken && twilioFromNumber),
    otpResendCooldownMs,
    turnConfig: turnUrl
      ? { urls: turnUrl, username: turnUsername, credential: turnCredential }
      : null,
    dbPath: overrides.dbPath ?? path.join(__dirname, '..', 'data', 'lumicall.db')
  };
}

module.exports = { loadConfig };
