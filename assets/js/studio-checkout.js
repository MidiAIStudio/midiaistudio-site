const CONFIG = window.MIDIAI_CONFIG;
const lang = (document.documentElement.lang || 'ko').toLowerCase();
const copy = {
  ko: {
    checking: '주문 정보를 확인하고 있습니다.',
    ready: '선택한 상품의 결제를 진행합니다.',
    paying: '카카오페이 결제창을 여는 중입니다.',
    verifying: '서버에서 결제를 확인하고 있습니다.',
    done: '결제가 확인되었습니다. Studio로 돌아가 주세요.',
    cancel: '결제가 취소되었습니다.',
    fail: '결제를 완료하지 못했습니다.',
    credits: (n) => `${Number(n).toLocaleString('ko-KR')} 크레딧`,
    days: (n) => `${n}일`,
    lifetime: '기간 제한 없음',
    kakao: '카카오페이로 결제하기'
  },
  en: {
    checking: 'Checking the order.',
    ready: 'Continue with the selected product.',
    paying: 'Opening PayPal...',
    verifying: 'Verifying the payment on the server.',
    done: 'Payment confirmed. Return to Studio.',
    cancel: 'Payment was cancelled.',
    fail: 'Payment could not be completed.',
    credits: (n) => `${Number(n).toLocaleString('en-US')} credits`,
    days: (n) => `${n} days`,
    lifetime: 'No expiry',
    kakao: 'Pay with PayPal'
  },
  ja: {
    checking: '注文内容を確認しています。',
    ready: '選択した商品の決済を進めます。',
    paying: 'PayPalを開いています...',
    verifying: 'サーバーで決済を確認しています。',
    done: '決済を確認しました。Studioに戻ってください。',
    cancel: '決済がキャンセルされました。',
    fail: '決済を完了できませんでした。',
    credits: (n) => `${Number(n).toLocaleString('ja-JP')} クレジット`,
    days: (n) => `${n}日`,
    lifetime: '期限なし',
    kakao: 'PayPalで支払う'
  }
}[lang] || null;
const text = copy || {
  checking: 'Checking the order.',
  ready: 'Continue with the selected product.',
  paying: 'Opening checkout...',
  verifying: 'Verifying the payment on the server.',
  done: 'Payment confirmed. Return to Studio.',
  cancel: 'Payment was cancelled.',
  fail: 'Payment could not be completed.',
  credits: (n) => String(n),
  days: (n) => String(n),
  lifetime: 'Lifetime',
  kakao: 'Pay'
};

const statusEl = document.getElementById('status');
const orderEl = document.getElementById('order');
const payBtn = document.getElementById('payBtn');
const paypalMount = document.getElementById('paypalButtons');

function setStatus(message, bad) {
  statusEl.textContent = message;
  statusEl.style.color = bad ? '#ffb4b4' : '#c5cde0';
}

function functionsBase(name) {
  const host = location.hostname;
  if (host === 'localhost' || host === '127.0.0.1') {
    const override = new URLSearchParams(location.search).get('functions');
    if (override) return override.replace(/\/$/, '');
  }
  return CONFIG.functionsBaseFor(name);
}

async function callFunction(name, payload, token) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${functionsBase(name)}/${name}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload || {})
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) {
    throw Object.assign(new Error(data.message || `${name} failed`), { code: data.code, data });
  }
  return data;
}

function paymentId(uid) {
  const uidPart = String(uid || 'user').replace(/[^a-zA-Z0-9]/g, '').slice(0, 8) || 'user';
  const rand = (crypto.randomUUID ? crypto.randomUUID() : String(Date.now())).replace(/[^a-zA-Z0-9]/g, '').slice(0, 8);
  return `midiai-kakao-${uidPart}-${Date.now().toString(36)}-${rand}`.slice(0, 64);
}

function productLabel(product) {
  if (lang === 'en') return product.nameEn || product.nameKo || product.productId;
  if (lang === 'ja') return product.nameJa || product.nameEn || product.productId;
  return product.nameKo || product.productId;
}

