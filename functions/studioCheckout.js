'use strict';

/**
 * Studio checkout session bridge.
 * Payment quotes, PortOne verification, and grants stay in the existing purchase functions.
 * This only binds a signed-in Studio user to one server-priced product for a short time.
 */

const crypto = require('crypto');
const catalogEngine = require('./catalogEngine');

const SESSION_TTL_MS = 15 * 60 * 1000;
const SESSION_ID_RE = /^[a-f0-9]{32}$/;

function httpError(status, code, message) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

function newSessionId() {
  return crypto.randomBytes(16).toString('hex');
}

function saleOpen(product) {
  const status = String(product?.status || 'active').trim().toLowerCase();
  return status === 'active';
}

function sessionLang(value) {
  const lang = String(value || 'ko').toLowerCase();
  return lang === 'en' || lang === 'ja' ? lang : 'ko';
}

function payMethodFor(lang) {
  return lang === 'ko' ? 'kakaopay' : 'paypal';
}

function expiresDate(row) {
  if (row?.expiresAt && typeof row.expiresAt.toDate === 'function') return row.expiresAt.toDate();
  return new Date(row?.expiresAt || 0);
}

function sessionExpired(row) {
  const expires = expiresDate(row);
  return !(expires instanceof Date) || Number.isNaN(expires.getTime()) || expires.getTime() <= Date.now();
}

async function loadPricedProduct(db, productId) {
  const pid = catalogEngine.normalizeProductId(productId);
  const credit = catalogEngine.isCreditProductId(pid);
  const license = catalogEngine.isLicenseProductId(pid);
  if (!credit && !license) {
    throw httpError(400, 'PRODUCT_INVALID', '판매 중인 상품이 아닙니다.');
  }
  const docId = catalogEngine.firestoreDocId(pid);
  const snap = await db.collection('products').doc(docId).get();
  if (!snap.exists) throw httpError(404, 'PRODUCT_MISSING', '상품을 찾을 수 없습니다.');
  const stored = snap.data() || {};
  const storedPrice = Number(stored.listPriceKrw != null ? stored.listPriceKrw : stored.regions?.KR?.listPrice);
  if (!Number.isFinite(storedPrice) || !(storedPrice > 0)) {
    throw httpError(403, 'PRICE_UNAVAILABLE', '서버 상품 가격을 확인하지 못했습니다.');
  }
  const raw = catalogEngine.hydrateProduct(snap.id, stored);
  if (!saleOpen(raw)) throw httpError(403, 'SALE_DISABLED', '현재 판매 중이 아닌 상품입니다.');
  const promoSnap = await db.collection('promotions').get();
  const promotions = promoSnap.docs.map((doc) => ({ id: doc.id, promotionId: doc.id, ...(doc.data() || {}) }));
  const charge = catalogEngine.computeCharge(raw, promotions, new Date(), 'KRW');
  if (!charge || charge.ok !== true || !(Number(charge.effectivePrice) > 0)) {
    throw httpError(403, charge?.code || 'SALE_DISABLED', '현재 판매 중이 아닌 상품입니다.');
  }
  const credits = Math.round(Number(raw.creditAmount || raw.credits || 0));
  if (credit && !(credits > 0)) {
    throw httpError(400, 'CREDIT_AMOUNT_INVALID', 'Credit 지급량이 올바르지 않습니다.');
  }
  return {
    productId: pid,
    kind: credit ? 'credits' : 'license',
    nameKo: String(raw.nameKo || raw.name || pid),
    nameEn: String(raw.nameEn || raw.name || pid),
    nameJa: String(raw.nameJa || raw.nameEn || raw.name || pid),
    credits: credit ? credits : 0,
    bonusCredits: credit ? Math.round(Number(raw.bonusCredits || raw.bonus || 0)) : 0,
    durationDays: license && pid !== 'LIFETIME' ? Math.round(Number(raw.durationDays || 0)) : 0,
    lifetime: pid === 'LIFETIME',
    listPriceKrw: Math.round(Number(charge.basePrice || charge.listPriceKrw || 0)),
    amountKrw: Math.round(Number(charge.effectivePrice)),
    discountPercent: Math.round(Number(charge.discountPercent || 0)),
    orderNameKo: String(raw.orderNameKo || raw.nameKo || pid),
    currency: 'KRW'
  };
}

function publicSession(sessionId, row, product) {
  const expires = expiresDate(row);
  return {
    ok: true,
    sessionId,
    orderId: String(row.orderId || sessionId),
    status: String(row.status || '') === 'paid' ? 'paid' : (sessionExpired(row) ? 'expired' : String(row.status || 'open')),
    uid: row.uid,
    productId: row.productId,
    kind: row.kind,
    amountKrw: Number(row.amountKrw),
    currency: row.currency || 'KRW',
    payMethod: row.payMethod || payMethodFor(row.lang || 'ko'),
    lang: row.lang || 'ko',
    expiresAt: expires instanceof Date && !Number.isNaN(expires.getTime()) ? expires.toISOString() : '',
    product: product || undefined
  };
}

