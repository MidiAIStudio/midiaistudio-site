/**
 * Official KO bank-transfer purchase — account settings + request + admin confirm/grant.
 * Never auto-grants on user request alone. Reuses entitlementGrants + license write patterns.
 *
 * Final policy: every KO sellable paid catalog product with a supported grant kind
 * (pass / lifetime / credit) can use bank. Obsolete enable/allowMode/allowlist/credit flags
 * are ignored for eligibility (kept only for backward-compatible reads of old docs).
 */
'use strict';

const admin = require('firebase-admin');
const catalogEngine = require('./catalogEngine');
const passEntitlement = require('./passEntitlement');
const userNotify = require('./userNotify');
const creditPurchase = require('./creditPurchase');

const SETTINGS_COL = 'bankTransferSettings';
const SETTINGS_DOC = 'default';
const AUDIT_COL = 'bankTransferSettingsAudit';

const STATUS = {
  DEPOSIT_PENDING: 'deposit_pending',
  DEPOSIT_CONFIRMED: 'deposit_confirmed',
  COMPLETED: 'completed',
  UNVERIFIABLE: 'unverifiable',
  CANCELLED: 'cancelled',
  GRANT_FAILED: 'grant_failed'
};

/**
 * Statuses that block a new same-user+product bank request.
 * cancelled / completed never block repurchase.
 * unverifiable / grant_failed stay blocked to prevent double-use of the same deposit.
 */
const BLOCKING_STATUSES = new Set([
  STATUS.DEPOSIT_PENDING,
  STATUS.DEPOSIT_CONFIRMED,
  STATUS.UNVERIFIABLE,
  STATUS.GRANT_FAILED
]);

/** User may cancel only unpaid pending (not confirmed / granted / unverifiable). */
const USER_CANCELLABLE_STATUSES = new Set([STATUS.DEPOSIT_PENDING]);

/** Admin may cancel test/no-deposit apps — not after confirm/complete/grant. */
const ADMIN_CANCELLABLE_STATUSES = new Set([STATUS.DEPOSIT_PENDING, STATUS.UNVERIFIABLE]);

/** User/admin-facing KO labels for bank payment status (not support reply status). */
const PAYMENT_STATUS_LABEL_KO = Object.freeze({
  deposit_pending: '입금 확인 대기',
  deposit_confirmed: '입금 확인 완료',
  completed: '지급 완료',
  grant_failed: '지급 처리 오류',
  unverifiable: '입금 확인 필요',
  cancelled: '신청 취소'
});

function isBlockingBankStatus(status) {
  return BLOCKING_STATUSES.has(String(status || '').toLowerCase());
}

function orderLooksGranted(order) {
  if (!order) return false;
  return (
    order.licenseIssued === true ||
    order.creditsGranted === true ||
    String(order.status || '') === STATUS.COMPLETED
  );
}

function paymentStatusLabelKo(status) {
  const key = String(status || '').trim().toLowerCase();
  return PAYMENT_STATUS_LABEL_KO[key] || '';
}

/** KST display for KO ticket body, e.g. 2026.12.11 오전 9:17 */
function formatKstDateTime(ms) {
  const d = new Date(Number(ms) || Date.now());
  if (Number.isNaN(d.getTime())) return '';
  try {
    const parts = new Intl.DateTimeFormat('ko-KR', {
      timeZone: 'Asia/Seoul',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true
    }).formatToParts(d);
    const get = (type) => {
      const hit = parts.find((p) => p.type === type);
      return hit ? hit.value : '';
    };
    return `${get('year')}.${get('month')}.${get('day')} ${get('dayPeriod')} ${get('hour')}:${get('minute')}`;
  } catch (_) {
    return d.toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' });
  }
}

function formatKrwAmount(amount) {
  const n = Number(amount);
  if (!Number.isFinite(n)) return '';
  return `${Math.round(n).toLocaleString('ko-KR')}원`;
}

/**
 * User-visible ticket body only — no internal IDs, field names, status codes, or bank dump.
 * Structured fields stay on bankTransferFields / order for systems.
 */
function buildBankTransferUserTicketContent(fields) {
  const f = fields && typeof fields === 'object' ? fields : {};
  const productName = String(f.productName || '').trim() || '상품';
  const amountText = formatKrwAmount(f.amount);
  const depositorName = String(f.depositorName || '').trim() || '-';
  const email = String(f.provisioningEmail || '').trim() || '-';
  const whenMs = Number(f.receivedAt || f.submittedAt || f.receivedAtMs || Date.now());
  const whenText = formatKstDateTime(whenMs);
  const lines = [
    '계좌이체 입금 확인 요청입니다.',
    `구매 상품: ${productName}`,
    amountText ? `입금 금액: ${amountText}` : null,
    `입금자명: ${depositorName}`,
    `지급 계정: ${email}`,
    whenText ? `신청 일시: ${whenText}` : null
  ].filter(Boolean);
  if (f.depositAt) {
    lines.push(`입금 일시(신청자 기재·참고): ${String(f.depositAt).trim()}`);
  }
  return lines.join('\n');
}

function buildBankTransferListPreview(fields) {
  const f = fields && typeof fields === 'object' ? fields : {};
  const amountText = formatKrwAmount(f.amount);
  const depositorName = String(f.depositorName || '').trim();
  const bits = [];
  if (amountText) bits.push(amountText);
  if (depositorName) bits.push(`입금자명: ${depositorName}`);
  return bits.join(' · ').slice(0, 120);
}

/** Patch nested bankTransferFields without wiping sibling keys (Firestore map replace). */
async function syncTicketBankPaymentStatus(db, ticketId, status, extra) {
  const id = String(ticketId || '').trim();
  if (!id || !status) return;
  const patch = {
    'bankTransferFields.status': status,
    bankPaymentStatus: status,
    updatedAt: admin.firestore.FieldValue.serverTimestamp()
  };
  if (extra && typeof extra === 'object') {
    for (const [key, value] of Object.entries(extra)) {
      if (value === undefined) continue;
      patch[`bankTransferFields.${key}`] = value;
    }
  }
  // Keep reply/conversation status separate from payment status labels in UX.
  if (status === STATUS.CANCELLED || status === STATUS.COMPLETED) {
    patch.status = 'closed';
    patch.conversationMode = 'closed';
  }
  try {
    await db.collection('supportTickets').doc(id).update(patch);
  } catch (_) {
    /* ignore missing ticket — orphan order may outlive ticket */
  }
}

async function updateDedupStatus(db, order) {
  const uid = String((order && order.uid) || '');
  const clientRequestId = String((order && order.clientRequestId) || '').trim();
  if (!uid || !clientRequestId) return;
  const status = String((order && order.status) || STATUS.CANCELLED);
  try {
    await db
      .collection('bankTransferDedup')
      .doc(`${uid}_${clientRequestId}`.slice(0, 700))
      .set(
        {
          status,
          updatedAt: admin.firestore.FieldValue.serverTimestamp()
        },
        { merge: true }
      );
  } catch (_) {
    /* ignore */
  }
}

/**
 * Transactional cancel — shared by user cancel, admin cancel, and ticket-close cancel.
 * Concurrent confirm/grant wins or loses atomically; never double-grants via cancel path.
 */