function metaLabel(product) {
  if (product.kind === 'credits') return text.credits(product.credits);
  if (product.productId === 'LIFETIME') return text.lifetime;
  return text.days(product.durationDays || 0);
}

function amountLabel(product, quote) {
  if (lang === 'ko') return `${Number(quote?.finalPrice || product.amountKrw).toLocaleString('ko-KR')}원`;
  const usd = Number(quote?.payAmountUsd);
  if (Number.isFinite(usd) && usd > 0) return `$${usd.toFixed(2)} USD`;
  return `${Number(product.amountKrw).toLocaleString('en-US')} KRW`;
}

async function loadPortOne() {
  const mod = await import('https://cdn.portone.io/v2/browser-sdk.esm.js');
  const sdk = mod.default?.requestPayment ? mod.default : (mod.requestPayment ? mod : mod.default);
  if (!sdk || typeof sdk.requestPayment !== 'function') throw new Error('PortOne SDK');
  return sdk;
}

async function signIn(customToken) {
  const [{ initializeApp }, { getAuth, signInWithCustomToken }] = await Promise.all([
    import('https://www.gstatic.com/firebasejs/10.12.5/firebase-app.js'),
    import('https://www.gstatic.com/firebasejs/10.12.5/firebase-auth.js')
  ]);
  const app = initializeApp(CONFIG.firebase);
  const auth = getAuth(app);
  const cred = await signInWithCustomToken(auth, customToken);
  const token = await cred.user.getIdToken();
  return { user: cred.user, token };
}

async function payKakao(state) {
  payBtn.disabled = true;
  setStatus(text.paying);
  const product = state.product;
  try {
    if (product.kind === 'license') {
      const eligibility = await callFunction('checkPurchaseEligibility', {
        paymentId: state.paymentId,
        productId: product.productId,
        sessionId: state.sessionId
      }, state.token);
      if (!eligibility.eligible) throw new Error(eligibility.message || text.fail);
    }
    const quoteName = product.kind === 'credits' ? 'createCreditPurchaseQuote' : 'createPurchaseQuote';
    const quote = await callFunction(quoteName, { productId: product.productId, sessionId: state.sessionId }, state.token);
    const amount = Number(quote.finalPrice);
    if (!quote.quoteId || !(amount > 0)) throw new Error(text.fail);
    if (amount !== Number(product.amountKrw)) throw new Error(text.fail);
    document.getElementById('amount').textContent = amountLabel(product, quote);
    const PortOne = await loadPortOne();
    const result = await PortOne.requestPayment({
      storeId: CONFIG.portoneStoreId,
      channelKey: CONFIG.portoneKakaoPayChannelKey,
      paymentId: state.paymentId,
      orderName: product.orderNameKo || productLabel(product),
      totalAmount: amount,
      currency: 'CURRENCY_KRW',
      payMethod: 'EASY_PAY',
      windowType: { pc: 'IFRAME', mobile: 'REDIRECTION' },
      customer: {
        customerId: state.user.uid,
        fullName: state.user.displayName || state.user.email || 'MidiAI User',
        email: state.user.email || undefined
      },
      customData: product.kind === 'credits'
        ? {
            uid: state.user.uid,
            productType: 'credits',
            productId: product.productId,
            quoteId: quote.quoteId,
            mode: CONFIG.portoneMode || 'live'
          }
        : {
            uid: state.user.uid,
            plan: product.productId === 'LIFETIME' ? 'lifetime' : 'period',
            productId: product.productId,
            quoteId: quote.quoteId,
            mode: CONFIG.portoneMode || 'live'
          }
    });
    if (result?.code) {
      const cancelled = /CANCEL|USER_CANCEL/i.test(String(result.code)) || /취소|cancel/i.test(String(result.message || ''));
      if (product.kind === 'license') {
        try { await callFunction('releasePurchaseLock', { paymentId: state.paymentId, sessionId: state.sessionId }, state.token); } catch (_) {}
      }
      setStatus(cancelled ? text.cancel : (result.message || text.fail), true);
      payBtn.disabled = false;
      return;
    }
    setStatus(text.verifying);
    if (product.kind === 'credits') {
      const credited = await callFunction('creditPortOnePurchase', {
        paymentId: state.paymentId,
        productId: product.productId,
        quoteId: quote.quoteId,
        sessionId: state.sessionId
      }, state.token);
      if (!credited?.ok) throw new Error(text.fail);
    } else {
      const verified = await callFunction('verifyPortOnePaymentAndIssueLicense', {
        paymentId: state.paymentId,
        productId: product.productId,
        quoteId: quote.quoteId,
        sessionId: state.sessionId,
        transactionType: result?.transactionType || result?.type || undefined
      }, state.token);
      if (!verified?.ok || !verified?.licenseGranted) throw new Error(text.fail);
    }
    setStatus(text.done);
  } catch (err) {
    setStatus(err?.message || text.fail, true);
    payBtn.disabled = false;
  }
}

