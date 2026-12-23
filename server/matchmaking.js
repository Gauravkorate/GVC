'use strict';

const crypto = require('crypto');
const { WebSocketServer, WebSocket } = require('ws');
const { isAllowedWsOrigin } = require('./security');

function attachMatchmaking(server, config, database, auth) {
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 64 * 1024 });

  // Persistent in-memory session state per userId across reconnects
  const sessions = new Map();
  // Ordered queue of userIds waiting for a match
  const queue = [];

  function getOrCreateSession(userId) {
    let state = sessions.get(userId);
    if (!state) {
      state = {
        userId,
        ws: null,
        roomId: null,
        partnerId: null,
        lastPartnerId: null,
        searchTimer: null
      };
      sessions.set(userId, state);
    }
    return state;
  }

  function clearSearchTimer(state) {
    if (state && state.searchTimer) {
      clearTimeout(state.searchTimer);
      state.searchTimer = null;
    }
  }

  function scheduleSearchTimeout(userId) {
    const state = sessions.get(userId);
    if (!state) return;
    clearSearchTimer(state);
    state.searchTimer = setTimeout(() => {
      state.searchTimer = null;
      if (!queue.includes(userId)) return;
      removeFromQueue(userId);
      if (state.ws && state.ws.readyState === WebSocket.OPEN && !state.roomId) {
        sendJson(state.ws, {
          type: 'no-users-online',
          message: 'No users are online right now. Please try again later to meet someone new.'
        });
      }
    }, config.searchTimeoutMs);
    if (typeof state.searchTimer.unref === 'function') {
      state.searchTimer.unref();
    }
  }

  function sendJson(ws, payload) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }

  function removeFromQueue(userId) {
    let idx = queue.indexOf(userId);
    while (idx !== -1) {
      queue.splice(idx, 1);
      idx = queue.indexOf(userId);
    }
  }

  async function endActiveRoom(initiatorId, notifyPartnerReason = 'left') {
    const state = sessions.get(initiatorId);
    if (!state || !state.roomId) {
      return { initiatorStatus: await database.checkAndRefreshCooldown(initiatorId) };
    }

    const roomId = state.roomId;
    const partnerId = state.partnerId;

    await database.endCallLog(Date.now(), roomId);

    state.roomId = null;
    state.partnerId = null;

    const initiatorStatus = await database.finalizeCallForLimit(initiatorId);

    if (partnerId) {
      const partnerState = sessions.get(partnerId);
      if (partnerState && partnerState.roomId === roomId) {
        partnerState.roomId = null;
        partnerState.partnerId = null;
      }
      const partnerStatus = await database.finalizeCallForLimit(partnerId);
      if (partnerState && partnerState.ws) {
        sendJson(partnerState.ws, {
          type: 'partner-left',
          reason: notifyPartnerReason,
          inCooldown: partnerStatus.inCooldown,
          cooldownUntil: partnerStatus.cooldownUntil
        });
      }
    }

    return { initiatorStatus };
  }

  async function tryMatch(userId) {
    const state = sessions.get(userId);
    if (!state || !state.ws || state.ws.readyState !== WebSocket.OPEN) return false;
    if (state.roomId) return false;

    const selfStatus = await database.checkAndRefreshCooldown(userId);
    if (selfStatus.inCooldown) {
      clearSearchTimer(state);
      removeFromQueue(userId);
      sendJson(state.ws, {
        type: 'access-cooldown',
        cooldownUntil: selfStatus.cooldownUntil
      });
      return false;
    }

    let fallbackCandidate = null;
    let preferredCandidate = null;

    for (let i = 0; i < queue.length; i++) {
      const candidateId = queue[i];
      if (candidateId === userId) continue;

      const cState = sessions.get(candidateId);
      if (!cState || !cState.ws || cState.ws.readyState !== WebSocket.OPEN || cState.roomId) {
        continue;
      }

      const cStatus = await database.checkAndRefreshCooldown(candidateId);
      if (cStatus.inCooldown) {
        clearSearchTimer(cState);
        removeFromQueue(candidateId);
        sendJson(cState.ws, {
          type: 'access-cooldown',
          cooldownUntil: cStatus.cooldownUntil
        });
        i--;
        continue;
      }

      if (!fallbackCandidate) {
        fallbackCandidate = candidateId;
      }
      if (candidateId !== state.lastPartnerId && cState.lastPartnerId !== userId) {
        preferredCandidate = candidateId;
        break;
      }
    }

    const partnerId = preferredCandidate || fallbackCandidate;
    if (!partnerId) return false;

    const partnerState = sessions.get(partnerId);
    if (!partnerState || partnerState.roomId || state.roomId) return false;

    clearSearchTimer(state);
    clearSearchTimer(partnerState);
    removeFromQueue(userId);
    removeFromQueue(partnerId);

    const [userRow, partnerRow] = await Promise.all([
      database.getUserById(userId),
      database.getUserById(partnerId)
    ]);
    if (!userRow || !partnerRow) return false;

    const roomId = crypto.randomUUID();
    const now = Date.now();

    await database.insertCallLog(crypto.randomUUID(), roomId, userId, partnerId, now);
    await Promise.all([
      database.recordMatchedCall(userId),
      database.recordMatchedCall(partnerId)
    ]);

    state.roomId = roomId;
    state.partnerId = partnerId;
    state.lastPartnerId = partnerId;

    partnerState.roomId = roomId;
    partnerState.partnerId = userId;
    partnerState.lastPartnerId = userId;

    sendJson(state.ws, {
      type: 'matched',
      roomId,
      role: 'caller',
      partner: {
        displayName: partnerRow.full_name,
        gender: partnerRow.gender
      }
    });

    sendJson(partnerState.ws, {
      type: 'matched',
      roomId,
      role: 'callee',
      partner: {
        displayName: userRow.full_name,
        gender: userRow.gender
      }
    });

    return true;
  }

  async function handleJoinQueue(userId) {
    const state = sessions.get(userId);
    if (!state || !state.ws) return;

    const userRow = await database.getUserById(userId);
    if (!database.isPassActive(userRow)) {
      clearSearchTimer(state);
      removeFromQueue(userId);
      const expired = Boolean(userRow && Number(userRow.has_paid));
      sendJson(state.ws, {
        type: 'error',
        code: 'PAYMENT_REQUIRED',
        message: expired
          ? 'Your 1-month pass has expired. Please renew for ₹99 to continue.'
          : 'Complete the ₹99 1-month access pass before starting video calls.'
      });
      state.ws.close(4402, 'Payment required');
      return;
    }

    if (state.roomId) {
      await endActiveRoom(userId, 'next');
    }

    const status = await database.checkAndRefreshCooldown(userId);
    if (status.inCooldown) {
      clearSearchTimer(state);
      removeFromQueue(userId);
      sendJson(state.ws, {
        type: 'access-cooldown',
        cooldownUntil: status.cooldownUntil
      });
      return;
    }

    if (!queue.includes(userId)) {
      queue.push(userId);
    }

    sendJson(state.ws, { type: 'searching' });
    const matched = await tryMatch(userId);
    if (!matched && queue.includes(userId)) {
      scheduleSearchTimeout(userId);
    }
  }

  wss.on('connection', async (ws, req) => {
    try {
      if (!isAllowedWsOrigin(req, config)) {
        sendJson(ws, { type: 'error', code: 'FORBIDDEN_ORIGIN', message: 'Connection origin not allowed.' });
        ws.close(4403, 'Origin not allowed');
        return;
      }

      const userRow = await auth.parseSessionFromCookieHeader(req.headers.cookie);
      if (!userRow) {
        sendJson(ws, { type: 'error', code: 'UNAUTHENTICATED', message: 'Please enter your details first.' });
        ws.close(4401, 'Unauthenticated');
        return;
      }

      if (!database.isPassActive(userRow)) {
        const expired = Boolean(Number(userRow.has_paid));
        sendJson(ws, {
          type: 'error',
          code: 'PAYMENT_REQUIRED',
          message: expired
            ? 'Your 1-month pass has expired. Please renew for ₹99 to continue.'
            : 'Complete the ₹99 1-month access pass before starting video calls.'
        });
        ws.close(4402, 'Payment required');
        return;
      }

      const userId = userRow.id;
      const state = getOrCreateSession(userId);

      if (state.ws && state.ws !== ws && state.ws.readyState === WebSocket.OPEN) {
        state.ws.close(4000, 'Session opened in another window');
      }
      state.ws = ws;

      const status = await database.checkAndRefreshCooldown(userId);
      if (status.inCooldown) {
        sendJson(ws, {
          type: 'access-cooldown',
          cooldownUntil: status.cooldownUntil
        });
      } else {
        sendJson(ws, {
          type: 'ready',
          user: await database.sanitizeUser(userRow)
        });
      }

      let msgWindowStart = Date.now();
      let msgWindowCount = 0;

      ws.on('message', async (raw) => {
        try {
          const nowMs = Date.now();
          if (nowMs - msgWindowStart > 10000) {
            msgWindowStart = nowMs;
            msgWindowCount = 0;
          }
          msgWindowCount += 1;
          if (config.enableRateLimiting && msgWindowCount > 60) {
            sendJson(ws, { type: 'error', code: 'RATE_LIMITED', message: 'Too many messages.' });
            ws.close(4429, 'Rate limit exceeded');
            return;
          }

          let msg;
          try {
            msg = JSON.parse(raw.toString('utf8'));
          } catch {
            return;
          }
          if (!msg || typeof msg.type !== 'string') return;

          switch (msg.type) {
            case 'join-queue': {
              await handleJoinQueue(userId);
              break;
            }

            case 'leave-queue': {
              clearSearchTimer(state);
              removeFromQueue(userId);
              sendJson(ws, { type: 'idle' });
              break;
            }

            case 'next-partner': {
              await handleJoinQueue(userId);
              break;
            }

            case 'end-call': {
              clearSearchTimer(state);
              removeFromQueue(userId);
              const { initiatorStatus } = await endActiveRoom(userId, 'ended');
              if (initiatorStatus.inCooldown) {
                sendJson(ws, {
                  type: 'access-cooldown',
                  cooldownUntil: initiatorStatus.cooldownUntil
                });
              } else {
                sendJson(ws, { type: 'call-ended' });
              }
              break;
            }

            case 'report-user': {
              const reason = String(msg.reason || 'Inappropriate behavior').trim().slice(0, 200) || 'Inappropriate behavior';
              if (state.partnerId) {
                await database.insertReport(
                  crypto.randomUUID(),
                  userId,
                  state.partnerId,
                  state.roomId || null,
                  reason,
                  Date.now()
                );
              }
              clearSearchTimer(state);
              removeFromQueue(userId);
              const { initiatorStatus } = await endActiveRoom(userId, 'reported');
              sendJson(ws, { type: 'report-submitted' });
              if (initiatorStatus.inCooldown) {
                sendJson(ws, {
                  type: 'access-cooldown',
                  cooldownUntil: initiatorStatus.cooldownUntil
                });
              } else {
                await handleJoinQueue(userId);
              }
              break;
            }

            case 'webrtc-offer':
            case 'webrtc-answer':
            case 'webrtc-ice':
            case 'chat-message': {
              if (!state.roomId || !state.partnerId) break;
              if (!msg.roomId || msg.roomId !== state.roomId) break;

              const partnerState = sessions.get(state.partnerId);
              if (!partnerState || !partnerState.ws || partnerState.roomId !== state.roomId) break;

              if (msg.type === 'chat-message') {
                const text = String(msg.text || '').trim().slice(0, 500);
                if (!text) break;
                sendJson(partnerState.ws, {
                  type: 'chat-message',
                  roomId: state.roomId,
                  text,
                  sentAt: Date.now()
                });
              } else {
                sendJson(partnerState.ws, {
                  type: msg.type,
                  roomId: state.roomId,
                  payload: msg.payload
                });
              }
              break;
            }

            case 'ping': {
              sendJson(ws, { type: 'pong' });
              break;
            }

            default:
              break;
          }
        } catch {
          sendJson(ws, { type: 'error', code: 'SERVER_ERROR', message: 'Temporary server error.' });
        }
      });

      ws.on('close', () => {
        if (state.ws === ws) {
          state.ws = null;
          clearSearchTimer(state);
          removeFromQueue(userId);
          if (state.roomId) {
            endActiveRoom(userId, 'disconnected').catch(() => {});
          }
        }
      });
    } catch {
      ws.close(1011, 'Internal server error');
    }
  });

  wss.on('close', () => {
    for (const state of sessions.values()) {
      clearSearchTimer(state);
    }
  });

  return wss;
}

module.exports = { attachMatchmaking };