async function cancelBankTransferOrder(db, orderId, {
  actorUid,
  role = 'user',
  memo = '',
  source = 'cancel'
} = {}) {
  const id = String(orderId || '').trim();
  if (!id) throw httpError(400, 'requestId가 필요합니다.', 'REQUEST_ID_REQUIRED');
  const isAdmin = role === 'admin';

  const result = await db.runTransaction(async (tx) => {
    const orderRef = db.collection('orders').doc(id);
    const snap = await tx.get(orderRef);
    if (!snap.exists) throw httpError(404, '계좌이체 신청을 찾을 수 없습니다.', 'NOT_FOUND');
    const order = snap.data() || {};
    if (String(order.paymentMethod || '') !== 'bank_transfer') {
      throw httpError(400, '계좌이체 주문이 아닙니다.', 'NOT_BANK_TRANSFER');
    }
    if (!isAdmin && String(order.uid || '') !== String(actorUid || '')) {
      throw httpError(403, '본인 신청만 취소할 수 있습니다.', 'FORBIDDEN');
    }
    if (orderLooksGranted(order)) {
      throw httpError(409, '이미 지급된 건은 취소할 수 없습니다.', 'ALREADY_GRANTED');
    }
    const status = String(order.status || '');
    if (status === STATUS.CANCELLED) {
      return { ok: true, alreadyCancelled: true, orderId: id, status: STATUS.CANCELLED, order };
    }
    const allowed = isAdmin ? ADMIN_CANCELLABLE_STATUSES : USER_CANCELLABLE_STATUSES;
    if (!allowed.has(status)) {
      throw httpError(
        409,
        isAdmin
          ? '입금 확인·지급 완료(또는 지급 오류) 건은 여기서 취소하지 않습니다. 환불은 별도 정책입니다.'
          : '입금 확인 대기 상태가 아니면 취소할 수 없습니다. 이미 입금하셨다면 고객지원 답변을 기다려 주세요.',
        'CANCEL_NOT_ALLOWED'
      );
    }
    const now = admin.firestore.FieldValue.serverTimestamp();
    tx.set(
      orderRef,
      {
        status: STATUS.CANCELLED,
        verificationStatus: 'cancelled',
        adminMemo: memo || order.adminMemo || '',
        cancelledAt: now,
        cancelledBy: actorUid || '',
        cancelledRole: isAdmin ? 'admin' : 'user',
        cancelSource: source,
        updatedAt: now
      },
      { merge: true }
    );
    return {
      ok: true,
      orderId: id,
      status: STATUS.CANCELLED,
      order: Object.assign({}, order, { status: STATUS.CANCELLED })
    };
  });

  const order = result.order || {};
  await syncTicketBankPaymentStatus(db, order.supportTicketId, STATUS.CANCELLED, {
    requestId: id
  });
  await updateDedupStatus(db, Object.assign({}, order, { status: STATUS.CANCELLED }));
  return { ok: true, orderId: id, status: STATUS.CANCELLED, alreadyCancelled: !!result.alreadyCancelled };
}

async function findOpenBankOrderForProduct(db, uid, productId) {
  const pendingSnap = await db.collection('orders').where('uid', '==', uid).limit(40).get();
  const pid = normalizeProductId(productId);
  for (const d of pendingSnap.docs) {
    const row = d.data() || {};
    if (String(row.paymentMethod || '') !== 'bank_transfer') continue;
    if (normalizeProductId(row.productId) !== pid) continue;
    if (!isBlockingBankStatus(row.status)) continue;
    return { id: d.id, ...row };
  }
  return null;
}

async function ticketExistsForOrder(db, order) {
  const ticketId = String((order && order.supportTicketId) || '').trim();
  if (!ticketId) return { ticketId: '', exists: false };
  try {
    const snap = await db.collection('supportTickets').doc(ticketId).get();
    return { ticketId, exists: snap.exists };
  } catch (_) {
    return { ticketId, exists: false };
  }
}

/** @deprecated Obsolete product-selection modes — ignored for eligibility. Kept for old-doc reads. */
const ALLOW_MODES = Object.freeze(['all_selling', 'selected', 'disabled']);

const DEFAULT_SETTINGS = {
  // Legacy field — no longer gates eligibility. Public config reports ready from account fields.
  enabled: true,
  bankName: '카카오뱅크',
  accountNumber: '3333-37-8700109',
  accountHolder: 'MidiAIStudio',
  userCopyKo:
    '공식 계좌이체로 구매할 수 있습니다. 안내된 금액을 정확히 입금해 주세요. 입금자명은 신청서와 같아야 하며, 같은 건을 중복 신청하지 마세요. 입금 확인·지급이 완료되면 알림으로 안내됩니다.',
  // Obsolete — ignored for blocking. Preserved on old docs for audit/compat reads only.
  allowMode: 'all_selling',
  allowedProductIds: [],
  allowCreditProducts: true
};

function httpError(status, message, code) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

function normalizeProductId(raw) {
  return catalogEngine.normalizeProductId(raw || '');
}

/** @deprecated Obsolete — allowMode is ignored for eligibility. */
function resolveAllowMode(data) {
  const raw = String((data && data.allowMode) || '').trim().toLowerCase();
  if (ALLOW_MODES.includes(raw)) return raw;
  return 'selected';
}

function isAccountConfigured(settings) {
  return !!(
    settings &&
    String(settings.bankName || '').trim() &&
    String(settings.accountNumber || '').trim() &&
    String(settings.accountHolder || '').trim()
  );
}

function normalizeSettings(raw) {
  const data = raw && typeof raw === 'object' ? raw : {};
  let allowed;
  if (Array.isArray(data.allowedProductIds)) {
    allowed = [...new Set(data.allowedProductIds.map(normalizeProductId).filter(Boolean))];
  } else {
    allowed = [];
  }
  // Read obsolete fields for compat/audit only — they never block sellable supported products.
  const allowMode = Object.prototype.hasOwnProperty.call(data, 'allowMode')
    ? resolveAllowMode(data)
    : DEFAULT_SETTINGS.allowMode;
  const allowCreditProducts = Object.prototype.hasOwnProperty.call(data, 'allowCreditProducts')
    ? data.allowCreditProducts === true
    : true;
  return {
    // Legacy enabled is retained for storage/audit; eligibility uses accountConfigured only.
    enabled: data.enabled === true,
    bankName: String(data.bankName || DEFAULT_SETTINGS.bankName).trim() || DEFAULT_SETTINGS.bankName,
    accountNumber: String(data.accountNumber || DEFAULT_SETTINGS.accountNumber).trim() || DEFAULT_SETTINGS.accountNumber,
    accountHolder: String(data.accountHolder || DEFAULT_SETTINGS.accountHolder).trim() || DEFAULT_SETTINGS.accountHolder,
    userCopyKo: String(data.userCopyKo || DEFAULT_SETTINGS.userCopyKo).trim() || DEFAULT_SETTINGS.userCopyKo,
    allowMode,
    allowedProductIds: allowed,
    allowCreditProducts,
    updatedAt: data.updatedAt || null,
    updatedBy: String(data.updatedBy || '').trim()
  };
}

/**
 * Public ops config for FE.
 * Cutover-safe: when account is configured, expose ready=true / enabled=true / all_selling
 * so older FE that still checks obsolete flags still shows bank for sellable products.
 */
function publicSettings(settings) {
  const configured = isAccountConfigured(settings);
  return {
    accountConfigured: configured,
    // Old FE gates on enabled — report ready from account, not stored enabled:false.
    enabled: configured,
    bankName: settings.bankName,
    accountNumber: settings.accountNumber,
    accountHolder: settings.accountHolder,
    userCopyKo: settings.userCopyKo,
    // Obsolete fields returned as non-blocking defaults for old FE cutover.
    allowMode: 'all_selling',
    allowedProductIds: [],
    allowCreditProducts: true
  };
}

async function loadSettings(db) {
  const snap = await db.collection(SETTINGS_COL).doc(SETTINGS_DOC).get();
  if (!snap.exists) {
    return { settings: normalizeSettings(DEFAULT_SETTINGS), settingsSource: 'default' };
  }
  return { settings: normalizeSettings(snap.data() || {}), settingsSource: 'configured' };
}

async function assertAdminUid(db, uid) {
  const snap = await db.collection('users').doc(uid).get();
  const role = String((snap.data() || {}).role || '').toLowerCase();
  if (role !== 'admin' && role !== 'developer' && role !== 'staff') {
    throw httpError(403, '관리자 권한이 필요합니다.', 'FORBIDDEN');
  }
}

/** Admin save: official account + optional user notice only. Obsolete gates are not written from UI. */
async function saveSettings(db, body, uid) {
  await assertAdminUid(db, uid);
  const prev = (await loadSettings(db)).settings;
  const next = normalizeSettings({
    ...prev,
    bankName: body && body.bankName != null ? body.bankName : prev.bankName,
    accountNumber: body && body.accountNumber != null ? body.accountNumber : prev.accountNumber,
    accountHolder: body && body.accountHolder != null ? body.accountHolder : prev.accountHolder,
    userCopyKo: body && body.userCopyKo != null ? body.userCopyKo : prev.userCopyKo
  });
  if (!isAccountConfigured(next)) {
    throw httpError(400, '은행·계좌·예금주 정보가 필요합니다.', 'SETTINGS_INCOMPLETE');
  }
  const stored = {
    // Keep account always "on" for any leftover readers; eligibility ignores this flag.
    enabled: true,
    bankName: next.bankName,
    accountNumber: next.accountNumber,
    accountHolder: next.accountHolder,
    userCopyKo: next.userCopyKo,
    // Preserve obsolete fields as-is (do not delete ops history); stop exposing them in admin UI.
    allowMode: prev.allowMode || 'all_selling',
    allowedProductIds: Array.isArray(prev.allowedProductIds) ? prev.allowedProductIds : [],
    allowCreditProducts: true,
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    updatedBy: String(uid || '')
  };
  await db.collection(SETTINGS_COL).doc(SETTINGS_DOC).set(stored, { merge: true });
  await db.collection(AUDIT_COL).add({
    action: 'settings_save',
    before: {
      bankName: prev.bankName,
      accountNumber: prev.accountNumber,
      accountHolder: prev.accountHolder,
      userCopyKo: prev.userCopyKo
    },
    after: {
      bankName: next.bankName,
      accountNumber: next.accountNumber,
      accountHolder: next.accountHolder,
      userCopyKo: next.userCopyKo
    },
    actorUid: String(uid || ''),
    createdAt: admin.firestore.FieldValue.serverTimestamp()
  });
  return { settings: publicSettings(next), settingsSource: 'configured' };
}

