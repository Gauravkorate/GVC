'use strict';

const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

function createDatabase(config) {
  const dir = path.dirname(config.dbPath);
  fs.mkdirSync(dir, { recursive: true });

  const db = new DatabaseSync(config.dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      full_name TEXT NOT NULL,
      phone TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      gender TEXT NOT NULL,
      is_adult INTEGER NOT NULL DEFAULT 1,
      has_paid INTEGER NOT NULL DEFAULT 0,
      paid_at INTEGER,
      daily_call_count INTEGER NOT NULL DEFAULT 0,
      cooldown_until INTEGER,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS otp_codes (
      phone TEXT PRIMARY KEY,
      code_hash TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      verified_token TEXT,
      verified_until INTEGER,
      sent_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS payments (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      order_id TEXT UNIQUE NOT NULL,
      provider_payment_id TEXT,
      amount_paise INTEGER NOT NULL,
      currency TEXT NOT NULL DEFAULT 'INR',
      mode TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      verified_at INTEGER,
      FOREIGN KEY (user_id) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS call_logs (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL,
      caller_id TEXT NOT NULL,
      callee_id TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      ended_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS reports (
      id TEXT PRIMARY KEY,
      reporter_id TEXT NOT NULL,
      reported_user_id TEXT NOT NULL,
      room_id TEXT,
      reason TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS webhook_events (
      event_id TEXT PRIMARY KEY,
      processed_at INTEGER NOT NULL
    );
  `);

  // Safe local dev migration if an existing DB has the older email-based users table
  const userColumns = db.prepare('PRAGMA table_info(users)').all();
  const hasPhoneColumn = userColumns.some((col) => col.name === 'phone');
  if (!hasPhoneColumn) {
    db.exec(`
      PRAGMA foreign_keys = OFF;
      DROP TABLE IF EXISTS payments;
      DROP TABLE IF EXISTS users;
      CREATE TABLE users (
        id TEXT PRIMARY KEY,
        full_name TEXT NOT NULL,
        phone TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        gender TEXT NOT NULL,
        is_adult INTEGER NOT NULL DEFAULT 1,
        has_paid INTEGER NOT NULL DEFAULT 0,
        paid_at INTEGER,
        daily_call_count INTEGER NOT NULL DEFAULT 0,
        cooldown_until INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE payments (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        order_id TEXT UNIQUE NOT NULL,
        provider_payment_id TEXT,
        amount_paise INTEGER NOT NULL,
        currency TEXT NOT NULL DEFAULT 'INR',
        mode TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        verified_at INTEGER,
        FOREIGN KEY (user_id) REFERENCES users(id)
      );
      PRAGMA foreign_keys = ON;
    `);
  }

  const stmts = {
    getUserById: db.prepare('SELECT * FROM users WHERE id = ?'),
    getUserByPhone: db.prepare('SELECT * FROM users WHERE phone = ?'),
    insertUser: db.prepare(`
      INSERT INTO users (id, full_name, phone, password_hash, gender, is_adult, has_paid, daily_call_count, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?)
    `),
    upsertOtp: db.prepare(`
      INSERT INTO otp_codes (phone, code_hash, expires_at, attempts, verified_token, verified_until, sent_at)
      VALUES (?, ?, ?, 0, NULL, NULL, ?)
      ON CONFLICT(phone) DO UPDATE SET
        code_hash = excluded.code_hash,
        expires_at = excluded.expires_at,
        attempts = 0,
        verified_token = NULL,
        verified_until = NULL,
        sent_at = excluded.sent_at
    `),
    getOtpByPhone: db.prepare('SELECT * FROM otp_codes WHERE phone = ?'),
    incrementOtpAttempts: db.prepare('UPDATE otp_codes SET attempts = attempts + 1 WHERE phone = ?'),
    markOtpVerified: db.prepare('UPDATE otp_codes SET verified_token = ?, verified_until = ? WHERE phone = ?'),
    deleteOtpByPhone: db.prepare('DELETE FROM otp_codes WHERE phone = ?'),
    getLimitState: db.prepare('SELECT daily_call_count, cooldown_until FROM users WHERE id = ?'),
    resetCooldown: db.prepare('UPDATE users SET daily_call_count = 0, cooldown_until = NULL WHERE id = ?'),
    setCooldown: db.prepare('UPDATE users SET cooldown_until = ? WHERE id = ?'),
    incrementCallCount: db.prepare('UPDATE users SET daily_call_count = daily_call_count + 1 WHERE id = ?'),
    insertPayment: db.prepare(`
      INSERT INTO payments (id, user_id, order_id, amount_paise, currency, mode, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `),
    getPaymentByOrderAndUser: db.prepare('SELECT * FROM payments WHERE order_id = ? AND user_id = ?'),
    getPaymentByOrderId: db.prepare('SELECT * FROM payments WHERE order_id = ?'),
    markPaymentPaid: db.prepare(`
      UPDATE payments SET status = 'paid', provider_payment_id = ?, verified_at = ? WHERE id = ?
    `),
    markUserPaid: db.prepare('UPDATE users SET has_paid = 1, paid_at = ? WHERE id = ?'),
    insertCallLog: db.prepare(`
      INSERT INTO call_logs (id, room_id, caller_id, callee_id, started_at)
      VALUES (?, ?, ?, ?, ?)
    `),
    endCallLog: db.prepare('UPDATE call_logs SET ended_at = ? WHERE room_id = ? AND ended_at IS NULL'),
    insertReport: db.prepare(`
      INSERT INTO reports (id, reporter_id, reported_user_id, room_id, reason, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `),
    insertWebhookEvent: db.prepare(`
      INSERT OR IGNORE INTO webhook_events (event_id, processed_at)
      VALUES (?, ?)
    `)
  };

  function checkAndRefreshCooldown(userId) {
    const row = stmts.getLimitState.get(userId);
    if (!row) {
      return { inCooldown: false, cooldownUntil: null };
    }

    const now = Date.now();
    if (row.cooldown_until && now >= row.cooldown_until) {
      stmts.resetCooldown.run(userId);
      return { inCooldown: false, cooldownUntil: null };
    }

    if (row.cooldown_until && now < row.cooldown_until) {
      return { inCooldown: true, cooldownUntil: row.cooldown_until };
    }

    if (!row.cooldown_until && row.daily_call_count >= config.dailyCallLimit) {
      const until = now + config.cooldownMs;
      stmts.setCooldown.run(until, userId);
      return { inCooldown: true, cooldownUntil: until };
    }

    return { inCooldown: false, cooldownUntil: null };
  }

  function recordMatchedCall(userId) {
    stmts.incrementCallCount.run(userId);
  }

  function finalizeCallForLimit(userId) {
    const row = stmts.getLimitState.get(userId);
    if (!row) {
      return { inCooldown: false, cooldownUntil: null };
    }
    const now = Date.now();
    if (row.cooldown_until && now < row.cooldown_until) {
      return { inCooldown: true, cooldownUntil: row.cooldown_until };
    }
    if (row.daily_call_count >= config.dailyCallLimit && !row.cooldown_until) {
      const until = now + config.cooldownMs;
      stmts.setCooldown.run(until, userId);
      return { inCooldown: true, cooldownUntil: until };
    }
    return { inCooldown: false, cooldownUntil: null };
  }

  function sanitizeUser(userRow) {
    if (!userRow) return null;
    const status = checkAndRefreshCooldown(userRow.id);
    // Intentionally never expose daily_call_count or dailyCallLimit to any client.
    return {
      id: userRow.id,
      fullName: userRow.full_name,
      phone: userRow.phone,
      gender: userRow.gender,
      hasPaid: Boolean(userRow.has_paid),
      accessStatus: status.inCooldown ? 'cooldown' : 'ready',
      cooldownUntil: status.cooldownUntil
    };
  }

  return {
    db,
    stmts,
    checkAndRefreshCooldown,
    recordMatchedCall,
    finalizeCallForLimit,
    sanitizeUser,
    close() {
      db.close();
    }
  };
}

module.exports = { createDatabase };
