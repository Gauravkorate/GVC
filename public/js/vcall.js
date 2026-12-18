'use strict';

window.LumiVCall = (() => {
  const els = {
    remoteVideo: document.getElementById('remote-video'),
    localVideo: document.getElementById('local-video'),
    callStatusDot: document.getElementById('call-status-dot'),
    callPartnerName: document.getElementById('call-partner-name'),
    lobbyOverlay: document.getElementById('vcall-lobby-overlay'),
    lobbyIdle: document.getElementById('lobby-idle-state'),
    lobbySearching: document.getElementById('lobby-searching-state'),
    lobbyNoUsers: document.getElementById('lobby-no-users-state'),
    noUsersMessage: document.getElementById('no-users-message'),
    retrySearchBtn: document.getElementById('retry-search-btn'),
    noUsersBackBtn: document.getElementById('no-users-back-btn'),
    mediaWarning: document.getElementById('media-warning'),
    startCallBtn: document.getElementById('start-call-btn'),
    cancelSearchBtn: document.getElementById('cancel-search-btn'),
    controls: document.getElementById('vcall-controls'),
    btnMic: document.getElementById('btn-toggle-mic'),
    btnCam: document.getElementById('btn-toggle-cam'),
    btnFlip: document.getElementById('btn-flip-cam'),
    btnChat: document.getElementById('btn-toggle-chat'),
    btnNext: document.getElementById('btn-next-partner'),
    btnEnd: document.getElementById('btn-end-call'),
    reportBtn: document.getElementById('vcall-report-btn'),
    chatDrawer: document.getElementById('vcall-chat-drawer'),
    closeChatBtn: document.getElementById('close-chat-btn'),
    chatMessages: document.getElementById('chat-messages'),
    chatForm: document.getElementById('chat-form'),
    chatInput: document.getElementById('chat-input'),
    reportDialog: document.getElementById('dialog-report'),
    reportForm: document.getElementById('report-form'),
    reportReason: document.getElementById('report-reason')
  };

  let ws = null;
  let pc = null;
  let localStream = null;
  let facingMode = 'user';
  let currentRoomId = null;
  let micMuted = false;
  let camOff = false;
  let iceServers = [{ urls: 'stun:stun.l.google.com:19302' }];
  let searchFallbackTimer = null;
  let callbacks = {
    onCooldown: () => {},
    onPaymentRequired: () => {},
    onUnauthenticated: () => {}
  };

  function sendWs(payload) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }

  async function loadRtcConfig() {
    try {
      const res = await fetch('/api/rtc-config', { credentials: 'same-origin' });
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.iceServers) && data.iceServers.length > 0) {
          iceServers = data.iceServers;
        }
      }
    } catch {
      // Fall back to default STUN server
    }
  }

  async function ensureLocalMedia() {
    if (localStream) return localStream;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      showMediaWarning('Camera/mic API requires HTTPS or localhost in Chrome.');
      return null;
    }

    try {
      localStream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode },
        audio: true
      });
      els.localVideo.srcObject = localStream;
      els.mediaWarning.hidden = true;
      micMuted = false;
      camOff = false;
      updateControlStates();
      return localStream;
    } catch (err) {
      try {
        localStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
        els.localVideo.srcObject = null;
        showMediaWarning('Camera unavailable — connected with audio only.');
        return localStream;
      } catch {
        showMediaWarning('Camera & mic permission blocked or not found. You can still use text chat.');
        return null;
      }
    }
  }

  function showMediaWarning(msg) {
    els.mediaWarning.textContent = msg;
    els.mediaWarning.hidden = false;
  }

  function stopLocalMedia() {
    if (localStream) {
      localStream.getTracks().forEach((t) => t.stop());
      localStream = null;
    }
    els.localVideo.srcObject = null;
  }

  function closePeerConnection() {
    if (pc) {
      pc.onicecandidate = null;
      pc.ontrack = null;
      pc.onconnectionstatechange = null;
      pc.close();
      pc = null;
    }
    els.remoteVideo.srcObject = null;
    currentRoomId = null;
    els.chatMessages.replaceChildren();
    els.chatDrawer.hidden = true;
    els.btnChat.setAttribute('aria-pressed', 'false');
  }

  function clearSearchFallback() {
    if (searchFallbackTimer) {
      clearTimeout(searchFallbackTimer);
      searchFallbackTimer = null;
    }
  }

  function startSearchFallback() {
    clearSearchFallback();
    searchFallbackTimer = setTimeout(() => {
      searchFallbackTimer = null;
      if (!currentRoomId && !els.lobbySearching.hidden) {
        sendWs({ type: 'leave-queue' });
        setLobbyMode('no-users');
      }
    }, 22000);
  }

  function setLobbyMode(mode, customMessage = '') {
    // mode: 'idle' | 'searching' | 'no-users' | 'in-call'
    if (mode === 'in-call') {
      clearSearchFallback();
      els.lobbyOverlay.hidden = true;
      els.controls.hidden = false;
      els.reportBtn.hidden = false;
      els.callStatusDot.className = 'status-dot is-live';
      return;
    }

    els.lobbyOverlay.hidden = false;
    els.controls.hidden = true;
    els.reportBtn.hidden = true;

    if (mode === 'searching') {
      els.lobbyIdle.hidden = true;
      els.lobbyNoUsers.hidden = true;
      els.lobbySearching.hidden = false;
      els.callPartnerName.textContent = 'Searching…';
      els.callStatusDot.className = 'status-dot is-searching';
      startSearchFallback();
    } else if (mode === 'no-users') {
      clearSearchFallback();
      els.lobbyIdle.hidden = true;
      els.lobbySearching.hidden = true;
      els.lobbyNoUsers.hidden = false;
      if (customMessage) {
        els.noUsersMessage.textContent = customMessage;
      }
      els.callPartnerName.textContent = 'GirlVcallAI';
      els.callStatusDot.className = 'status-dot';
    } else {
      clearSearchFallback();
      els.lobbyIdle.hidden = false;
      els.lobbySearching.hidden = true;
      els.lobbyNoUsers.hidden = true;
      els.callPartnerName.textContent = 'GirlVcallAI';
      els.callStatusDot.className = 'status-dot';
    }
  }

  function updateControlStates() {
    els.btnMic.setAttribute('aria-pressed', micMuted ? 'true' : 'false');
    els.btnMic.querySelector('.ctrl-label').textContent = micMuted ? 'Muted' : 'Mic';

    els.btnCam.setAttribute('aria-pressed', camOff ? 'true' : 'false');
    els.btnCam.querySelector('.ctrl-label').textContent = camOff ? 'Cam Off' : 'Cam';
  }

  function createPeerConnection(roomId) {
    closePeerConnection();
    currentRoomId = roomId;

    const conn = new RTCPeerConnection({ iceServers });
    pc = conn;

    if (localStream) {
      localStream.getTracks().forEach((track) => {
        conn.addTrack(track, localStream);
      });
    } else {
      conn.addTransceiver('video', { direction: 'recvonly' });
      conn.addTransceiver('audio', { direction: 'recvonly' });
    }

    const remoteStream = new MediaStream();
    els.remoteVideo.srcObject = remoteStream;

    conn.ontrack = (event) => {
      if (event.streams && event.streams[0]) {
        els.remoteVideo.srcObject = event.streams[0];
      } else {
        remoteStream.addTrack(event.track);
      }
    };

    conn.onicecandidate = (event) => {
      if (event.candidate && currentRoomId === roomId) {
        sendWs({
          type: 'webrtc-ice',
          roomId,
          payload: event.candidate
        });
      }
    };

    return conn;
  }

  async function handleMatched(msg) {
    setLobbyMode('in-call');
    els.callPartnerName.textContent = msg.partner?.displayName || 'Connected';

    const conn = createPeerConnection(msg.roomId);

    if (msg.role === 'caller') {
      try {
        const offer = await conn.createOffer();
        await conn.setLocalDescription(offer);
        sendWs({
          type: 'webrtc-offer',
          roomId: msg.roomId,
          payload: conn.localDescription
        });
      } catch {
        // Ignore offer race if room ended immediately
      }
    }
  }

  async function handleWebRtcSignal(msg) {
    if (!pc || msg.roomId !== currentRoomId) return;

    try {
      if (msg.type === 'webrtc-offer') {
        await pc.setRemoteDescription(new RTCSessionDescription(msg.payload));
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        sendWs({
          type: 'webrtc-answer',
          roomId: currentRoomId,
          payload: pc.localDescription
        });
      } else if (msg.type === 'webrtc-answer') {
        await pc.setRemoteDescription(new RTCSessionDescription(msg.payload));
      } else if (msg.type === 'webrtc-ice' && msg.payload) {
        await pc.addIceCandidate(new RTCIceCandidate(msg.payload));
      }
    } catch {
      // Ignore transient ICE errors on room teardown
    }
  }

  function appendChatMessage(text, isSelf) {
    const item = document.createElement('div');
    item.className = `chat-msg ${isSelf ? 'is-self' : 'is-partner'}`;
    item.textContent = text;
    els.chatMessages.append(item);
    els.chatMessages.scrollTop = els.chatMessages.scrollHeight;
  }

  function connectSocket() {
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    ws = new WebSocket(`${proto}//${window.location.host}/ws`);

    ws.onmessage = (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }

      switch (msg.type) {
        case 'searching':
          setLobbyMode('searching');
          break;
        case 'no-users-online':
          setLobbyMode('no-users', msg.message || '');
          break;
        case 'idle':
        case 'call-ended':
          closePeerConnection();
          setLobbyMode('idle');
          break;
        case 'matched':
          handleMatched(msg);
          break;
        case 'partner-left':
          closePeerConnection();
          if (msg.inCooldown) {
            teardown();
            callbacks.onCooldown(msg.cooldownUntil);
          } else {
            // Re-enter queue automatically so the remaining partner gets matched cleanly
            setLobbyMode('searching');
            sendWs({ type: 'join-queue' });
          }
          break;
        case 'access-cooldown':
          teardown();
          callbacks.onCooldown(msg.cooldownUntil);
          break;
        case 'webrtc-offer':
        case 'webrtc-answer':
        case 'webrtc-ice':
          handleWebRtcSignal(msg);
          break;
        case 'chat-message':
          appendChatMessage(msg.text, false);
          break;
        case 'error':
          if (msg.code === 'UNAUTHENTICATED') {
            teardown();
            callbacks.onUnauthenticated();
          } else if (msg.code === 'PAYMENT_REQUIRED') {
            teardown();
            callbacks.onPaymentRequired();
          }
          break;
        default:
          break;
      }
    };

    ws.onclose = () => {
      ws = null;
    };
  }

  function bindEvents() {
    els.startCallBtn.addEventListener('click', async () => {
      await ensureLocalMedia();
      connectSocket();
      const waitAndJoin = () => {
        if (ws && ws.readyState === WebSocket.OPEN) {
          sendWs({ type: 'join-queue' });
        } else if (ws && ws.readyState === WebSocket.CONNECTING) {
          ws.addEventListener('open', () => sendWs({ type: 'join-queue' }), { once: true });
        }
      };
      waitAndJoin();
    });

    els.cancelSearchBtn.addEventListener('click', () => {
      sendWs({ type: 'leave-queue' });
      setLobbyMode('idle');
    });

    els.retrySearchBtn.addEventListener('click', async () => {
      await ensureLocalMedia();
      connectSocket();
      setLobbyMode('searching');
      if (ws && ws.readyState === WebSocket.OPEN) {
        sendWs({ type: 'join-queue' });
      } else if (ws && ws.readyState === WebSocket.CONNECTING) {
        ws.addEventListener('open', () => sendWs({ type: 'join-queue' }), { once: true });
      }
    });

    els.noUsersBackBtn.addEventListener('click', () => {
      setLobbyMode('idle');
    });

    els.btnNext.addEventListener('click', () => {
      closePeerConnection();
      setLobbyMode('searching');
      sendWs({ type: 'next-partner' });
    });

    els.btnEnd.addEventListener('click', () => {
      closePeerConnection();
      sendWs({ type: 'end-call' });
      setLobbyMode('idle');
    });

    els.btnMic.addEventListener('click', () => {
      if (!localStream) return;
      micMuted = !micMuted;
      localStream.getAudioTracks().forEach((t) => {
        t.enabled = !micMuted;
      });
      updateControlStates();
    });

    els.btnCam.addEventListener('click', () => {
      if (!localStream) return;
      camOff = !camOff;
      localStream.getVideoTracks().forEach((t) => {
        t.enabled = !camOff;
      });
      updateControlStates();
    });

    els.btnFlip.addEventListener('click', async () => {
      if (!navigator.mediaDevices?.getUserMedia) return;
      facingMode = facingMode === 'user' ? 'environment' : 'user';
      try {
        const nextStream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode },
          audio: false
        });
        const newTrack = nextStream.getVideoTracks()[0];
        if (!newTrack) return;

        if (localStream) {
          localStream.getVideoTracks().forEach((oldTrack) => {
            oldTrack.stop();
            localStream.removeTrack(oldTrack);
          });
          localStream.addTrack(newTrack);
        } else {
          localStream = nextStream;
        }
        els.localVideo.srcObject = localStream;

        if (pc) {
          const sender = pc.getSenders().find((s) => s.track && s.track.kind === 'video');
          if (sender) {
            await sender.replaceTrack(newTrack);
          }
        }
      } catch {
        facingMode = facingMode === 'user' ? 'environment' : 'user';
      }
    });

    els.btnChat.addEventListener('click', () => {
      const opening = els.chatDrawer.hidden;
      els.chatDrawer.hidden = !opening;
      els.btnChat.setAttribute('aria-pressed', opening ? 'true' : 'false');
      if (opening) els.chatInput.focus();
    });

    els.closeChatBtn.addEventListener('click', () => {
      els.chatDrawer.hidden = true;
      els.btnChat.setAttribute('aria-pressed', 'false');
    });

    els.chatForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const text = els.chatInput.value.trim();
      if (!text || !currentRoomId) return;
      sendWs({ type: 'chat-message', roomId: currentRoomId, text });
      appendChatMessage(text, true);
      els.chatInput.value = '';
    });

    els.reportBtn.addEventListener('click', () => {
      if (typeof els.reportDialog.showModal === 'function') {
        els.reportDialog.showModal();
      }
    });

    els.reportForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const reason = els.reportReason.value;
      els.reportDialog.close();
      closePeerConnection();
      setLobbyMode('searching');
      sendWs({ type: 'report-user', reason });
    });
  }

  async function enter(opts) {
    callbacks = { ...callbacks, ...opts };
    setLobbyMode('idle');
    await loadRtcConfig();
    connectSocket();
  }

  function teardown() {
    clearSearchFallback();
    closePeerConnection();
    stopLocalMedia();
    if (ws) {
      ws.close();
      ws = null;
    }
    setLobbyMode('idle');
  }

  bindEvents();

  return {
    enter,
    teardown
  };
})();