function productPriceKrw(product) {
  const amount = Number(product && product.amount);
  if (Number.isFinite(amount) && amount > 0) return Math.round(amount);
  return null;
}

/**
 * Grant routing by catalog type/metadata (not SKU id lists).
 * Returns 'pass' | 'lifetime' | 'credit' | null (unsupported).
 */
function resolveGrantKind(productOrId, maybeProduct) {
  const product = maybeProduct || (productOrId && typeof productOrId === 'object' ? productOrId : null);
  const pid = normalizeProductId(
    (product && (product.productCanonicalId || product.productId || product.productDocId)) || productOrId
  );
  const type = String(
    (product && (product.productType || product.type || product.entitlement)) || ''
  ).toLowerCase();
  if (type === 'mirelo_credit_pack' || type === 'mirelo_credits' || catalogEngine.isMireloCreditProductId(pid)) {
    return null;
  }
  if (type === 'credit_pack' || type === 'credits' || type === 'credit') return 'credit';
  if (type === 'full_pass' || type === 'pass' || type === 'period') return 'pass';
  if (type === 'lifetime') return 'lifetime';
  if (catalogEngine.isCreditProductId(pid)) return 'credit';
  if (catalogEngine.isPassProductId(pid)) return 'pass';
  if (pid === 'LIFETIME') return 'lifetime';
  return null;
}

function isSellableCatalogStatus(status) {
  const s = String(status || 'active').trim().toLowerCase();
  return s === 'active' || s === 'on_sale' || s === 'selling';
}

/**
 * Eligibility after catalog load. Obsolete allowMode / allowlist / allowCreditProducts
 * and enabled:false NEVER block a sellable grant-supported product.
 */
function assertProductAllowedBySettings(_settings, charged) {
  const pid = normalizeProductId(charged && charged.productId);
  const grantKind = charged && charged.grantKind ? charged.grantKind : resolveGrantKind(charged || pid);
  if (!grantKind) {
    throw httpError(400, '이 상품 유형은 계좌이체 지급을 지원하지 않습니다.', 'GRANT_TYPE_UNSUPPORTED');
  }
  return grantKind;
}

/** @deprecated Use resolveGrantKind — kept for tests/compat name. */
function isBankEligibleProductId(pid) {
  return resolveGrantKind(pid) != null;
}

async function loadKrProduct(db, productId, loadRegionCharge) {
  const pid = normalizeProductId(productId);
  if (!pid) throw httpError(400, '상품을 선택해 주세요.', 'PRODUCT_REQUIRED');
  if (catalogEngine.isMireloCreditProductId(pid)) {
    throw httpError(400, 'Mirelo 전용 크레딧 상품은 판매 종료되었습니다.', 'PRODUCT_NOT_ALLOWED');
  }
  const product = await loadRegionCharge('KR', catalogEngine.firestoreDocId(pid));
  const canonicalPid = normalizeProductId(product.productCanonicalId || product.productId || pid);
  if (!isSellableCatalogStatus(product.status)) {
    throw httpError(403, '현재 판매 중이 아닌 상품입니다.', 'SALE_DISABLED');
  }
  const amount = productPriceKrw(product);
  if (!amount) throw httpError(400, '상품 가격을 확인할 수 없습니다.', 'PRICE_UNAVAILABLE');
  const grantKind = resolveGrantKind(product);
  if (!grantKind) {
    throw httpError(400, '이 상품 유형은 계좌이체 지급을 지원하지 않습니다.', 'GRANT_TYPE_UNSUPPORTED');
  }
  const creditAmount = grantKind === 'credit' ? Math.round(Number(product.creditAmount || 0)) : 0;
  if (grantKind === 'credit' && !(creditAmount > 0)) {
    throw httpError(400, 'Credit 지급량을 확인할 수 없습니다.', 'CREDIT_AMOUNT_INVALID');
  }
  let durationDays = 0;
  if (grantKind === 'pass') {
    durationDays = Number(product.durationDays || 0) || 0;
    if (!durationDays) {
      throw httpError(400, '기간권 일수를 확인할 수 없습니다.', 'DURATION_MISSING');
    }
  }
  const productType =
    grantKind === 'credit' ? 'credit_pack' : grantKind === 'pass' ? 'full_pass' : 'lifetime';
  return {
    productId: canonicalPid,
    productDocId: product.productDocId || catalogEngine.firestoreDocId(canonicalPid),
    productName: product.productName || product.orderName || canonicalPid,
    amount,
    currency: String(product.currency || 'KRW').toUpperCase() || 'KRW',
    plan: grantKind === 'credit' ? 'credits' : grantKind === 'pass' ? 'period' : 'lifetime',
    durationDays,
    creditAmount,
    productType,
    grantKind,
    listPriceKrw: Number(product.listPriceKrw || product.listPrice || 0) || 0,
    discountPercent: Number(product.discountPercent || 0) || 0,
    pricingVersion: Number(product.pricingVersion || 1) || 1,
    status: product.status || 'active',
    product
  };
}

/** Live catalog rows for admin reference (grant-supported types only). Not an allowlist UI. */
async function listCatalogProductsForBank(db) {
  const snap = await db.collection('products').limit(300).get();
  const rows = [];
  snap.docs.forEach((doc) => {
    const hydrated = catalogEngine.hydrateProduct(doc.id, doc.data() || {});
    const grantKind = resolveGrantKind(hydrated);
    if (!grantKind) return;
    const status = String(hydrated.status || 'active');
    const sellable = isSellableCatalogStatus(status);
    rows.push({
      productId: hydrated.productId,
      name: hydrated.orderNameKo || hydrated.nameKo || hydrated.productName || hydrated.productId,
      type: hydrated.type || productTypeFromGrantKind(grantKind),
      grantKind,
      status,
      sellable,
      discontinued: !sellable,
      price: Number(hydrated.listPriceKrw || 0) || null,
      creditAmount: Number(hydrated.creditAmount || 0) || 0,
      durationDays: Number(hydrated.durationDays || 0) || 0
    });
  });
  rows.sort((a, b) => String(a.productId).localeCompare(String(b.productId)));
  return rows;
}

function productTypeFromGrantKind(kind) {
  if (kind === 'credit') return 'credit_pack';
  if (kind === 'pass') return 'full_pass';
  if (kind === 'lifetime') return 'lifetime';
  return '';
}

function isActiveLifetimeLicense(data) {
  if (!data || data.licensed !== true) return false;
  if (String(data.status || '').toLowerCase() !== 'active') return false;
  if (String(data.plan || '').toLowerCase() !== 'lifetime') return false;
  if (passEntitlement.licenseTsMs(data.expiresAt)) return false;
  return true;
}

function lifetimeLicensePayload({ user, plan, method, memo, extra = {} }) {
  return {
    email: user.email || '',
    displayName: user.name || user.displayName || '',
    licensed: true,
    plan: plan || 'lifetime',
    status: 'active',
    method,
    memo: memo || '',
    ...extra,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
    updatedAt: admin.firestore.FieldValue.serverTimestamp()
  };
}

