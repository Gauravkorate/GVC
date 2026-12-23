'use strict';

const crypto = require('crypto');
const express = require('express');
const { createRateLimiter } = require('./security');

function createPaymentsModule(config, database, requireAuth) {
  const router = express.Router();
  const paymentLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: 20,
    message: 'Too many payment attempts. Please wait a few minutes.',
    enabled: config.enableRateLimiting
  });

  async function markOrderAsPaid(paymentRow, providerPaymentId) {
    const now = Date.now();
    await database.markPaymentPaid(providerPaymentId || `paid_${now}`, now, paymentRow.id);
    await database.markUserPaid(now, paymentRow.user_id);
  }

  router.get('/config', (req, res) => {
    const demoAllowed = config.nodeEnv !== 'production' || config.allowDemoPaymentsInProd;
    let mode = 'unavailable';
    if (config.isUpiGatewayEnabled) mode = 'upi_gateway';
    else if (config.isRazorpayEnabled) mode = 'razorpay';
    else if (demoAllowed) mode = 'demo';

    return res.json({
      amountInr: config.paymentAmountInr,
      amountPaise: config.paymentAmountPaise,
      passDurationDays: config.passDurationDays,
      currency: 'INR',
      mode,
      keyId: !config.isUpiGatewayEnabled && config.isRazorpayEnabled ? config.razorpayKeyId : null
    });
  });

  router.post('/create-order', paymentLimiter, requireAuth, async (req, res, next) => {
    try {
      if (req.user.hasPaid) {
        return res.json({ alreadyPaid: true, user: req.user });
      }

      const now = Date.now();

      if (config.isUpiGatewayEnabled) {
        try {
          const clientOrderId = `GVC_${crypto.randomBytes(6).toString('hex')}`;
          const payload = {
            amount: config.paymentAmountInr,
            client_order_id: clientOrderId
          };
          if (config.appBaseUrl && config.appBaseUrl.startsWith('https://')) {
            payload.redirect_url = `${config.appBaseUrl}/?payment=return`;
          }

          const response = await fetch(`${config.upiGatewayUrl}/api/v1/orders`, {
            method: 'POST',
            headers: {
              'X-Api-Key': config.upiGatewayApiKey,
              'X-Api-Secret': config.upiGatewayApiSecret,
              'Content-Type': 'application/json',
              'Accept': 'application/json'
            },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(10000)
          });

          const body = await response.json().catch(() => ({}));
          const orderData = body?.data;
          if (!response.ok || !body?.success || !orderData?.order_id) {
            return res.status(502).json({
              error: body?.message || 'Unable to create UPI payment order.'
            });
          }

          await database.insertPayment(
            crypto.randomUUID(),
            req.user.id,
            orderData.order_id,
            config.paymentAmountPaise,
            'INR',
            'upi_gateway',
            'created',
            now
          );

          return res.json({
            mode: 'upi_gateway',
            orderId: orderData.order_id,
            clientOrderId,
            amount: config.paymentAmountPaise,
            amountInr: config.paymentAmountInr,
            currency: 'INR',
            paymentUrl: orderData.payment_url || null,
            upiIntent: orderData.upi_intent || null,
            expiresAt: orderData.expires_at || null
          });
        } catch {
          return res.status(502).json({
            error: 'Unable to reach UPI payment gateway. Please try again.'
          });
        }
      }

      if (config.isRazorpayEnabled) {
        try {
          const authHeader = Buffer.from(
            `${config.razorpayKeyId}:${config.razorpayKeySecret}`,
            'utf8'
          ).toString('base64');

          const response = await fetch('https://api.razorpay.com/v1/orders', {
            method: 'POST',
            headers: {
              'Authorization': `Basic ${authHeader}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({
              amount: config.paymentAmountPaise,
              currency: 'INR',
              receipt: `rcpt_${req.user.id.slice(0, 12)}_${now}`,
              notes: { userId: req.user.id }
            }),
            signal: AbortSignal.timeout(10000)
          });

          const data = await response.json();
          if (!response.ok || !data.id) {
            return res.status(502).json({
              error: data?.error?.description || 'Unable to create Razorpay payment order.'
            });
          }

          await database.insertPayment(
            crypto.randomUUID(),
            req.user.id,
            data.id,
            config.paymentAmountPaise,
            'INR',
            'razorpay',
            'created',
            now
          );

          return res.json({
            mode: 'razorpay',
            keyId: config.razorpayKeyId,
            orderId: data.id,
            amount: data.amount,
            amountInr: config.paymentAmountInr,
            currency: data.currency || 'INR'
          });
        } catch {
          return res.status(502).json({
            error: 'Payment gateway connection failed. Please try again.'
          });
        }
      }

      // Demo / Sandbox mode when live gateways are not yet configured
      if (config.nodeEnv === 'production' && !config.allowDemoPaymentsInProd) {
        return res.status(503).json({
          error: 'Live payment gateway is not configured.'
        });
      }

      const demoOrderId = `order_demo_${crypto.randomBytes(8).toString('hex')}`;
      await database.insertPayment(
        crypto.randomUUID(),
        req.user.id,
        demoOrderId,
        config.paymentAmountPaise,
        'INR',
        'demo',
        'created',
        now
      );

      return res.json({
        mode: 'demo',
        orderId: demoOrderId,
        amount: config.paymentAmountPaise,
        amountInr: config.paymentAmountInr,
        currency: 'INR'
      });
    } catch (err) {
      return next(err);
    }
  });

  router.get('/status/:orderId', requireAuth, async (req, res, next) => {
    try {
      const orderId = String(req.params.orderId || '').trim();
      if (!orderId) {
        return res.status(400).json({ error: 'Missing order ID.' });
      }

      const paymentRow = await database.getPaymentByOrderAndUser(orderId, req.user.id);
      if (!paymentRow) {
        return res.status(404).json({ error: 'Payment order not found.' });
      }

      if (paymentRow.status === 'paid') {
        const updatedUser = await database.getUserById(req.user.id);
        return res.json({ paid: true, status: 'paid', user: await database.sanitizeUser(updatedUser) });
      }

      if (paymentRow.mode === 'upi_gateway' && config.isUpiGatewayEnabled) {
        try {
          const response = await fetch(
            `${config.upiGatewayUrl}/api/v1/orders/${encodeURIComponent(orderId)}`,
            {
              method: 'GET',
              headers: {
                'X-Api-Key': config.upiGatewayApiKey,
                'X-Api-Secret': config.upiGatewayApiSecret,
                'Accept': 'application/json'
              },
              signal: AbortSignal.timeout(10000)
            }
          );

          const body = await response.json().catch(() => ({}));
          const remoteStatus = String(body?.data?.status || '').toLowerCase();
          if (response.ok && remoteStatus === 'paid') {
            const utr = String(body?.data?.utr || body?.data?.txn_id || '').trim();
            await markOrderAsPaid(paymentRow, utr || `upi_${orderId}`);
            const updatedUser = await database.getUserById(req.user.id);
            return res.json({ paid: true, status: 'paid', user: await database.sanitizeUser(updatedUser) });
          }
          return res.json({ paid: false, status: remoteStatus || paymentRow.status });
        } catch {
          return res.json({ paid: false, status: paymentRow.status });
        }
      }

      return res.json({ paid: false, status: paymentRow.status });
    } catch (err) {
      return next(err);
    }
  });

  router.post('/verify', paymentLimiter, requireAuth, async (req, res, next) => {
    try {
      const orderId = String(req.body?.orderId || '').trim();
      const paymentId = String(req.body?.paymentId || '').trim();
      const signature = String(req.body?.signature || '').trim();

      if (!orderId) {
        return res.status(400).json({ error: 'Missing payment order ID.' });
      }

      const paymentRow = await database.getPaymentByOrderAndUser(orderId, req.user.id);
      if (!paymentRow) {
        return res.status(404).json({ error: 'Payment order not found for your account.' });
      }

      if (paymentRow.status === 'paid') {
        const updatedUser = await database.getUserById(req.user.id);
        return res.json({ verified: true, user: await database.sanitizeUser(updatedUser) });
      }

      if (paymentRow.mode === 'razorpay') {
        if (!paymentId || !signature || !config.isRazorpayEnabled) {
          return res.status(400).json({ error: 'Invalid payment verification payload.' });
        }
        const expected = crypto
          .createHmac('sha256', config.razorpayKeySecret)
          .update(`${orderId}|${paymentId}`)
          .digest('hex');

        const sigBuf = Buffer.from(signature, 'utf8');
        const expBuf = Buffer.from(expected, 'utf8');
        if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
          return res.status(400).json({ error: 'Payment signature verification failed.' });
        }
      } else if (paymentRow.mode === 'demo') {
        if (config.isRazorpayEnabled || (config.nodeEnv === 'production' && !config.allowDemoPaymentsInProd)) {
          return res.status(403).json({ error: 'Demo payment cannot be verified in this environment.' });
        }
      } else {
        return res.status(400).json({ error: 'Unsupported payment mode.' });
      }

      const finalPaymentId = paymentId || `pay_demo_${crypto.randomBytes(6).toString('hex')}`;
      await markOrderAsPaid(paymentRow, finalPaymentId);

      const updatedUser = await database.getUserById(req.user.id);
      return res.json({ verified: true, user: await database.sanitizeUser(updatedUser) });
    } catch (err) {
      return next(err);
    }
  });

  async function handleUpiGatewayWebhook(req, res, rawBody) {
    if (!config.upiGatewayWebhookSecret) {
      return res.status(503).json({ error: 'UPI Gateway webhook secret not configured.' });
    }

    const header = String(req.headers['x-signature'] || '').trim();
    const match = /^t=(\d+),v1=([a-f0-9]{64})$/.exec(header);
    if (!match) {
      return res.status(401).json({ error: 'Invalid webhook signature format.' });
    }

    const timestampSec = Number(match[1]);
    const providedHex = match[2];
    const nowSec = Math.floor(Date.now() / 1000);
    if (!Number.isFinite(timestampSec) || Math.abs(nowSec - timestampSec) > 300) {
      return res.status(401).json({ error: 'Webhook timestamp outside 5-minute window.' });
    }

    const signedPayload = `${match[1]}.${rawBody.toString('utf8')}`;
    const expectedHex = crypto
      .createHmac('sha256', config.upiGatewayWebhookSecret)
      .update(signedPayload, 'utf8')
      .digest('hex');

    const sigBuf = Buffer.from(providedHex, 'utf8');
    const expBuf = Buffer.from(expectedHex, 'utf8');
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return res.status(401).json({ error: 'Invalid webhook signature.' });
    }

    let event;
    try {
      event = JSON.parse(rawBody.toString('utf8'));
    } catch {
      return res.status(400).json({ error: 'Invalid JSON webhook payload.' });
    }

    const eventId = String(event?.event_id || req.headers['x-event-id'] || '').trim();
    if (eventId) {
      const inserted = await database.insertWebhookEvent(eventId, Date.now());
      if (!inserted) {
        return res.json({ received: true, duplicate: true });
      }
    }

    const eventType = String(event?.event || '').trim();
    if (eventType === 'order.paid') {
      const orderObj = event?.data || event?.payload?.order || {};
      const orderId = String(orderObj?.order_id || event?.order_id || '').trim();
      const utr = String(orderObj?.utr || orderObj?.txn_id || '').trim();
      if (orderId) {
        const paymentRow = await database.getPaymentByOrderId(orderId);
        if (paymentRow && paymentRow.status !== 'paid') {
          await markOrderAsPaid(paymentRow, utr || `upi_wh_${orderId}`);
        }
      }
    }

    return res.json({ received: true });
  }

  async function handleWebhook(req, res, next) {
    try {
      const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');
      if (rawBody.length === 0) {
        return res.status(400).json({ error: 'Missing webhook body.' });
      }

      if (req.headers['x-signature']) {
        return await handleUpiGatewayWebhook(req, res, rawBody);
      }

      if (!config.razorpayWebhookSecret) {
        return res.status(503).json({ error: 'Webhook secret not configured.' });
      }

      const signature = String(req.headers['x-razorpay-signature'] || '').trim();
      if (!signature) {
        return res.status(400).json({ error: 'Missing webhook signature.' });
      }

      const expected = crypto
        .createHmac('sha256', config.razorpayWebhookSecret)
        .update(rawBody)
        .digest('hex');

      const sigBuf = Buffer.from(signature, 'utf8');
      const expBuf = Buffer.from(expected, 'utf8');
      if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
        return res.status(400).json({ error: 'Invalid webhook signature.' });
      }

      let event;
      try {
        event = JSON.parse(rawBody.toString('utf8'));
      } catch {
        return res.status(400).json({ error: 'Invalid JSON webhook payload.' });
      }

      if (event.event === 'payment.captured' || event.event === 'order.paid') {
        const paymentEntity = event.payload?.payment?.entity;
        const orderEntity = event.payload?.order?.entity;
        const orderId = String(paymentEntity?.order_id || orderEntity?.id || '').trim();
        const paymentId = String(paymentEntity?.id || '').trim();

        if (orderId) {
          const paymentRow = await database.getPaymentByOrderId(orderId);
          if (paymentRow && paymentRow.status !== 'paid') {
            const paidAmount = Number(paymentEntity?.amount ?? orderEntity?.amount_paid ?? paymentRow.amount_paise);
            if (paidAmount >= paymentRow.amount_paise) {
              await markOrderAsPaid(paymentRow, paymentId || `wh_${Date.now()}`);
            }
          }
        }
      }

      return res.json({ received: true });
    } catch (err) {
      return next(err);
    }
  }

  return {
    router,
    handleWebhook
  };
}

module.exports = { createPaymentsModule };
