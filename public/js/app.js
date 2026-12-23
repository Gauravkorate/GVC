'use strict';

(() => {
  const views = {
    loading: document.getElementById('view-loading'),
    entry: document.getElementById('view-entry'),
    paywall: document.getElementById('view-paywall'),
    vcall: document.getElementById('view-vcall'),
    cooldown: document.getElementById('view-cooldown')
  };

  const els = {
    headerInstallBtn: document.getElementById('header-install-btn'),
    authInstallBtn: document.getElementById('auth-install-btn'),
    dialogTriggerInstallBtn: document.getElementById('dialog-trigger-install-btn'),
    logoutBtn: document.getElementById('logout-btn'),
    vcallSignoutBtn: document.getElementById('vcall-signout-btn'),
    entryForm: document.getElementById('entry-form'),
    entryName: document.getElementById('entry-name'),
    entryGender: document.getElementById('entry-gender'),
    entryTerms: document.getElementById('entry-terms'),
    entryServerError: document.getElementById('entry-server-error'),
    entrySubmitBtn: document.getElementById('entry-submit-btn'),
    paywallUserName: document.getElementById('paywall-user-name'),
    paywallSwitchBtn: document.getElementById('paywall-switch-btn'),
    payModePill: document.getElementById('pay-mode-pill'),
    payAmountDisplay: document.getElementById('pay-amount-display'),
    payNowBtn: document.getElementById('pay-now-btn'),
    payError: document.getElementById('pay-error'),
    demoCheckoutDialog: document.getElementById('dialog-demo-checkout'),
    confirmDemoPayBtn: document.getElementById('confirm-demo-pay-btn'),
    upiCheckoutDialog: document.getElementById('dialog-upi-checkout'),
    upiStatusText: document.getElementById('upi-status-text'),
    upiOpenPageBtn: document.getElementById('upi-open-page-btn'),
    upiIntentBtn: document.getElementById('upi-intent-btn'),
    upiCheckStatusBtn: document.getElementById('upi-check-status-btn'),
    restoreDialog: document.getElementById('dialog-restore'),
    restoreForm: document.getElementById('restore-form'),
    restoreOrderId: document.getElementById('restore-order-id'),
    restoreError: document.getElementById('restore-error'),
    restoreSubmitBtn: document.getElementById('restore-submit-btn'),
    vcallPassBox: document.getElementById('vcall-pass-box'),
    vcallPassId: document.getElementById('vcall-pass-id'),
    vcallPassExpiry: document.getElementById('vcall-pass-expiry'),
    copyPassBtn: document.getElementById('copy-pass-btn'),
    cooldownTimer: document.getElementById('cooldown-timer'),
    srAnnouncer: document.getElementById('sr-announcer'),
    installDialog: document.getElementById('dialog-install'),
    termsDialog: document.getElementById('dialog-terms'),
    agreeTermsDialogBtn: document.getElementById('agree-terms-dialog-btn')
  };

  let currentUser = null;
  let deferredInstallPrompt = null;
  let pendingDemoOrderId = null;
  let pendingUpiOrderId = null;
  let upiPollTimer = null;
  let cooldownInterval = null;
  let paymentConfig = { amountInr: 99, mode: 'demo', keyId: null };

  // 1. Service Worker Registration for Chrome PWA Installability
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
    });
  }

  // 2. Chrome Install Prompt Handling
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredInstallPrompt = e;
    els.dialogTriggerInstallBtn.hidden = false;
  });

  window.addEventListener('appinstalled', () => {
    deferredInstallPrompt = null;
    els.headerInstallBtn.hidden = true;
    els.dialogTriggerInstallBtn.hidden = true;
    if (els.installDialog.open) els.installDialog.close();
  });

  async function handleInstallClick() {
    if (deferredInstallPrompt) {
      deferredInstallPrompt.prompt();
      const choice = await deferredInstallPrompt.userChoice;
      if (choice.outcome === 'accepted') {
        deferredInstallPrompt = null;
      }
      return;
    }
    els.installDialog.showModal();
  }

  els.headerInstallBtn.addEventListener('click', handleInstallClick);
  els.authInstallBtn.addEventListener('click', handleInstallClick);
  els.dialogTriggerInstallBtn.addEventListener('click', handleInstallClick);

  // 3. Dialog closedby="any" fallback & Declarative Triggers
  document.querySelectorAll('dialog').forEach((dialog) => {
    if (!('closedBy' in HTMLDialogElement.prototype)) {
      dialog.addEventListener('click', (event) => {
        if (event.target !== dialog) return;
        const rect = dialog.getBoundingClientRect();
        const inside =
          rect.top <= event.clientY &&
          event.clientY <= rect.top + rect.height &&
          rect.left <= event.clientX &&
          event.clientX <= rect.left + rect.width;
        if (!inside) dialog.close();
      });
    }
  });

  document.querySelectorAll('[data-open-dialog]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = document.getElementById(btn.dataset.openDialog);
      if (target && typeof target.showModal === 'function') {
        target.showModal();
      }
    });
  });

  document.querySelectorAll('[data-close-dialog]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const dialog = btn.closest('dialog');
      if (dialog) dialog.close();
    });
  });

  // 4. Accessible Validation Sync (:user-invalid + ARIA live announcer)
  const linkError = (el, shown) => {
    const errorId = el.dataset.error;
    if (!errorId) return;
    const ids = (el.getAttribute('aria-describedby') || '')
      .split(/\s+/)
      .filter((id) => id && id !== errorId);
    if (shown) ids.push(errorId);
    if (ids.length) el.setAttribute('aria-describedby', ids.join(' '));
    else el.removeAttribute('aria-describedby');
  };

  const spokenText = (node) => {
    const copy = node.cloneNode(true);
    copy.querySelectorAll('[aria-hidden="true"]').forEach((n) => n.remove());
    copy.querySelectorAll('[role="img"][aria-label]').forEach((n) => {
      n.replaceWith(`${n.getAttribute('aria-label')}: `);
    });
    return copy.textContent.replace(/\s+/g, ' ').trim();
  };

  let announceTimer;
  let announcedField;
  const announceError = (el) => {
    const error = document.getElementById(el.dataset.error);
    if (!error) return;
    const label = el.labels?.[0] ? `${spokenText(el.labels[0])}: ` : '';
    clearTimeout(announceTimer);
    els.srAnnouncer.textContent = '';
    announcedField = el;
    announceTimer = setTimeout(() => {
      els.srAnnouncer.textContent = label + spokenText(error);
    }, 500);
  };

  const supportsUserInvalid = CSS.supports('selector(:user-invalid)');
  const dirtyMap = new WeakMap();
  const flagged = new WeakSet();
  const announced = new WeakSet();

  const syncAria = (el, announce = false) => {
    if (!el.matches?.('input, select, textarea') || !el.dataset.error) return;
    const invalid = supportsUserInvalid
      ? el.matches(':user-invalid')
      : Boolean(dirtyMap.get(el)?.interacted && !el.validity.valid);

    if (!supportsUserInvalid && dirtyMap.get(el)?.interacted) {
      el.classList.toggle('user-invalid-fallback', !el.validity.valid);
      el.classList.toggle('user-valid-fallback', el.validity.valid);
    }

    if (invalid) {
      if (announce && !announced.has(el)) {
        announceError(el);
        announced.add(el);
      }
      el.setAttribute('aria-invalid', 'true');
      linkError(el, true);
      flagged.add(el);
    } else if (flagged.has(el) || el.getAttribute('aria-invalid') !== 'true') {
      el.setAttribute('aria-invalid', 'false');
      linkError(el, false);
      flagged.delete(el);
      announced.delete(el);
      if (announcedField === el) {
        clearTimeout(announceTimer);
        els.srAnnouncer.textContent = '';
      }
    }
  };

  document.querySelectorAll('input[data-error], select[data-error]').forEach((el) => syncAria(el));

  document.addEventListener('blur', (e) => {
    const el = e.target;
    if (el.dataset?.error) {
      dirtyMap.set(el, { interacted: true });
      syncAria(el, true);
    }
  }, true);

  document.addEventListener('input', (e) => {
    const el = e.target;
    if (el.hasAttribute?.('aria-invalid')) syncAria(el, false);
  });

  document.addEventListener('change', (e) => {
    const el = e.target;
    if (el.dataset?.error) {
      dirtyMap.set(el, { interacted: true });
      syncAria(el, true);
    }
  }, true);

  document.addEventListener('invalid', (e) => {
    const el = e.target;
    dirtyMap.set(el, { interacted: true });
    announced.add(el);
    syncAria(el, false);
  }, true);

  if (els.agreeTermsDialogBtn && els.entryTerms) {
    els.agreeTermsDialogBtn.addEventListener('click', () => {
      els.entryTerms.checked = true;
      dirtyMap.set(els.entryTerms, { interacted: true });
      syncAria(els.entryTerms, false);
      if (els.termsDialog && els.termsDialog.open) {
        els.termsDialog.close();
      }
    });
  }

  // 5. CSRF & API Helper
  function getCsrfToken() {
    const parts = document.cookie ? document.cookie.split(';') : [];
    for (const pair of parts) {
      const idx = pair.indexOf('=');
      if (idx === -1) continue;
      if (pair.slice(0, idx).trim() === 'lumicall_csrf') {
        return decodeURIComponent(pair.slice(idx + 1).trim());
      }
    }
    return '';
  }

  async function postJson(url, body) {
    let csrfToken = getCsrfToken();
    if (!csrfToken) {
      await fetch('/api/payments/config', { credentials: 'same-origin' }).catch(() => {});
      csrfToken = getCsrfToken();
    }
    const res = await fetch(url, {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json',
        ...(csrfToken ? { 'X-CSRF-Token': csrfToken } : {})
      },
      body: JSON.stringify(body)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || 'Request failed. Please try again.');
    }
    return data;
  }

  // 6. View Router
  function stopCooldownTimer() {
    if (cooldownInterval) {
      clearInterval(cooldownInterval);
      cooldownInterval = null;
    }
  }

  function showView(name) {
    Object.entries(views).forEach(([key, section]) => {
      section.hidden = key !== name;
    });
    document.body.classList.toggle('in-vcall', name === 'vcall');
    els.logoutBtn.hidden = !currentUser || name === 'vcall';
    if (name !== 'cooldown') stopCooldownTimer();
  }

  function formatDuration(ms) {
    const totalSec = Math.max(0, Math.floor(ms / 1000));
    const hrs = Math.floor(totalSec / 3600);
    const mins = Math.floor((totalSec % 3600) / 60);
    const secs = totalSec % 60;
    return [hrs, mins, secs].map((n) => String(n).padStart(2, '0')).join(':');
  }

  function enterCooldown(cooldownUntil) {
    window.LumiVCall.teardown();
    showView('cooldown');

    const updateTick = async () => {
      const remaining = Number(cooldownUntil || 0) - Date.now();
      if (remaining <= 0) {
        els.cooldownTimer.textContent = '00:00:00';
        stopCooldownTimer();
        await bootstrapSession();
        return;
      }
      els.cooldownTimer.textContent = formatDuration(remaining);
    };

    updateTick();
    cooldownInterval = setInterval(updateTick, 1000);
  }

  function formatPassExpiry(timestamp) {
    if (!timestamp) return '';
    try {
      return new Date(Number(timestamp)).toLocaleDateString('en-IN', {
        day: 'numeric',
        month: 'short',
        year: 'numeric'
      });
    } catch {
      return '';
    }
  }

  function routeUser(user) {
    currentUser = user;
    if (!user) {
      window.LumiVCall.teardown();
      showView('entry');
      return;
    }

    if (!user.hasPaid) {
      window.LumiVCall.teardown();
      els.paywallUserName.textContent = user.fullName;
      showView('paywall');
      return;
    }

    if (user.accessStatus === 'cooldown' && user.cooldownUntil) {
      enterCooldown(user.cooldownUntil);
      return;
    }

    if (user.paidOrderId || user.passExpiresAt) {
      els.vcallPassId.textContent = user.paidOrderId || 'Active';
      const formattedExpiry = formatPassExpiry(user.passExpiresAt);
      if (formattedExpiry) {
        els.vcallPassExpiry.textContent = `Valid until ${formattedExpiry}`;
        els.vcallPassExpiry.hidden = false;
      } else {
        els.vcallPassExpiry.hidden = true;
      }
      els.vcallPassBox.hidden = false;
    } else {
      els.vcallPassBox.hidden = true;
      els.vcallPassExpiry.hidden = true;
    }

    showView('vcall');
    window.LumiVCall.enter({
      onCooldown: (until) => enterCooldown(until),
      onPaymentRequired: () => {
        if (currentUser) currentUser.hasPaid = false;
        routeUser(currentUser);
      },
      onUnauthenticated: () => routeUser(null)
    });
  }

  // 7. Direct Entry & Pass Restore
  els.entryForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    els.entryServerError.hidden = true;
    if (!els.entryForm.checkValidity()) {
      const firstInvalid = els.entryForm.querySelector(':invalid');
      if (firstInvalid) firstInvalid.focus();
      return;
    }

    els.entrySubmitBtn.disabled = true;
    try {
      const { user } = await postJson('/api/auth/start-session', {
        fullName: els.entryName.value.trim(),
        gender: els.entryGender.value,
        isAdult: els.entryTerms.checked,
        acceptedTerms: els.entryTerms.checked
      });
      routeUser(user);
    } catch (err) {
      els.entryServerError.textContent = err.message;
      els.entryServerError.hidden = false;
    } finally {
      els.entrySubmitBtn.disabled = false;
    }
  });

  els.restoreForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    els.restoreError.hidden = true;
    const orderId = els.restoreOrderId.value.trim();
    if (!orderId) return;

    els.restoreSubmitBtn.disabled = true;
    try {
      const { user } = await postJson('/api/auth/restore-pass', { orderId });
      if (els.restoreDialog.open) els.restoreDialog.close();
      els.restoreOrderId.value = '';
      routeUser(user);
    } catch (err) {
      els.restoreError.textContent = err.message;
      els.restoreError.hidden = false;
    } finally {
      els.restoreSubmitBtn.disabled = false;
    }
  });

  els.copyPassBtn.addEventListener('click', async () => {
    const id = els.vcallPassId.textContent.trim();
    if (!id) return;
    try {
      await navigator.clipboard.writeText(id);
      els.copyPassBtn.textContent = 'Copied!';
      setTimeout(() => { els.copyPassBtn.textContent = 'Copy'; }, 1800);
    } catch {
      els.copyPassBtn.textContent = 'Copy';
    }
  });

  async function handleExit() {
    window.LumiVCall.teardown();
    const csrfToken = getCsrfToken();
    await fetch('/api/auth/logout', {
      method: 'POST',
      credentials: 'same-origin',
      headers: csrfToken ? { 'X-CSRF-Token': csrfToken } : {}
    }).catch(() => {});
    routeUser(null);
  }

  els.logoutBtn.addEventListener('click', handleExit);
  els.vcallSignoutBtn.addEventListener('click', handleExit);
  els.paywallSwitchBtn.addEventListener('click', handleExit);

  // 8. ₹99 Payment Flow
  function loadRazorpaySdk() {
    if (window.Razorpay) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'https://checkout.razorpay.com/v1/checkout.js';
      script.onload = resolve;
      script.onerror = () => reject(new Error('Could not load Razorpay checkout SDK.'));
      document.head.append(script);
    });
  }

  function stopUpiPolling() {
    if (upiPollTimer) {
      clearInterval(upiPollTimer);
      upiPollTimer = null;
    }
  }

  async function checkUpiOrderStatus(manual = false) {
    if (!pendingUpiOrderId) return;
    if (manual) {
      els.upiCheckStatusBtn.disabled = true;
      els.upiStatusText.textContent = 'Checking payment status…';
    }
    try {
      const res = await fetch(`/api/payments/status/${encodeURIComponent(pendingUpiOrderId)}`, {
        credentials: 'same-origin'
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.paid && data.user) {
        stopUpiPolling();
        pendingUpiOrderId = null;
        if (els.upiCheckoutDialog.open) els.upiCheckoutDialog.close();
        routeUser(data.user);
        return;
      }
      if (manual) {
        els.upiStatusText.textContent = 'Payment not confirmed yet. Complete payment and check again.';
      }
    } catch {
      if (manual) {
        els.upiStatusText.textContent = 'Unable to check right now. Retrying automatically…';
      }
    } finally {
      if (manual) els.upiCheckStatusBtn.disabled = false;
    }
  }

  function startUpiCheckout(order) {
    stopUpiPolling();
    pendingUpiOrderId = order.orderId;
    els.upiStatusText.textContent = 'Waiting for UPI payment confirmation…';

    if (order.paymentUrl) {
      els.upiOpenPageBtn.href = order.paymentUrl;
      els.upiOpenPageBtn.hidden = false;
    } else {
      els.upiOpenPageBtn.hidden = true;
    }

    if (order.upiIntent) {
      els.upiIntentBtn.href = order.upiIntent;
      els.upiIntentBtn.hidden = false;
    } else {
      els.upiIntentBtn.hidden = true;
    }

    els.upiCheckoutDialog.showModal();
    upiPollTimer = setInterval(() => checkUpiOrderStatus(false), 4000);
  }

  els.upiCheckoutDialog.addEventListener('close', stopUpiPolling);
  els.upiCheckStatusBtn.addEventListener('click', () => checkUpiOrderStatus(true));

  els.payNowBtn.addEventListener('click', async () => {
    const retryMsg =
      'Payment is waking up — please tap the button again until it opens. / पेमेंट चालू हो रहा है — कृपया खुलने तक बटन दोबारा दबाएं।';
    els.payError.hidden = true;
    els.payNowBtn.disabled = true;

    const slowTimer = setTimeout(() => {
      els.payError.textContent = retryMsg;
      els.payError.hidden = false;
    }, 4000);

    try {
      const order = await postJson('/api/payments/create-order', {});
      clearTimeout(slowTimer);
      els.payError.hidden = true;
      if (order.alreadyPaid && order.user) {
        routeUser(order.user);
        return;
      }

      if (order.mode === 'upi_gateway') {
        startUpiCheckout(order);
      } else if (order.mode === 'razorpay') {
        await loadRazorpaySdk();
        const rzp = new window.Razorpay({
          key: order.keyId,
          amount: order.amount,
          currency: order.currency,
          name: 'GirlVcallAI',
          description: '1-Month Member Access Pass (₹99)',
          order_id: order.orderId,
          prefill: {
            name: currentUser?.fullName || ''
          },
          theme: { color: '#0f5c4d' },
          handler: async (response) => {
            try {
              const verified = await postJson('/api/payments/verify', {
                orderId: response.razorpay_order_id,
                paymentId: response.razorpay_payment_id,
                signature: response.razorpay_signature
              });
              routeUser(verified.user);
            } catch (err) {
              els.payError.textContent = err.message;
              els.payError.hidden = false;
            }
          }
        });
        rzp.open();
      } else {
        pendingDemoOrderId = order.orderId;
        els.demoCheckoutDialog.showModal();
      }
    } catch {
      clearTimeout(slowTimer);
      els.payError.textContent = retryMsg;
      els.payError.hidden = false;
    } finally {
      clearTimeout(slowTimer);
      els.payNowBtn.disabled = false;
    }
  });

  els.confirmDemoPayBtn.addEventListener('click', async () => {
    if (!pendingDemoOrderId) return;
    els.confirmDemoPayBtn.disabled = true;
    try {
      const verified = await postJson('/api/payments/verify', {
        orderId: pendingDemoOrderId
      });
      els.demoCheckoutDialog.close();
      routeUser(verified.user);
    } catch (err) {
      els.demoCheckoutDialog.close();
      els.payError.textContent = err.message;
      els.payError.hidden = false;
    } finally {
      els.confirmDemoPayBtn.disabled = false;
    }
  });

  // 9. Bootstrap Session & Payment Config
  async function loadPaymentConfig() {
    try {
      const res = await fetch('/api/payments/config', { credentials: 'same-origin' });
      if (res.ok) {
        paymentConfig = await res.json();
        els.payAmountDisplay.textContent = String(paymentConfig.amountInr || 99);
        els.payModePill.hidden = paymentConfig.mode !== 'demo';
      }
    } catch {
      // Keep default ₹99 display
    }
  }

  async function bootstrapSession() {
    if (window.location.search.includes('payment=return')) {
      window.history.replaceState({}, document.title, window.location.pathname);
    }
    showView('loading');
    await loadPaymentConfig();
    try {
      const res = await fetch('/api/auth/me', { credentials: 'same-origin' });
      if (!res.ok) {
        routeUser(null);
        return;
      }
      const { user } = await res.json();
      routeUser(user);
    } catch {
      routeUser(null);
    }
  }

  bootstrapSession();
})();