async function createBankTransferRequest(db, user, body, { loadRegionCharge }) {
  const clientRequestId = String((body && body.clientRequestId) || '').trim().slice(0, 80);
  const depositorName = String((body && body.depositorName) || '').trim().slice(0, 80);
  // Optional legacy field only — never required. Do not treat as actual deposit time.
  const depositAtRaw = String((body && body.depositAt) || (body && body.depositDatetime) || '').trim();
  if (!depositorName) throw httpError(400, '입금자명을 입력해 주세요.', 'DEPOSITOR_REQUIRED');
  if (!user || !user.uid) throw httpError(401, '로그인이 필요합니다.', 'AUTH_REQUIRED');

  const { settings } = await loadSettings(db);
  // enabled:false / empty allowlist / allowMode must NOT block. Account validity only.
  if (!isAccountConfigured(settings)) {
    throw httpError(503, '계좌이체 안내 정보가 준비되지 않았습니다.', 'BANK_TRANSFER_NOT_CONFIGURED');
  }

  const charged = await loadKrProduct(db, body && body.productId, loadRegionCharge);
  if (charged.grantKind === 'credit' && creditPurchase.creditSalesKillSwitchOn()) {
    throw httpError(403, 'Credit 판매가 긴급 중단되었습니다.', 'CREDIT_SALES_KILLED');
  }
  assertProductAllowedBySettings(settings, charged);

  // Dedup by clientRequestId (single-doc lookup — no composite index).
  // Cancelled/completed keys must NOT block a new buy — allow overwrite below.
  if (clientRequestId) {
    const dedupRef = db.collection('bankTransferDedup').doc(`${user.uid}_${clientRequestId}`.slice(0, 700));
    const dedupSnap = await dedupRef.get();
    if (dedupSnap.exists) {
      const prev = dedupSnap.data() || {};
      const status = String(prev.status || STATUS.DEPOSIT_PENDING);
      if (isBlockingBankStatus(status)) {
        return {
          ok: true,
          alreadyExists: true,
          requestId: prev.orderId || '',
          orderId: prev.orderId || '',
          ticketId: prev.ticketId || '',
          status,
          statusLabel: paymentStatusLabelKo(status),
          canUserCancel: status === STATUS.DEPOSIT_PENDING,
          productId: charged.productId,
          productName: charged.productName,
          amount: charged.amount,
          currency: charged.currency,
          provisioningEmail: String(user.email || '').trim(),
          grantKind: charged.grantKind,
          creditAmount: charged.grantKind === 'credit' ? charged.creditAmount : 0,
          durationDays: charged.durationDays || 0
        };
      }
      // cancelled / completed → fall through and create a new request (new order id).
    }
  }

  // Soft dedup: same user+product in-flight (not cancelled/completed).
  const openPending = await findOpenBankOrderForProduct(db, user.uid, charged.productId);
  if (openPending) {
    const ticketMeta = await ticketExistsForOrder(db, openPending);
    const st = String(openPending.status || STATUS.DEPOSIT_PENDING);
    const err = httpError(
      409,
      '이미 처리 중인 계좌이체 신청이 있습니다. 중복 신청하지 말고 기존 신청·문의를 확인해 주세요.',
      'DUPLICATE_PENDING'
    );
    err.orderId = openPending.id;
    err.requestId = openPending.id;
    err.ticketId = ticketMeta.ticketId || openPending.supportTicketId || '';
    err.ticketExists = ticketMeta.exists;
    err.paymentStatus = st;
    err.canUserCancel = st === STATUS.DEPOSIT_PENDING;
    err.statusLabel = paymentStatusLabelKo(st);
    throw err;
  }

  const orderRef = db.collection('orders').doc();
  const now = admin.firestore.FieldValue.serverTimestamp();
  const receivedAtMs = Date.now();
  const provisioningEmail = String(user.email || '').trim();
  const accountSnapshot = {
    bankName: settings.bankName,
    accountNumber: settings.accountNumber,
    accountHolder: settings.accountHolder
  };

  const ticketRef = db.collection('supportTickets').doc();
  const title = `계좌이체 입금 확인 · ${charged.productName}`;
  // User-visible body only — internal IDs/status codes live on bankTransferFields + order.
  const content = buildBankTransferUserTicketContent({
    productName: charged.productName,
    amount: charged.amount,
    depositorName,
    provisioningEmail: provisioningEmail || '',
    receivedAt: receivedAtMs,
    depositAt: depositAtRaw || ''
  });
  const listPreview = buildBankTransferListPreview({
    amount: charged.amount,
    depositorName
  });

  const batch = db.batch();
  const grantKind = charged.grantKind;
  const isCredit = grantKind === 'credit';
  const grantSnapshot = {
    kind: grantKind,
    productId: charged.productId,
    productName: charged.productName,
    productType: charged.productType,
    amount: charged.amount,
    currency: charged.currency,
    listPriceKrw: charged.listPriceKrw || 0,
    discountPercent: charged.discountPercent || 0,
    durationDays: charged.durationDays || 0,
    creditAmount: isCredit ? charged.creditAmount : 0,
    pricingVersion: charged.pricingVersion || 1
  };
  const bankTransferDoc = {
    ...accountSnapshot,
    depositorName,
    userCopySnapshot: settings.userCopyKo,
    receivedAtMs
  };
  // Keep historical depositAt only when provided (legacy clients / old requests).
  if (depositAtRaw) bankTransferDoc.depositAt = depositAtRaw;

  const orderDoc = {
    uid: user.uid,
    email: provisioningEmail,
    displayName: user.displayName || user.name || '',
    provider: 'bank_transfer',
    paymentMethod: 'bank_transfer',
    productId: charged.productId,
    productDocId: charged.productDocId,
    productName: charged.productName,
    region: 'KR',
    amount: charged.amount,
    currency: charged.currency,
    plan: charged.plan,
    durationDays: charged.durationDays,
    creditAmount: isCredit ? charged.creditAmount : 0,
    productType: charged.productType,
    grantKind,
    status: STATUS.DEPOSIT_PENDING,
    verificationStatus: 'awaiting_deposit',
    licenseIssued: false,
    creditsGranted: false,
    bankTransfer: bankTransferDoc,
    accountSnapshot,
    depositorName,
    provisioningEmail,
    amountSnapshot: charged.amount,
    currencySnapshot: charged.currency,
    creditAmountSnapshot: isCredit ? charged.creditAmount : 0,
    durationDaysSnapshot: charged.durationDays || 0,
    grantSnapshot,
    productSnapshot: {
      productId: charged.productId,
      productName: charged.productName,
      amount: charged.amount,
      currency: charged.currency,
      creditAmount: isCredit ? charged.creditAmount : 0,
      durationDays: charged.durationDays || 0,
      productType: charged.productType,
      grantKind,
      listPriceKrw: charged.listPriceKrw || 0,
      discountPercent: charged.discountPercent || 0,
      pricingVersion: charged.pricingVersion || 1
    },
    clientRequestId: clientRequestId || null,
    supportTicketId: ticketRef.id,
    receivedAt: now,
    createdAt: now,
    updatedAt: now,
    submittedAt: now
  };
  if (depositAtRaw) orderDoc.depositAt = depositAtRaw;
  batch.set(orderRef, orderDoc);

  const bankTransferFields = {
    requestId: orderRef.id,
    account: accountSnapshot,
    productId: charged.productId,
    productName: charged.productName,
    amount: charged.amount,
    currency: charged.currency,
    creditAmount: isCredit ? charged.creditAmount : 0,
    durationDays: charged.durationDays || 0,
    productType: charged.productType,
    grantKind,
    depositorName,
    provisioningEmail,
    receivedAt: receivedAtMs,
    submittedAt: receivedAtMs,
    status: STATUS.DEPOSIT_PENDING
  };
  if (depositAtRaw) bankTransferFields.depositAt = depositAtRaw;

  batch.set(ticketRef, {
    uid: user.uid,
    email: provisioningEmail,
    displayName: user.displayName || user.name || '',
    category: 'bank_transfer',
    ticketType: 'bank_transfer_deposit',
    appVersion: '',
    os: '',
    title,
    content,
    status: 'open',
    private: true,
    attachments: [],
    channel: 'official',
    conversationMode: 'waiting_human',
    linkedBankTransferRequestId: orderRef.id,
    bankTransferRequestId: orderRef.id,
    bankTransferFields,
    lastMessage: listPreview || content.slice(0, 120),
    lastMessageAt: now,
    lastSender: 'user',
    adminRead: false,
    adminNotified: false,
    adminNotifyKind: 'ticket',
    adminNotifyAt: now,
    createdAt: now,
    updatedAt: now
  });

  if (clientRequestId) {
    batch.set(
      db.collection('bankTransferDedup').doc(`${user.uid}_${clientRequestId}`.slice(0, 700)),
      {
        uid: user.uid,
        clientRequestId,
        orderId: orderRef.id,
        ticketId: ticketRef.id,
        status: STATUS.DEPOSIT_PENDING,
        createdAt: now
      }
    );
  }

  await batch.commit();

  try {
    await userNotify.writeUserNotification(db, admin.firestore.FieldValue, user.uid, `bank_transfer_received_${orderRef.id}`, {
      type: 'bank_transfer_received',
      sourceType: 'bank_transfer',
      sourceId: orderRef.id,
      category: 'payment',
      postTitle: '계좌이체 신청 접수',
      preview: `${charged.productName} 입금 확인 요청이 접수되었습니다.`.slice(0, 160),
      targetUrl: `/my-tickets.html?open=${encodeURIComponent(ticketRef.id)}`
    });
  } catch (err) {
    console.warn('bankTransfer user notify', err && err.message);
  }

  // Admin FCM via existing inquiry path (ticket create waiting_human) — avoid duplicate payment notify here.
  // requestId/orderId/ticketId/productId are for FE linking only — success UI must not display them.
  return {
    ok: true,
    requestId: orderRef.id,
    orderId: orderRef.id,
    ticketId: ticketRef.id,
    status: STATUS.DEPOSIT_PENDING,
    statusLabel: paymentStatusLabelKo(STATUS.DEPOSIT_PENDING),
    amount: charged.amount,
    currency: charged.currency,
    account: accountSnapshot,
    productId: charged.productId,
    productName: charged.productName,
    depositorName,
    provisioningEmail,
    grantKind,
    creditAmount: isCredit ? charged.creditAmount : 0,
    durationDays: charged.durationDays || 0
  };
}

