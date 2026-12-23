'use strict';

const fs = require('fs');
const path = require('path');

function createDatabase(config) {
  let activeMysql = Boolean(config.useMysql);
  let pool = null;
  let sqliteDb = null;

  async function runQuery(sql, params = []) {
    if (activeMysql) {
      const [rows] = await pool.query(sql, params);
      return rows;
    }
    return sqliteDb.prepare(sql).all(...params);
  }

  async function runGet(sql, params = []) {
    if (activeMysql) {
      const [rows] = await pool.query(sql, params);
      return rows[0] || null;
    }
    return sqliteDb.prepare(sql).get(...params) || null;
  }

  async function runExec(sql, params = []) {
    if (activeMysql) {
      const [result] = await pool.query(sql, params);
      return { changes: Number(result?.affectedRows || 0) };
    }
    const info = sqliteDb.prepare(sql).run(...params);
    return { changes: Number(info?.changes || 0) };
  }

  async function initMysql() {
    const mysql = require('mysql2/promise');
    pool = mysql.createPool({
      host: config.dbHost,
      port: config.dbPort,
      database: config.dbName,
      user: config.dbUser,
      password: config.dbPassword,
      ssl: config.dbSsl ? { minVersion: 'TLSv1.2', rejectUnauthorized: true } : undefined,
      connectTimeout: 10000,
      waitForConnections: true,
      connectionLimit: 10,
      queueLimit: 0,
      enableKeepAlive: true
    });

    await pool.query(`
      CREATE TABLE IF NOT EXISTS users (
        id VARCHAR(64) PRIMARY KEY,
        full_name VARCHAR(100) NOT NULL,
        gender VARCHAR(20) NOT NULL,
        is_adult TINYINT NOT NULL DEFAULT 1,
        has_paid TINYINT NOT NULL DEFAULT 0,
        paid_at BIGINT NULL,
        paid_until BIGINT NULL,
        daily_call_count INT NOT NULL DEFAULT 0,
        cooldown_until BIGINT NULL,
        created_at BIGINT NOT NULL
      )
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS payments (
        id VARCHAR(64) PRIMARY KEY,
        user_id VARCHAR(64) NOT NULL,
        order_id VARCHAR(128) UNIQUE NOT NULL,
        provider_payment_id VARCHAR(128) NULL,
        amount_paise INT NOT NULL,
        currency VARCHAR(10) NOT NULL DEFAULT 'INR',
        mode VARCHAR(32) NOT NULL,
        status VARCHAR(32) NOT NULL,
        created_at BIGINT NOT NULL,
        verified_at BIGINT NULL,
        INDEX idx_payments_user_id (user_id),
        CONSTRAINT fk_payments_user FOREIGN KEY (user_id) REFERENCES users(id)
      )
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS call_logs (
        id VARCHAR(64) PRIMARY KEY,
        room_id VARCHAR(64) NOT NULL,
        caller_id VARCHAR(64) NOT NULL,
        callee_id VARCHAR(64) NOT NULL,
        started_at BIGINT NOT NULL,
        ended_at BIGINT NULL,
        INDEX idx_call_logs_room (room_id)
      )
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS reports (
        id VARCHAR(64) PRIMARY KEY,
        reporter_id VARCHAR(64) NOT NULL,
        reported_user_id VARCHAR(64) NOT NULL,
        room_id VARCHAR(64) NULL,
        reason VARCHAR(255) NOT NULL,
        created_at BIGINT NOT NULL
      )
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS webhook_events (
        event_id VARCHAR(191) PRIMARY KEY,
        processed_at BIGINT NOT NULL
      )
    `);

    const [paidUntilCols] = await pool.query("SHOW COLUMNS FROM users LIKE 'paid_until'");
    if (!paidUntilCols || paidUntilCols.length === 0) {
      await pool.query('ALTER TABLE users ADD COLUMN paid_until BIGINT NULL AFTER paid_at');
    }
  }

  function initSqlite() {
    const { DatabaseSync } = require('node:sqlite');
    const dir = path.dirname(config.dbPath);
    fs.mkdirSync(dir, { recursive: true });

    sqliteDb = new DatabaseSync(config.dbPath);
    sqliteDb.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        full_name TEXT NOT NULL,
        gender TEXT NOT NULL,
        is_adult INTEGER NOT NULL DEFAULT 1,
        has_paid INTEGER NOT NULL DEFAULT 0,
        paid_at INTEGER,
        paid_until INTEGER,
        daily_call_count INTEGER NOT NULL DEFAULT 0,
        cooldown_until INTEGER,
        created_at INTEGER NOT NULL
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

    // Safe local migration if an existing dev SQLite DB has required email/phone/password columns
    const userColumns = sqliteDb.prepare('PRAGMA table_info(users)').all();
    const hasLegacyRequired = userColumns.some(
      (col) => (col.name === 'email' || col.name === 'phone' || col.name === 'password_hash') && col.notnull === 1
    );
    if (hasLegacyRequired) {
      sqliteDb.exec(`
        PRAGMA foreign_keys = OFF;
        DROP TABLE IF EXISTS payments;
        DROP TABLE IF EXISTS users;
        CREATE TABLE users (
          id TEXT PRIMARY KEY,
          full_name TEXT NOT NULL,
          gender TEXT NOT NULL,
          is_adult INTEGER NOT NULL DEFAULT 1,
          has_paid INTEGER NOT NULL DEFAULT 0,
          paid_at INTEGER,
          paid_until INTEGER,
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
    } else if (!userColumns.some((col) => col.name === 'paid_until')) {
      sqliteDb.exec('ALTER TABLE users ADD COLUMN paid_until INTEGER');
    }
  }

  let initialized = false;
  async function init() {
    if (initialized) return;
    if (activeMysql) {
      try {
        await initMysql();
      } catch (err) {
        if (pool) {
          await pool.end().catch(() => {});
          pool = null;
        }
        activeMysql = false;
        console.error(
          `[DB] MySQL/TiDB connection failed (${err?.code || 'ERR'}: ${err?.message || err}). Falling back to local SQLite so the server stays online.`
        );
        initSqlite();
      }
    } else {
      initSqlite();
    }
    initialized = true;
  }

  async function getUserById(id) {
    return runGet('SELECT * FROM users WHERE id = ?', [id]);
  }

  async function insertGuestUser({ id, fullName, gender, createdAt }) {
    await runExec(
      `INSERT INTO users (id, full_name, gender, is_adult, has_paid, daily_call_count, created_at)
       VALUES (?, ?, ?, 1, 0, 0, ?)`,
      [id, fullName, gender, createdAt]
    );
  }

  async function updateGuestProfile({ id, fullName, gender }) {
    await runExec(
      'UPDATE users SET full_name = ?, gender = ? WHERE id = ?',
      [fullName, gender, id]
    );
  }

  async function checkAndRefreshCooldown(userId) {
    const row = await runGet('SELECT daily_call_count, cooldown_until FROM users WHERE id = ?', [userId]);
    if (!row) {
      return { inCooldown: false, cooldownUntil: null };
    }

    const now = Date.now();
    const cooldownUntil = row.cooldown_until ? Number(row.cooldown_until) : null;
    const callCount = Number(row.daily_call_count || 0);

    if (cooldownUntil && now >= cooldownUntil) {
      await runExec('UPDATE users SET daily_call_count = 0, cooldown_until = NULL WHERE id = ?', [userId]);
      return { inCooldown: false, cooldownUntil: null };
    }

    if (cooldownUntil && now < cooldownUntil) {
      return { inCooldown: true, cooldownUntil };
    }

    if (!cooldownUntil && callCount >= config.dailyCallLimit) {
      const until = now + config.cooldownMs;
      await runExec('UPDATE users SET cooldown_until = ? WHERE id = ?', [until, userId]);
      return { inCooldown: true, cooldownUntil: until };
    }

    return { inCooldown: false, cooldownUntil: null };
  }

  async function recordMatchedCall(userId) {
    await runExec('UPDATE users SET daily_call_count = daily_call_count + 1 WHERE id = ?', [userId]);
  }

  async function finalizeCallForLimit(userId) {
    const row = await runGet('SELECT daily_call_count, cooldown_until FROM users WHERE id = ?', [userId]);
    if (!row) {
      return { inCooldown: false, cooldownUntil: null };
    }
    const now = Date.now();
    const cooldownUntil = row.cooldown_until ? Number(row.cooldown_until) : null;
    const callCount = Number(row.daily_call_count || 0);

    if (cooldownUntil && now < cooldownUntil) {
      return { inCooldown: true, cooldownUntil };
    }
    if (callCount >= config.dailyCallLimit && !cooldownUntil) {
      const until = now + config.cooldownMs;
      await runExec('UPDATE users SET cooldown_until = ? WHERE id = ?', [until, userId]);
      return { inCooldown: true, cooldownUntil: until };
    }
    return { inCooldown: false, cooldownUntil: null };
  }

  async function insertPayment(id, userId, orderId, amountPaise, currency, mode, status, createdAt) {
    await runExec(
      `INSERT INTO payments (id, user_id, order_id, amount_paise, currency, mode, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, userId, orderId, amountPaise, currency, mode, status, createdAt]
    );
  }

  async function getPaymentByOrderAndUser(orderId, userId) {
    return runGet('SELECT * FROM payments WHERE order_id = ? AND user_id = ?', [orderId, userId]);
  }

  async function getPaymentByOrderId(orderId) {
    return runGet('SELECT * FROM payments WHERE order_id = ?', [orderId]);
  }

  async function getLatestPaidOrderForUser(userId) {
    const row = await runGet(
      `SELECT order_id FROM payments
       WHERE user_id = ? AND status = 'paid'
       ORDER BY COALESCE(verified_at, created_at) DESC
       LIMIT 1`,
      [userId]
    );
    return row ? row.order_id : null;
  }

  async function markPaymentPaid(providerPaymentId, verifiedAt, paymentId) {
    await runExec(
      `UPDATE payments SET status = 'paid', provider_payment_id = ?, verified_at = ? WHERE id = ?`,
      [providerPaymentId, verifiedAt, paymentId]
    );
  }

  function getPassExpiry(userRow) {
    if (!userRow || !Number(userRow.has_paid)) return null;
    if (userRow.paid_until !== null && userRow.paid_until !== undefined) {
      return Number(userRow.paid_until);
    }
    if (userRow.paid_at !== null && userRow.paid_at !== undefined) {
      return Number(userRow.paid_at) + config.passDurationMs;
    }
    return null;
  }

  function isPassActive(userRow) {
    const expiry = getPassExpiry(userRow);
    return Boolean(userRow && Number(userRow.has_paid) && expiry !== null && expiry > Date.now());
  }

  async function markUserPaid(paidAt, userId) {
    const paidUntil = paidAt + config.passDurationMs;
    await runExec('UPDATE users SET has_paid = 1, paid_at = ?, paid_until = ? WHERE id = ?', [paidAt, paidUntil, userId]);
  }

  async function insertCallLog(id, roomId, callerId, calleeId, startedAt) {
    await runExec(
      `INSERT INTO call_logs (id, room_id, caller_id, callee_id, started_at)
       VALUES (?, ?, ?, ?, ?)`,
      [id, roomId, callerId, calleeId, startedAt]
    );
  }

  async function endCallLog(endedAt, roomId) {
    await runExec(
      'UPDATE call_logs SET ended_at = ? WHERE room_id = ? AND ended_at IS NULL',
      [endedAt, roomId]
    );
  }

  async function insertReport(id, reporterId, reportedUserId, roomId, reason, createdAt) {
    await runExec(
      `INSERT INTO reports (id, reporter_id, reported_user_id, room_id, reason, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [id, reporterId, reportedUserId, roomId, reason, createdAt]
    );
  }

  async function insertWebhookEvent(eventId, processedAt) {
    const sql = activeMysql
      ? 'INSERT IGNORE INTO webhook_events (event_id, processed_at) VALUES (?, ?)'
      : 'INSERT OR IGNORE INTO webhook_events (event_id, processed_at) VALUES (?, ?)';
    const res = await runExec(sql, [eventId, processedAt]);
    return res.changes > 0;
  }

  async function sanitizeUser(userRow) {
    if (!userRow) return null;
    const status = await checkAndRefreshCooldown(userRow.id);
    const hasPaid = isPassActive(userRow);
    const passExpiresAt = hasPaid ? getPassExpiry(userRow) : null;
    const paidOrderId = hasPaid ? await getLatestPaidOrderForUser(userRow.id) : null;
    // Intentionally never expose daily_call_count or dailyCallLimit to any client.
    return {
      id: userRow.id,
      fullName: userRow.full_name,
      gender: userRow.gender,
      hasPaid,
      passExpiresAt,
      paidOrderId,
      accessStatus: status.inCooldown ? 'cooldown' : 'ready',
      cooldownUntil: status.cooldownUntil
    };
  }

  async function close() {
    if (pool) {
      await pool.end();
      pool = null;
    }
    if (sqliteDb) {
      sqliteDb.close();
      sqliteDb = null;
    }
    initialized = false;
  }

  return {
    get isMysql() {
      return activeMysql;
    },
    init,
    runQuery,
    runGet,
    runExec,
    getUserById,
    insertGuestUser,
    updateGuestProfile,
    checkAndRefreshCooldown,
    recordMatchedCall,
    finalizeCallForLimit,
    insertPayment,
    getPaymentByOrderAndUser,
    getPaymentByOrderId,
    getLatestPaidOrderForUser,
    markPaymentPaid,
    getPassExpiry,
    isPassActive,
    markUserPaid,
    insertCallLog,
    endCallLog,
    insertReport,
    insertWebhookEvent,
    sanitizeUser,
    close
  };
}

module.exports = { createDatabase };