function createHandlers({ db, admin, cors, requireUser }) {
  async function createStudioCheckoutSession(req, res) {
    if (cors(req, res)) return;
    if (req.method !== 'POST') return res.status(405).json({ ok: false, message: 'POST only' });
    try {
      const user = await requireUser(req);
      const body = req.body || {};
      const product = await loadPricedProduct(db, body.productId);
      const lang = sessionLang(body.lang);
      const sessionId = newSessionId();
      const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
      const payMethod = payMethodFor(lang);
      await db.collection('studioCheckoutSessions').doc(sessionId).set({
        uid: user.uid,
        orderId: sessionId,
        productId: product.productId,
        kind: product.kind,
        amountKrw: product.amountKrw,
        listPriceKrw: product.listPriceKrw,
        credits: product.credits,
        currency: 'KRW',
        payMethod,
        lang,
        status: 'open',
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
        expiresAt: admin.firestore.Timestamp.fromDate(expiresAt)
      });
      return res.json({
        ok: true,
        sessionId,
        orderId: sessionId,
        status: 'open',
        expiresAt: expiresAt.toISOString(),
        productId: product.productId,
        kind: product.kind,
        amountKrw: product.amountKrw,
        currency: 'KRW',
        payMethod
      });
    } catch (err) {
      return res.status(err.status || 400).json({
        ok: false,
        code: err.code || 'SESSION_FAILED',
        message: err.message || '결제 세션을 만들지 못했습니다.'
      });
    }
  }

  async function redeemStudioCheckoutSession(req, res) {
    if (cors(req, res)) return;
    if (req.method !== 'POST') return res.status(405).json({ ok: false, message: 'POST only' });
    try {
      const body = req.body || {};
      const sessionId = String(body.sessionId || '').trim().toLowerCase();
      if (!SESSION_ID_RE.test(sessionId)) {
        throw httpError(400, 'SESSION_INVALID', '결제 세션이 올바르지 않습니다.');
      }
      const ref = db.collection('studioCheckoutSessions').doc(sessionId);
      const snap = await ref.get();
      if (!snap.exists) throw httpError(404, 'SESSION_MISSING', '결제 세션을 찾을 수 없습니다.');
      const row = snap.data() || {};
      if (sessionExpired(row)) {
        throw httpError(410, 'SESSION_EXPIRED', '결제 세션이 만료되었습니다. Studio에서 다시 시작해 주세요.');
      }
      const status = String(row.status || '');
      if (status === 'paid' || status === 'closed') {
        throw httpError(409, 'SESSION_CLOSED', '이미 종료된 결제 세션입니다.');
      }
      if (status !== 'open' && status !== 'redeemed') {
        throw httpError(409, 'SESSION_CLOSED', '이미 종료된 결제 세션입니다.');
      }
      const requestedProduct = String(body.productId || '').trim();
      if (requestedProduct && catalogEngine.normalizeProductId(requestedProduct) !== String(row.productId || '')) {
        throw httpError(409, 'SESSION_PRODUCT_MISMATCH', '결제 세션의 상품과 일치하지 않습니다.');
      }
      const requestedUid = String(body.uid || '').trim();
      if (requestedUid && requestedUid !== String(row.uid || '')) {
        throw httpError(403, 'SESSION_UID_MISMATCH', '결제 세션의 계정과 일치하지 않습니다.');
      }
      const product = await loadPricedProduct(db, row.productId);
      if (product.amountKrw !== Number(row.amountKrw)) {
        throw httpError(409, 'PRICE_CHANGED', '상품 가격이 변경되었습니다. Studio에서 다시 선택해 주세요.');
      }
      await ref.set({
        status: 'redeemed',
        redeemedAt: admin.firestore.FieldValue.serverTimestamp(),
        redeemCount: Number(row.redeemCount || 0) + 1
      }, { merge: true });
      const customToken = await admin.auth().createCustomToken(String(row.uid), {
        studioCheckout: sessionId
      });
      return res.json({
        ok: true,
        customToken,
        uid: row.uid,
        lang: row.lang || 'ko',
        orderId: String(row.orderId || sessionId),
        currency: row.currency || 'KRW',
        payMethod: row.payMethod || payMethodFor(row.lang || 'ko'),
        product
      });
    } catch (err) {
      return res.status(err.status || 400).json({
        ok: false,
        code: err.code || 'SESSION_REDEEM_FAILED',
        message: err.message || '결제 세션을 확인하지 못했습니다.'
      });
    }
  }

  async function getStudioCheckoutSession(req, res) {
    if (cors(req, res)) return;
    if (req.method !== 'POST') return res.status(405).json({ ok: false, message: 'POST only' });
    try {
      const user = await requireUser(req);
      const sessionId = String((req.body || {}).sessionId || '').trim().toLowerCase();
      if (!SESSION_ID_RE.test(sessionId)) {
        throw httpError(400, 'SESSION_INVALID', '결제 세션이 올바르지 않습니다.');
      }
      const snap = await db.collection('studioCheckoutSessions').doc(sessionId).get();
      if (!snap.exists) throw httpError(404, 'SESSION_MISSING', '결제 세션을 찾을 수 없습니다.');
      const row = snap.data() || {};
      if (String(row.uid || '') !== String(user.uid || '')) {
        throw httpError(403, 'SESSION_UID_MISMATCH', '결제 세션의 계정과 일치하지 않습니다.');
      }
      return res.json(publicSession(sessionId, row));
    } catch (err) {
      return res.status(err.status || 400).json({
        ok: false,
        code: err.code || 'SESSION_STATUS_FAILED',
        message: err.message || '결제 세션 상태를 확인하지 못했습니다.'
      });
    }
  }

  async function markStudioCheckoutPaid({ uid, sessionId, productId, paymentRef, kind }) {
    const id = String(sessionId || '').trim().toLowerCase();
    if (!SESSION_ID_RE.test(id) || !uid || !paymentRef) return false;
    const ref = db.collection('studioCheckoutSessions').doc(id);
    const snap = await ref.get();
    if (!snap.exists) return false;
    const row = snap.data() || {};
    if (String(row.uid || '') !== String(uid)) return false;
    if (productId && catalogEngine.normalizeProductId(productId) !== String(row.productId || '')) return false;
    if (sessionExpired(row) && String(row.status || '') !== 'paid') return false;
    const paidKind = kind || row.kind;
    if (paidKind === 'credits') {
      const purchase = await db.collection('creditPurchases').doc(String(paymentRef)).get();
      const data = purchase.exists ? (purchase.data() || {}) : {};
      const credited = purchase.exists && String(data.uid || '') === String(uid)
        && (data.status === 'credited' || data.granted === true);
      if (!credited) return false;
    } else {
      const order = await db.collection('orders').doc(String(paymentRef)).get();
      let data = order.exists ? (order.data() || {}) : {};
      if (!order.exists) {
        const query = await db.collection('orders').where('paypalOrderId', '==', String(paymentRef)).limit(1).get();
        if (query.empty) return false;
        data = query.docs[0].data() || {};
      }
      if (String(data.uid || '') !== String(uid) || String(data.status || '') !== 'completed') return false;
    }
    await ref.set({
      status: 'paid',
      paymentRef: String(paymentRef),
      paidAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
    return true;
  }

  async function assertCheckoutSession(user, body) {
    const sessionId = String(user?.studioCheckout || '').trim().toLowerCase();
    if (!SESSION_ID_RE.test(sessionId)) {
      throw httpError(403, 'CHECKOUT_SCOPE', '결제 세션 권한이 올바르지 않습니다.');
    }
    const snap = await db.collection('studioCheckoutSessions').doc(sessionId).get();
    if (!snap.exists) throw httpError(404, 'SESSION_MISSING', '결제 세션을 찾을 수 없습니다.');
    const row = snap.data() || {};
    if (String(row.uid || '') !== String(user.uid || '')) {
      throw httpError(403, 'SESSION_UID_MISMATCH', '결제 세션의 계정과 일치하지 않습니다.');
    }
    if (sessionExpired(row)) throw httpError(410, 'SESSION_EXPIRED', '결제 세션이 만료되었습니다.');
    const status = String(row.status || '');
    if (status === 'paid' || status === 'closed') {
      throw httpError(409, 'SESSION_CLOSED', '이미 종료된 결제 세션입니다.');
    }
    const requested = String(body?.productId || '').trim();
    if (requested && catalogEngine.normalizeProductId(requested) !== String(row.productId || '')) {
      throw httpError(409, 'SESSION_PRODUCT_MISMATCH', '결제 세션의 상품과 일치하지 않습니다.');
    }
    const product = await loadPricedProduct(db, row.productId);
    if (product.amountKrw !== Number(row.amountKrw)) {
      throw httpError(409, 'PRICE_CHANGED', '상품 가격이 변경되었습니다. Studio에서 다시 선택해 주세요.');
    }
    return { sessionId, row, product };
  }

  return {
    createStudioCheckoutSession,
    redeemStudioCheckoutSession,
    getStudioCheckoutSession,
    loadPricedProduct,
    markStudioCheckoutPaid,
    assertCheckoutSession
  };
}

module.exports = { createHandlers, SESSION_TTL_MS, SESSION_ID_RE, loadPricedProduct };