async function grantCreditFromBankOrder(db, orderId, orderData, adminUid, { reprocess = false } = {}) {
  const orderRef = db.collection('orders').doc(orderId);
  const uid = String(orderData.uid || '');
  if (!uid) throw httpError(400, '주문에 사용자 정보가 없습니다.', 'ORDER_NO_UID');

  const productId = normalizeProductId(orderData.productId);
  const amount = Number(orderData.amountSnapshot || orderData.amount);
  const currency = String(orderData.currencySnapshot || orderData.currency || 'KRW').toUpperCase();
  const creditAmount = Math.round(
    Number(
      orderData.creditAmountSnapshot != null
        ? orderData.creditAmountSnapshot
        : orderData.creditAmount != null
          ? orderData.creditAmount
          : (orderData.productSnapshot && orderData.productSnapshot.creditAmount) || 0
    )
  );
  if (!productId || !Number.isFinite(amount) || amount <= 0 || !(creditAmount > 0)) {
    throw httpError(400, '스냅샷된 상품/금액/크레딧 정보가 올바르지 않습니다.', 'SNAPSHOT_INVALID');
  }

  const existing = (await orderRef.get()).data() || {};
  if (
    (existing.status === STATUS.COMPLETED && (existing.creditsGranted === true || existing.licenseIssued === true)) ||
    (existing.creditsGranted === true && !reprocess)
  ) {
    return { ok: true, issued: false, alreadyGranted: true, orderId, status: STATUS.COMPLETED, kind: 'credit' };
  }

  let granted;
  try {
    granted = await creditPurchase.grantPaidCredits(db, admin, catalogEngine, {
      uid,
      paymentId: orderId,
      productId,
      creditAmount,
      amount,
      currency,
      quoteId: '',
      email: orderData.email || '',
      orderName: orderData.productName || `Credit ${creditAmount}`,
      paymentMethod: 'bank_transfer',
      provider: 'bank_transfer',
      walletPool: 'general'
    });
  } catch (err) {
    const grantError = {
      message: err.message || 'grant failed',
      code: err.code || 'GRANT_FAILED'
    };
    await orderRef.set(
      {
        status: STATUS.GRANT_FAILED,
        creditsGranted: false,
        licenseIssued: false,
        grantError,
        updatedAt: admin.firestore.FieldValue.serverTimestamp()
      },
      { merge: true }
    );
    try {
      await userNotify.writeUserNotification(
        db,
        admin.firestore.FieldValue,
        uid,
        `bank_transfer_grant_failed_${orderId}`,
        {
          type: 'bank_transfer_grant_failed',
          sourceType: 'bank_transfer',
          sourceId: orderId,
          category: 'payment',
          postTitle: '계좌이체 지급 실패',
          preview: '입금은 확인되었으나 크레딧 지급에 문제가 있어 확인 중입니다.'.slice(0, 160),
          targetUrl: '/account.html#orders'
        }
      );
    } catch (_) { /* ignore */ }
    await syncTicketBankPaymentStatus(db, orderData.supportTicketId, STATUS.GRANT_FAILED);
    throw Object.assign(err, { status: err.status || 500, code: err.code || 'GRANT_FAILED' });
  }

  const issued = !granted.alreadyCompleted;
  const now = admin.firestore.FieldValue.serverTimestamp();
  await orderRef.set(
    {
      status: STATUS.COMPLETED,
      verificationStatus: 'verified',
      creditsGranted: true,
      licenseIssued: false,
      grantedAt: now,
      issuedAt: now,
      completedAt: now,
      updatedAt: now,
      grantAdminUid: String(adminUid || ''),
      grantKind: 'credit',
      creditAmount,
      grantError: admin.firestore.FieldValue.delete(),
      paymentMethod: 'bank_transfer',
      provider: 'bank_transfer'
    },
    { merge: true }
  );

  if (issued) {
    try {
      if (typeof userNotify.notifyCreditGranted === 'function') {
        await userNotify.notifyCreditGranted(db, admin.firestore.FieldValue, {
          uid,
          paymentId: orderId,
          productId,
          creditAmount,
          amount,
          currency
        });
      } else {
        await userNotify.notifyPaymentComplete(db, admin.firestore.FieldValue, {
          uid,
          paymentId: orderId,
          productId,
          productName: orderData.productName || `${creditAmount} Credits`,
          amount,
          currency,
          plan: 'credits'
        });
      }
    } catch (err) {
      console.warn('bankTransfer credit grant notify', err && err.message);
    }
  }

  await syncTicketBankPaymentStatus(db, orderData.supportTicketId, STATUS.COMPLETED, {
    requestId: orderId,
    creditAmount
  });

  return {
    ok: true,
    issued,
    alreadyGranted: !issued,
    orderId,
    status: STATUS.COMPLETED,
    kind: 'credit',
    creditAmount
  };
}