async function mountPayPal(state) {
  payBtn.hidden = true;
  paypalMount.hidden = false;
  const product = state.product;
  const quoteName = product.kind === 'credits' ? 'createCreditPurchaseQuote' : 'createPurchaseQuote';
  const quote = await callFunction(quoteName, { productId: product.productId, currency: 'USD', sessionId: state.sessionId }, state.token);
  if (String(quote.currency || '').toUpperCase() !== 'USD' || !(Number(quote.payAmountUsd) > 0)) {
    throw new Error(text.fail);
  }
  document.getElementById('amount').textContent = amountLabel(product, quote);
  await new Promise((resolve, reject) => {
    const script = document.createElement('script');
    const locale = lang === 'ja' ? 'ja_JP' : 'en_US';
    script.src = `https://www.paypal.com/sdk/js?client-id=${encodeURIComponent(CONFIG.paypalClientId)}&currency=USD&intent=capture&locale=${locale}`;
    script.onload = resolve;
    script.onerror = () => reject(new Error(text.fail));
    document.body.appendChild(script);
  });
  window.paypal.Buttons({
    createOrder: async () => {
      setStatus(text.paying);
      const order = await callFunction('createPayPalOrder', {
        quoteId: quote.quoteId,
        productId: product.productId,
        sessionId: state.sessionId
      }, state.token);
      if (!order.id) throw new Error(text.fail);
      return order.id;
    },
    onApprove: async (data) => {
      setStatus(text.verifying);
      const captured = await callFunction('capturePayPalOrder', {
        orderId: data.orderID,
        productId: product.productId,
        sessionId: state.sessionId
      }, state.token);
      if (!captured?.ok && !captured?.alreadyCompleted) throw new Error(text.fail);
      setStatus(text.done);
    },
    onCancel: () => setStatus(text.cancel, true),
    onError: (err) => setStatus(err?.message || text.fail, true)
  }).render('#paypalButtons');
  setStatus(text.ready);
}

async function boot() {
  const sessionId = String(new URLSearchParams(location.search).get('session') || '').trim().toLowerCase();
  if (!/^[a-f0-9]{32}$/.test(sessionId)) {
    setStatus(text.fail, true);
    return;
  }
  history.replaceState(null, '', location.pathname);
  setStatus(text.checking);
  try {
    const redeemed = await callFunction('redeemStudioCheckoutSession', { sessionId });
    const signed = await signIn(redeemed.customToken);
    if (signed.user.uid !== redeemed.uid) throw new Error(text.fail);
    const state = {
      user: signed.user,
      token: signed.token,
      product: redeemed.product,
      paymentId: paymentId(signed.user.uid),
      sessionId
    };
    document.getElementById('productName').textContent = productLabel(state.product);
    document.getElementById('productMeta').textContent = metaLabel(state.product);
    document.getElementById('amount').textContent = amountLabel(state.product, null);
    orderEl.hidden = false;
    if (lang === 'ko') {
      payBtn.textContent = text.kakao;
      payBtn.addEventListener('click', () => payKakao(state));
      setStatus(text.ready);
    } else {
      await mountPayPal(state);
    }
  } catch (err) {
    setStatus(err?.message || text.fail, true);
  }
}

boot();
