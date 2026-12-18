'use strict';

(() => {
  const views = {
    loading: document.getElementById('view-loading'),
    auth: document.getElementById('view-auth'),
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
    tabLogin: document.getElementById('tab-login'),
    tabSignup: document.getElementById('tab-signup'),
    panelLogin: document.getElementById('panel-login'),
    panelSignup: document.getElementById('panel-signup'),
    loginForm: document.getElementById('login-form'),
    signupForm: document.getElementById('signup-form'),
    authServerError: document.getElementById('auth-server-error'),
    loginPhone: document.getElementById('login-phone'),
    signupPhone: document.getElementById('signup-phone'),
    sendOtpBtn: document.getElementById('send-otp-btn'),
    otpVerifyGroup: document.getElementById('otp-verify-group'),
    signupOtp: document.getElementById('signup-otp'),
    verifyOtpBtn: document.getElementById('verify-otp-btn'),
    demoOtpHint: document.getElementById('demo-otp-hint'),
    phoneVerifiedBadge: document.getElementById('phone-verified-badge'),
    paywallUserPhone: document.getElementById('paywall-user-phone'),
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
    cooldownTimer: document.getElementById('cooldown-timer'),
    srAnnouncer: document.getElementById('sr-announcer'),
    installDialog: document.getElementById('dialog-install'),
    termsDialog: document.getElementById('dialog-terms'),
    agreeTermsDialogBtn: document.getElementById('agree-terms-dialog-btn'),
    signupAdultCheckbox: document.getElementById('signup-adult')
  };

  let currentUser = null;
  let deferredInstallPrompt = null;
  let pendingDemoOrderId = null;
  let pendingUpiOrderId = null;
  let upiPollTimer = null;
  let cooldownInterval = null;
  let paymentConfig = { amountInr: 99, mode: 'demo', keyId: null };
  let verifiedPhoneToken = null;
  let verifiedPhoneNormalized = null;
  let otpAbortController = null;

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

  // 3. Modern Web Guidance: Dialog closedby="any" fallback & Declarative Triggers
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

  if (els.agreeTermsDialogBtn && els.signupAdultCheckbox) {
    els.agreeTermsDialogBtn.addEventListener('click', () => {
      els.signupAdultCheckbox.checked = true;
      dirtyMap.set(els.signupAdultCheckbox, { interacted: true });
      syncAria(els.signupAdultCheckbox, false);
      if (els.termsDialog && els.termsDialog.open) {
        els.termsDialog.close();
      }
    });
  }

  // 4. Modern Web Guidance: Accessible Validation Sync (:user-invalid + ARIA live announcer)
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

  // Show/Hide Password Toggles
  document.querySelectorAll('[data-toggle-pw]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const input = document.getElementById(btn.dataset.togglePw);
      if (!input) return;
      const revealing = input.type === 'password';
      input.type = revealing ? 'text' : 'password';
      btn.textContent = revealing ? 'Hide' : 'Show';
      btn.setAttribute('aria-pressed', revealing ? 'true' : 'false');
      btn.setAttribute('aria-label', revealing ? 'Hide password' : 'Show password');
    });
  });

  // 5. View Router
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

  function routeUser(user) {
    currentUser = user;
    if (!user) {
      window.LumiVCall.teardown();
      showView('auth');
      return;
    }

    if (!user.hasPaid) {
      window.LumiVCall.teardown();
      els.paywallUserPhone.textContent = user.phone;
      showView('paywall');
      return;
    }

    if (user.accessStatus === 'cooldown' && user.cooldownUntil) {
      enterCooldown(user.cooldownUntil);
      return;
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

  // 6. Auth Tabs, SMS OTP & Submissions
  function stopSmsOtpListener() {
    if (otpAbortController) {
      otpAbortController.abort();
      otpAbortController = null;
    }
  }

  async function startSmsOtpListener() {
    if (!els.signupOtp || !('OTPCredential' in window)) return;
    stopSmsOtpListener();
    const ac = new AbortController();
    otpAbortController = ac;
    try {
      const otp = await navigator.credentials.get({
        otp: { transport: ['sms'] },
        signal: ac.signal
      });
      if (!otp || !otp.code) return;
      els.signupOtp.value = otp.code;
      await verifyEnteredOtp();
    } catch (err) {
      if (err && err.name === 'AbortError') return;
    }
  }

  function resetPhoneVerificationState() {
    verifiedPhoneToken = null;
    verifiedPhoneNormalized = null;
    els.phoneVerifiedBadge.hidden = true;
  }

  els.signupPhone.addEventListener('input', () => {
    resetPhoneVerificationState();
    els.otpVerifyGroup.hidden = true;
    els.demoOtpHint.hidden = true;
    els.signupOtp.value = '';
    els.sendOtpBtn.textContent = 'Send OTP';
    stopSmsOtpListener();
  });

  function switchAuthTab(mode) {
    const isLogin = mode === 'login';
    els.tabLogin.classList.toggle('is-active', isLogin);
    els.tabSignup.classList.toggle('is-active', !isLogin);
    els.tabLogin.setAttribute('aria-selected', isLogin ? 'true' : 'false');
    els.tabSignup.setAttribute('aria-selected', !isLogin ? 'true' : 'false');
    els.panelLogin.hidden = !isLogin;
    els.panelSignup.hidden = isLogin;
    els.authServerError.hidden = true;
    if (isLogin) stopSmsOtpListener();
  }

  els.tabLogin.addEventListener('click', () => switchAuthTab('login'));
  els.tabSignup.addEventListener('click', () => switchAuthTab('signup'));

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

  els.sendOtpBtn.addEventListener('click', async () => {
    els.authServerError.hidden = true;
    if (!els.signupPhone.checkValidity()) {
      dirtyMap.set(els.signupPhone, { interacted: true });
      syncAria(els.signupPhone, true);
      els.signupPhone.focus();
      return;
    }

    els.sendOtpBtn.disabled = true;
    resetPhoneVerificationState();

    try {
      const data = await postJson('/api/auth/send-otp', {
        phone: els.signupPhone.value.trim(),
        purpose: 'signup'
      });

      els.otpVerifyGroup.hidden = false;
      els.sendOtpBtn.textContent = 'Resend OTP';
      if (data.mode === 'demo' && data.demoOtp) {
        els.demoOtpHint.textContent = `Sandbox SMS mode: your OTP code is ${data.demoOtp}`;
        els.demoOtpHint.hidden = false;
      } else {
        els.demoOtpHint.hidden = true;
      }
      els.signupOtp.value = '';
      els.signupOtp.focus();
      startSmsOtpListener();
    } catch (err) {
      els.authServerError.textContent = err.message;
      els.authServerError.hidden = false;
    } finally {
      els.sendOtpBtn.disabled = false;
    }
  });

  async function verifyEnteredOtp() {
    els.authServerError.hidden = true;
    const code = els.signupOtp.value.trim();
    if (!/^\d{6}$/.test(code)) {
      dirtyMap.set(els.signupOtp, { interacted: true });
      syncAria(els.signupOtp, true);
      els.signupOtp.focus();
      return;
    }

    stopSmsOtpListener();
    els.verifyOtpBtn.disabled = true;
    try {
      const data = await postJson('/api/auth/verify-otp', {
        phone: els.signupPhone.value.trim(),
        otp: code
      });
      verifiedPhoneToken = data.verificationToken;
      verifiedPhoneNormalized = data.phone;
      els.otpVerifyGroup.hidden = true;
      els.demoOtpHint.hidden = true;
      els.phoneVerifiedBadge.hidden = false;
      els.sendOtpBtn.textContent = 'Verified';
    } catch (err) {
      els.authServerError.textContent = err.message;
      els.authServerError.hidden = false;
    } finally {
      els.verifyOtpBtn.disabled = false;
    }
  }

  els.verifyOtpBtn.addEventListener('click', verifyEnteredOtp);

  els.loginForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    els.authServerError.hidden = true;
    if (!els.loginForm.checkValidity()) {
      const firstInvalid = els.loginForm.querySelector(':invalid');
      if (firstInvalid) firstInvalid.focus();
      return;
    }

    const submitBtn = document.getElementById('login-submit-btn');
    submitBtn.disabled = true;
    try {
      const { user } = await postJson('/api/auth/login', {
        phone: els.loginPhone.value.trim(),
        password: document.getElementById('login-password').value
      });
      routeUser(user);
    } catch (err) {
      els.authServerError.textContent = err.message;
      els.authServerError.hidden = false;
    } finally {
      submitBtn.disabled = false;
    }
  });

  els.signupForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    stopSmsOtpListener();
    els.authServerError.hidden = true;
    if (!els.signupForm.checkValidity()) {
      const firstInvalid = els.signupForm.querySelector(':invalid');
      if (firstInvalid) firstInvalid.focus();
      return;
    }

    if (!verifiedPhoneToken || !verifiedPhoneNormalized) {
      els.authServerError.textContent = 'Please tap "Send OTP" and verify your mobile number first.';
      els.authServerError.hidden = false;
      if (els.otpVerifyGroup.hidden) {
        els.sendOtpBtn.focus();
      } else {
        els.signupOtp.focus();
      }
      return;
    }

    const submitBtn = document.getElementById('signup-submit-btn');
    submitBtn.disabled = true;
    try {
      const { user } = await postJson('/api/auth/signup', {
        fullName: document.getElementById('signup-name').value.trim(),
        phone: verifiedPhoneNormalized,
        verificationToken: verifiedPhoneToken,
        password: document.getElementById('signup-password').value,
        gender: document.getElementById('signup-gender').value,
        isAdult: document.getElementById('signup-adult').checked,
        acceptedTerms: document.getElementById('signup-adult').checked
      });
      resetPhoneVerificationState();
      routeUser(user);
    } catch (err) {
      els.authServerError.textContent = err.message;
      els.authServerError.hidden = false;
    } finally {
      submitBtn.disabled = false;
    }
  });

  async function handleLogout() {
    window.LumiVCall.teardown();
    const csrfToken = getCsrfToken();
    await fetch('/api/auth/logout', {
      method: 'POST',
      credentials: 'same-origin',
      headers: csrfToken ? { 'X-CSRF-Token': csrfToken } : {}
    }).catch(() => {});
    routeUser(null);
  }

  els.logoutBtn.addEventListener('click', handleLogout);
  els.vcallSignoutBtn.addEventListener('click', handleLogout);

  // 7. ₹99 Payment Flow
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

  els.payNowBtn.addEventListener('click', async () => {
    els.payError.hidden = true;
    els.payNowBtn.disabled = true;

    try {
      const order = await postJson('/api/payments/create-order', {});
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
          description: 'Member Access Pass (₹99)',
          order_id: order.orderId,
          prefill: {
            name: currentUser?.fullName || '',
            contact: currentUser?.phone || ''
          },
          theme: { color: '#e11d48' },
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
    } catch (err) {
      els.payError.textContent = err.message;
      els.payError.hidden = false;
    } finally {
      els.payNowBtn.disabled = false;
    }
  });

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

  // 8. Bootstrap Session & Payment Config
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