async function grantFromBankOrder(db, orderId, orderData, adminUid, { reprocess = false } = {}) {
  const productId = normalizeProductId(orderData.productId);
  const grantKind =
    (orderData.grantSnapshot && orderData.grantSnapshot.kind) ||
    orderData.grantKind ||
    resolveGrantKind(orderData.productSnapshot || orderData) ||
    resolveGrantKind(productId);
  if (!grantKind) {
    throw httpError(400, '이 상품 유형은 계좌이체 지급을 지원하지 않습니다.', 'GRANT_TYPE_UNSUPPORTED');
  }
  if (grantKind === 'credit') {
    return grantCreditFromBankOrder(db, orderId, orderData, adminUid, { reprocess });
  }

  const orderRef = db.collection('orders').doc(orderId);
  const uid = String(orderData.uid || '');
  if (!uid) throw httpError(400, '주문에 사용자 정보가 없습니다.', 'ORDER_NO_UID');

  const amount = Number(orderData.amountSnapshot || orderData.amount);
  const currency = String(orderData.currencySnapshot || orderData.currency || 'KRW').toUpperCase();
  if (!productId || !Number.isFinite(amount) || amount <= 0) {
    throw httpError(400, '스냅샷된 상품/금액 정보가 올바르지 않습니다.', 'SNAPSHOT_INVALID');
  }

  const licenseRef = db.collection('licenses').doc(uid);
  const grantRef = db.collection('entitlementGrants').doc(orderId);
  const user = {
    uid,
    email: orderData.email || '',
    displayName: orderData.displayName || '',
    name: orderData.displayName || ''
  };

  let issued = false;
  let passExtended = false;
  let grantError = null;

  try {
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(orderRef);
      const licenseSnap = await tx.get(licenseRef);
      const grantSnap = await tx.get(grantRef);
      const licenseData = licenseSnap.exists ? licenseSnap.data() || {} : null;
      const existing = snap.exists ? snap.data() || {} : {};

      if (grantSnap.exists && !reprocess) {
        issued = false;
        return;
      }
      if (grantSnap.exists && reprocess) {
        // Already granted — idempotent no-op (never double-grant)
        issued = false;
        return;
      }
      if (
        existing.status === STATUS.COMPLETED &&
        existing.licenseIssued === true &&
        !reprocess
      ) {
        issued = false;
        return;
      }

      if (isActiveLifetimeLicense(licenseData) && productId === 'LIFETIME') {
        throw Object.assign(new Error('이미 Lifetime 라이선스가 있습니다.'), {
          status: 409,
          code: 'DUPLICATE_LICENSE'
        });
      }
      if (isActiveLifetimeLicense(licenseData) && catalogEngine.isPassProductId(productId)) {
        throw Object.assign(new Error('Lifetime 보유 계정에는 기간권을 지급할 수 없습니다.'), {
          status: 409,
          code: 'LIFETIME_BLOCKS_PASS'
        });
      }

      const now = admin.firestore.FieldValue.serverTimestamp();
      const isPass = catalogEngine.isPassProductId(productId);
      let licensePayload;
      let durationDays = 0;
      if (isPass) {
        durationDays =
          Number(
            (orderData.grantSnapshot && orderData.grantSnapshot.durationDays) ||
              orderData.durationDaysSnapshot ||
              orderData.durationDays ||
              (orderData.productSnapshot && orderData.productSnapshot.durationDays) ||
              0
          ) ||
          passEntitlement.passDurationDays(productId, 0) ||
          0;
        if (!durationDays) {
          throw Object.assign(new Error('기간권 일수를 확인할 수 없습니다.'), {
            status: 400,
            code: 'DURATION_MISSING'
          });
        }
        const extending = !!(
          licenseData &&
          passEntitlement.licenseTsMs(licenseData.expiresAt) > Date.now() &&
          String(licenseData.plan || '').toLowerCase() !== 'lifetime'
        );
        passExtended = extending;
        licensePayload = passEntitlement.buildPassLicensePayload({
          user,
          passProductId: productId,
          durationDays,
          existingLicense: licenseData,
          method: 'bank_transfer',
          memo: `${extending ? 'PASS_EXTENDED' : 'PASS_PURCHASE'} · BankTransfer · ${orderId}`,
          extra: {
            bankTransferOrderId: orderId,
            lastPurchaseProductId: productId,
            lastPurchaseEvent: extending ? 'PASS_EXTENDED' : 'PASS_PURCHASE'
          },
          FieldValue: admin.firestore.FieldValue,
          Timestamp: admin.firestore.Timestamp
        });
      } else {
        licensePayload = lifetimeLicensePayload({
          user,
          plan: orderData.plan || 'lifetime',
          method: 'bank_transfer',
          memo: `계좌이체 지급 · ${orderId}`,
          extra: {
            bankTransferOrderId: orderId,
            passProductId: admin.firestore.FieldValue.delete(),
            expiresAt: admin.firestore.FieldValue.delete(),
            startsAt: admin.firestore.FieldValue.delete(),
            expireReason: admin.firestore.FieldValue.delete()
          }
        });
      }

      tx.set(
        orderRef,
        {
          status: STATUS.COMPLETED,
          verificationStatus: 'verified',
          licenseIssued: true,
          creditsGranted: false,
          grantedAt: now,
          issuedAt: now,
          completedAt: now,
          updatedAt: now,
          grantAdminUid: String(adminUid || ''),
          grantKind: isPass ? 'pass' : 'lifetime',
          grantError: admin.firestore.FieldValue.delete(),
          paymentMethod: 'bank_transfer',
          provider: 'bank_transfer'
        },
        { merge: true }
      );
      tx.set(licenseRef, licensePayload, { merge: true });
      tx.set(
        grantRef,
        {
          paymentId: orderId,
          uid,
          productId,
          kind: isPass ? 'pass' : 'lifetime',
          durationDays: isPass ? durationDays : 0,
          amount,
          currency,
          grantedAt: now,
          revokedAt: null,
          status: 'active',
          sourcePaymentId: orderId,
          source: 'bank_transfer',
          paymentMethod: 'bank_transfer',
          expiresAtAfterGrant: isPass ? licensePayload.expiresAt : null,
          previousExpiresAt: isPass && licenseData && licenseData.expiresAt ? licenseData.expiresAt : null,
          previousPlan: licenseData ? String(licenseData.plan || '') : ''
        },
        { merge: true }
      );
      issued = true;
    });
  } catch (err) {
    grantError = {
      message: err.message || 'grant failed',
      code: err.code || 'GRANT_FAILED'
    };
    await orderRef.set(
      {
        status: STATUS.GRANT_FAILED,
        licenseIssued: false,
        grantError,
        updatedAt: admin.firestore.FieldValue.serverTimestamp()
      },
      { merge: true }
    );
    try {
      await userNotify.writeUserNotification(
        db,
        admin.firestore.FieldValue,
        uid,
        `bank_transfer_grant_failed_${orderId}`,
        {
          type: 'bank_transfer_grant_failed',
          sourceType: 'bank_transfer',
          sourceId: orderId,
          category: 'payment',
          postTitle: '계좌이체 지급 실패',
          preview: '입금은 확인되었으나 이용권 지급에 문제가 있어 확인 중입니다.'.slice(0, 160),
          targetUrl: '/account.html#orders'
        }
      );
    } catch (_) { /* ignore */ }
    await syncTicketBankPaymentStatus(db, orderData.supportTicketId, STATUS.GRANT_FAILED);
    throw Object.assign(err, { status: err.status || 500, code: err.code || 'GRANT_FAILED' });
  }

  if (issued) {
    try {
      await userNotify.notifyPaymentComplete(db, admin.firestore.FieldValue, {
        uid,
        paymentId: orderId,
        productId,
        productName: orderData.productName || productId,
        amount,
        currency,
        plan: catalogEngine.isPassProductId(productId) ? 'period' : orderData.plan || 'lifetime',
        extended: passExtended
      });
    } catch (err) {
      console.warn('bankTransfer grant notify', err && err.message);
    }
  }

  // Sync linked ticket payment status (ticket reply/close alone never grants)
  await syncTicketBankPaymentStatus(
    db,
    orderData.supportTicketId,
    issued || orderData.licenseIssued ? STATUS.COMPLETED : STATUS.GRANT_FAILED,
    { requestId: orderId }
  );

  return { ok: true, issued, alreadyGranted: !issued, orderId, status: STATUS.COMPLETED, kind: catalogEngine.isPassProductId(productId) ? 'pass' : 'lifetime' };
}

async function adminAct(db, body, adminUid, { loadRegionCharge }) {
  await assertAdminUid(db, adminUid);
  const action = String((body && body.action) || '').toLowerCase();
  const orderId = String((body && (body.orderId || body.requestId)) || '').trim();

  if (action === 'get_settings' || action === 'list_catalog') {
    const loaded = await loadSettings(db);
    let catalogProducts = [];
    try {
      catalogProducts = await listCatalogProductsForBank(db);
    } catch (err) {
      console.warn('bankTransfer catalog list', err && err.message);
    }
    return {
      settings: publicSettings(loaded.settings),
      settingsSource: loaded.settingsSource,
      catalogProducts
    };
  }
  if (action === 'save_settings') {
    const out = await saveSettings(db, body, adminUid);
    let catalogProducts = [];
    try {
      catalogProducts = await listCatalogProductsForBank(db);
    } catch (_) { /* ignore */ }
    return Object.assign({}, out, { catalogProducts });
  }
  if (action === 'list') {
    const statusFilter = String((body && body.status) || 'all').toLowerCase();
    let rows = [];
    try {
      const snap = await db.collection('orders').where('paymentMethod', '==', 'bank_transfer').limit(200).get();
      rows = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    } catch (_) {
      const snap = await db.collection('orders').orderBy('createdAt', 'desc').limit(200).get();
      rows = snap.docs
        .map((d) => ({ id: d.id, ...d.data() }))
        .filter((r) => String(r.paymentMethod || '') === 'bank_transfer');
    }
    rows.sort((a, b) => {
      const ta = a.createdAt && a.createdAt.toMillis ? a.createdAt.toMillis() : 0;
      const tb = b.createdAt && b.createdAt.toMillis ? b.createdAt.toMillis() : 0;
      return tb - ta;
    });
    if (statusFilter && statusFilter !== 'all') {
      rows = rows.filter((r) => String(r.status || '') === statusFilter);
    }
    return { rows: rows.slice(0, 100) };
  }

  if (action === 'list_orphans') {
    return listOrphanBankOrders(db);
  }

  if (!orderId) throw httpError(400, 'requestId가 필요합니다.', 'REQUEST_ID_REQUIRED');
  const orderRef = db.collection('orders').doc(orderId);
  const snap = await orderRef.get();
  if (!snap.exists) throw httpError(404, '계좌이체 신청을 찾을 수 없습니다.', 'NOT_FOUND');
  let order = snap.data() || {};
  if (String(order.paymentMethod || '') !== 'bank_transfer') {
    throw httpError(400, '계좌이체 주문이 아닙니다.', 'NOT_BANK_TRANSFER');
  }

  const memo = String((body && body.memo) || '').trim().slice(0, 500);
  const now = admin.firestore.FieldValue.serverTimestamp();

  if (action === 'confirm_deposit' || action === 'confirm_and_grant') {
    // Transactional guard vs concurrent user/admin cancel.
    const confirmTx = await db.runTransaction(async (tx) => {
      const freshSnap = await tx.get(orderRef);
      if (!freshSnap.exists) throw httpError(404, '계좌이체 신청을 찾을 수 없습니다.', 'NOT_FOUND');
      const fresh = freshSnap.data() || {};
      if (
        fresh.status === STATUS.COMPLETED &&
        (fresh.licenseIssued === true || fresh.creditsGranted === true)
      ) {
        return { alreadyCompleted: true, order: fresh };
      }
      if (fresh.status === STATUS.CANCELLED) {
        throw httpError(409, '취소된 신청은 입금 확인할 수 없습니다.', 'CANCELLED');
      }
      tx.set(
        orderRef,
        {
          status: STATUS.DEPOSIT_CONFIRMED,
          verificationStatus: 'deposit_confirmed',
          depositConfirmedAt: now,
          depositConfirmedBy: adminUid,
          adminMemo: memo || fresh.adminMemo || '',
          updatedAt: now
        },
        { merge: true }
      );
      return { alreadyCompleted: false, order: Object.assign({}, fresh, { status: STATUS.DEPOSIT_CONFIRMED }) };
    });
    if (confirmTx.alreadyCompleted) {
      return { ok: true, alreadyCompleted: true, orderId, status: confirmTx.order.status };
    }
    order = confirmTx.order;
    const isCreditOrder = catalogEngine.isCreditProductId(normalizeProductId(order.productId));
    try {
      await userNotify.writeUserNotification(
        db,
        admin.firestore.FieldValue,
        order.uid,
        `bank_transfer_deposit_confirmed_${orderId}`,
        {
          type: 'bank_transfer_deposit_confirmed',
          sourceType: 'bank_transfer',
          sourceId: orderId,
          category: 'payment',
          postTitle: '입금 확인 완료',
          preview: (isCreditOrder
            ? '계좌이체 입금이 확인되었습니다. 크레딧 지급을 진행합니다.'
            : '계좌이체 입금이 확인되었습니다. 이용권 지급을 진행합니다.'
          ).slice(0, 160),
          targetUrl: '/account.html#orders'
        }
      );
    } catch (_) { /* ignore */ }
    await syncTicketBankPaymentStatus(db, order.supportTicketId, STATUS.DEPOSIT_CONFIRMED, {
      requestId: orderId
    });
    // confirm_and_grant or alsoGrant → grant after confirm. Reply/close never grants.
    if (action === 'confirm_and_grant' || (body && body.alsoGrant === true)) {
      const fresh = (await orderRef.get()).data() || {};
      return grantFromBankOrder(db, orderId, fresh, adminUid);
    }
    return { ok: true, orderId, status: STATUS.DEPOSIT_CONFIRMED };
  }

  if (action === 'grant' || action === 'reprocess_grant') {
    if (
      order.status !== STATUS.DEPOSIT_CONFIRMED &&
      order.status !== STATUS.GRANT_FAILED &&
      !(order.status === STATUS.COMPLETED && action === 'reprocess_grant')
    ) {
      throw httpError(409, '입금 확인 후에만 지급할 수 있습니다.', 'DEPOSIT_NOT_CONFIRMED');
    }
    return grantFromBankOrder(db, orderId, order, adminUid, {
      reprocess: action === 'reprocess_grant'
    });
  }

  if (action === 'unverify' || action === 'mark_unverifiable') {
    if (order.licenseIssued === true || order.creditsGranted === true || order.status === STATUS.COMPLETED) {
      throw httpError(409, '이미 지급된 건은 미확인 처리할 수 없습니다.', 'ALREADY_GRANTED');
    }
    await orderRef.set(
      {
        status: STATUS.UNVERIFIABLE,
        verificationStatus: 'unverifiable',
        adminMemo: memo || order.adminMemo || '',
        unverifiableAt: now,
        unverifiableBy: adminUid,
        updatedAt: now
      },
      { merge: true }
    );
    try {
      await userNotify.writeUserNotification(
        db,
        admin.firestore.FieldValue,
        order.uid,
        `bank_transfer_unverifiable_${orderId}`,
        {
          type: 'bank_transfer_unverifiable',
          sourceType: 'bank_transfer',
          sourceId: orderId,
          category: 'payment',
          postTitle: '입금 확인 필요',
          preview: '입금 정보를 확인하지 못했습니다. 1:1 문의에서 추가 정보를 남겨 주세요.'.slice(0, 160),
          targetUrl: order.supportTicketId
            ? `/my-tickets.html?open=${encodeURIComponent(order.supportTicketId)}`
            : '/support.html'
        }
      );
    } catch (_) { /* ignore */ }
    await syncTicketBankPaymentStatus(db, order.supportTicketId, STATUS.UNVERIFIABLE, {
      requestId: orderId
    });
    return { ok: true, orderId, status: STATUS.UNVERIFIABLE };
  }

  if (action === 'cancel') {
    return cancelBankTransferOrder(db, orderId, {
      actorUid: adminUid,
      role: 'admin',
      memo,
      source: 'admin_act'
    });
  }

  if (action === 'set_memo') {
    await orderRef.set({ adminMemo: memo, updatedAt: now, memoUpdatedBy: adminUid }, { merge: true });
    return { ok: true, orderId };
  }

  if (action === 'restore_ticket') {
    return restoreTicketFromBankOrder(db, orderId, adminUid);
  }

  if (action === 'inspect_order') {
    const ticketMeta = await ticketExistsForOrder(db, order);
    return {
      ok: true,
      order: { id: orderId, ...order },
      ticketId: ticketMeta.ticketId || order.supportTicketId || '',
      ticketExists: ticketMeta.exists,
      orphan: isBlockingBankStatus(order.status) && !ticketMeta.exists,
      canAdminCancel: ADMIN_CANCELLABLE_STATUSES.has(String(order.status || '')),
      statusLabel: paymentStatusLabelKo(order.status)
    };
  }

  throw httpError(400, '알 수 없는 작업입니다.', 'UNKNOWN_ACTION');
}

/** Open bank orders whose linked ticket doc is missing — inspect only, never auto-cancel. */
async function listOrphanBankOrders(db) {
  let rows = [];
  try {
    const snap = await db.collection('orders').where('paymentMethod', '==', 'bank_transfer').limit(200).get();
    rows = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
  } catch (_) {
    const snap = await db.collection('orders').orderBy('createdAt', 'desc').limit(200).get();
    rows = snap.docs
      .map((d) => ({ id: d.id, ...d.data() }))
      .filter((r) => String(r.paymentMethod || '') === 'bank_transfer');
  }
  const orphans = [];
  for (const r of rows) {
    if (!isBlockingBankStatus(r.status)) continue;
    const ticketMeta = await ticketExistsForOrder(db, r);
    if (ticketMeta.exists) continue;
    orphans.push({
      orderId: r.id,
      uid: r.uid || '',
      email: r.email || '',
      productId: r.productId || '',
      productName: r.productName || '',
      amount: r.amountSnapshot != null ? r.amountSnapshot : r.amount,
      currency: r.currency || 'KRW',
      status: r.status,
      statusLabel: paymentStatusLabelKo(r.status),
      supportTicketId: r.supportTicketId || '',
      ticketExists: false,
      depositorName: r.depositorName || (r.bankTransfer && r.bankTransfer.depositorName) || '',
      canAdminCancel: ADMIN_CANCELLABLE_STATUSES.has(String(r.status || '')),
      canRestoreTicket: true
    });
  }
  return { ok: true, orphans, count: orphans.length };
}

/**
 * Optional safe restore: recreate a support ticket from order snapshot when ticket was purged.
 * Does not change payment status or grant.
 */
async function restoreTicketFromBankOrder(db, orderId, adminUid) {
  const id = String(orderId || '').trim();
  const orderRef = db.collection('orders').doc(id);
  const snap = await orderRef.get();
  if (!snap.exists) throw httpError(404, '계좌이체 신청을 찾을 수 없습니다.', 'NOT_FOUND');
  const order = snap.data() || {};
  if (String(order.paymentMethod || '') !== 'bank_transfer') {
    throw httpError(400, '계좌이체 주문이 아닙니다.', 'NOT_BANK_TRANSFER');
  }
  const existingTicketId = String(order.supportTicketId || '').trim();
  if (existingTicketId) {
    const tSnap = await db.collection('supportTickets').doc(existingTicketId).get();
    if (tSnap.exists) {
      return {
        ok: true,
        alreadyExists: true,
        ticketId: existingTicketId,
        orderId: id,
        status: order.status
      };
    }
  }

  const now = admin.firestore.FieldValue.serverTimestamp();
  const receivedAtMs =
    Number(order.bankTransfer && order.bankTransfer.receivedAtMs) ||
    (order.receivedAt && order.receivedAt.toMillis ? order.receivedAt.toMillis() : Date.now());
  const accountSnapshot = order.accountSnapshot || (order.bankTransfer
    ? {
        bankName: order.bankTransfer.bankName,
        accountNumber: order.bankTransfer.accountNumber,
        accountHolder: order.bankTransfer.accountHolder
      }
    : {});
  const depositorName = order.depositorName || (order.bankTransfer && order.bankTransfer.depositorName) || '';
  const provisioningEmail = order.provisioningEmail || order.email || '';
  const bankTransferFields = {
    requestId: id,
    account: accountSnapshot,
    productId: order.productId,
    productName: order.productName,
    amount: order.amountSnapshot != null ? order.amountSnapshot : order.amount,
    currency: order.currencySnapshot || order.currency || 'KRW',
    creditAmount: order.creditAmountSnapshot != null ? order.creditAmountSnapshot : order.creditAmount || 0,
    durationDays: order.durationDaysSnapshot != null ? order.durationDaysSnapshot : order.durationDays || 0,
    productType: order.productType || '',
    grantKind: order.grantKind || '',
    depositorName,
    provisioningEmail,
    receivedAt: receivedAtMs,
    submittedAt: receivedAtMs,
    status: order.status || STATUS.DEPOSIT_PENDING,
    restoredFromOrder: true,
    restoredAtMs: Date.now()
  };
  if (order.depositAt) bankTransferFields.depositAt = order.depositAt;

  const title = `계좌이체 입금 확인 · ${order.productName || order.productId || '상품'}`;
  const content = buildBankTransferUserTicketContent({
    productName: order.productName,
    amount: bankTransferFields.amount,
    depositorName,
    provisioningEmail,
    receivedAt: receivedAtMs,
    depositAt: order.depositAt || ''
  });
  const listPreview = buildBankTransferListPreview({
    amount: bankTransferFields.amount,
    depositorName
  });

  const ticketRef = db.collection('supportTickets').doc();
  await ticketRef.set({
    uid: order.uid,
    email: provisioningEmail,
    displayName: order.displayName || '',
    category: 'bank_transfer',
    ticketType: 'bank_transfer_deposit',
    appVersion: '',
    os: '',
    title,
    content,
    status: isBlockingBankStatus(order.status) ? 'open' : 'closed',
    private: true,
    attachments: [],
    channel: 'official',
    conversationMode: isBlockingBankStatus(order.status) ? 'waiting_human' : 'closed',
    linkedBankTransferRequestId: id,
    bankTransferRequestId: id,
    bankTransferFields,
    bankPaymentStatus: order.status || STATUS.DEPOSIT_PENDING,
    lastMessage: listPreview || content.slice(0, 120),
    lastMessageAt: now,
    lastSender: 'user',
    adminRead: false,
    adminNotified: false,
    restoredFromOrderId: id,
    restoredBy: adminUid || '',
    createdAt: now,
    updatedAt: now
  });
  await orderRef.set(
    {
      supportTicketId: ticketRef.id,
      ticketRestoredAt: now,
      ticketRestoredBy: adminUid || '',
      updatedAt: now
    },
    { merge: true }
  );
  return { ok: true, restored: true, ticketId: ticketRef.id, orderId: id, status: order.status };
}

function createHandlers({ cors, requireUser, requireAdmin, loadRegionCharge }) {
  async function getBankTransferPublicConfig(req, res) {
    if (cors(req, res)) return;
    if (req.method !== 'POST' && req.method !== 'GET') {
      return res.status(405).json({ ok: false, message: 'POST or GET only' });
    }
    try {
      const db = admin.firestore();
      const loaded = await loadSettings(db);
      return res.json({ ok: true, settings: publicSettings(loaded.settings) });
    } catch (err) {
      return res.status(err.status || 500).json({ ok: false, message: err.message || 'failed' });
    }
  }

  async function createBankTransferRequestHttp(req, res) {
    if (cors(req, res)) return;
    if (req.method !== 'POST') return res.status(405).json({ ok: false, message: 'POST only' });
    try {
      const user = await requireUser(req);
      const db = admin.firestore();
      const out = await createBankTransferRequest(db, user, req.body || {}, { loadRegionCharge });
      return res.json(out);
    } catch (err) {
      return res.status(err.status || 500).json({
        ok: false,
        code: err.code || '',
        message: err.message || '계좌이체 신청에 실패했습니다.',
        orderId: err.orderId || '',
        requestId: err.requestId || err.orderId || '',
        ticketId: err.ticketId || '',
        ticketExists: err.ticketExists,
        paymentStatus: err.paymentStatus || '',
        canUserCancel: err.canUserCancel === true,
        statusLabel: err.statusLabel || ''
      });
    }
  }

  async function cancelBankTransferRequestHttp(req, res) {
    if (cors(req, res)) return;
    if (req.method !== 'POST') return res.status(405).json({ ok: false, message: 'POST only' });
    try {
      const user = await requireUser(req);
      const db = admin.firestore();
      const body = req.body || {};
      let orderId = String(body.orderId || body.requestId || '').trim();
      const ticketId = String(body.ticketId || '').trim();
      if (!orderId && ticketId) {
        const tSnap = await db.collection('supportTickets').doc(ticketId).get();
        if (!tSnap.exists) throw httpError(404, '문의를 찾을 수 없습니다.', 'TICKET_NOT_FOUND');
        const t = tSnap.data() || {};
        if (String(t.uid || '') !== user.uid) throw httpError(403, 'Forbidden', 'FORBIDDEN');
        orderId = String(
          (t.bankTransferFields && t.bankTransferFields.requestId) ||
            t.bankTransferRequestId ||
            t.linkedBankTransferRequestId ||
            ''
        ).trim();
      }
      if (!orderId) throw httpError(400, 'requestId가 필요합니다.', 'REQUEST_ID_REQUIRED');
      const out = await cancelBankTransferOrder(db, orderId, {
        actorUid: user.uid,
        role: 'user',
        memo: String(body.memo || '').trim().slice(0, 200),
        source: 'user_cancel'
      });
      return res.json(out);
    } catch (err) {
      return res.status(err.status || 500).json({
        ok: false,
        code: err.code || '',
        message: err.message || '구매 신청 취소에 실패했습니다.',
        paymentStatus: err.paymentStatus || ''
      });
    }
  }

  async function manageBankTransferAdmin(req, res) {
    if (cors(req, res)) return;
    if (req.method !== 'POST') return res.status(405).json({ ok: false, message: 'POST only' });
    try {
      const adminUser = await requireAdmin(req);
      const db = admin.firestore();
      const out = await adminAct(db, req.body || {}, adminUser.uid, { loadRegionCharge });
      return res.json(Object.assign({ ok: true }, out));
    } catch (err) {
      return res.status(err.status || 500).json({
        ok: false,
        code: err.code || '',
        message: err.message || '요청에 실패했습니다.'
      });
    }
  }

  return {
    getBankTransferPublicConfig,
    createBankTransferRequest: createBankTransferRequestHttp,
    cancelBankTransferRequest: cancelBankTransferRequestHttp,
    manageBankTransferAdmin
  };
}

module.exports = {
  SETTINGS_COL,
  SETTINGS_DOC,
  STATUS,
  BLOCKING_STATUSES,
  USER_CANCELLABLE_STATUSES,
  ADMIN_CANCELLABLE_STATUSES,
  PAYMENT_STATUS_LABEL_KO,
  ALLOW_MODES,
  DEFAULT_SETTINGS,
  normalizeSettings,
  resolveAllowMode,
  publicSettings,
  isAccountConfigured,
  loadSettings,
  saveSettings,
  createBankTransferRequest,
  cancelBankTransferOrder,
  grantFromBankOrder,
  grantCreditFromBankOrder,
  assertProductAllowedBySettings,
  resolveGrantKind,
  isBankEligibleProductId,
  isBlockingBankStatus,
  listCatalogProductsForBank,
  listOrphanBankOrders,
  restoreTicketFromBankOrder,
  adminAct,
  createHandlers,
  paymentStatusLabelKo,
  formatKstDateTime,
  formatKrwAmount,
  buildBankTransferUserTicketContent,
  buildBankTransferListPreview,
  syncTicketBankPaymentStatus
};
