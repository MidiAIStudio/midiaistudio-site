/**
 * Official KO bank-transfer purchase — ops settings + request + admin confirm/grant.
 * Never auto-grants on user request alone. Reuses entitlementGrants + license write patterns.
 */
'use strict';

const admin = require('firebase-admin');
const catalogEngine = require('./catalogEngine');
const passEntitlement = require('./passEntitlement');
const userNotify = require('./userNotify');
const adminPush = require('./adminPush');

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

const DEFAULT_SETTINGS = {
  enabled: false,
  bankName: '카카오뱅크',
  accountNumber: '3333-37-8700109',
  accountHolder: 'MidiAIStudio',
  userCopyKo:
    '공식 계좌이체로 구매할 수 있습니다. 안내된 금액을 정확히 입금해 주세요. 입금자명은 신청서와 같아야 하며, 같은 건을 중복 신청하지 마세요. 입금 확인·이용권 지급이 완료되면 알림으로 안내됩니다. 입금 정보가 일치하지 않으면 1:1 문의가 필요할 수 있습니다.',
  allowedProductIds: ['PASS_7D', 'PASS_30D', 'PASS_90D', 'LIFETIME'],
  allowCreditProducts: false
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

function normalizeSettings(raw) {
  const data = raw && typeof raw === 'object' ? raw : {};
  // Explicit empty allowlist = none allowed (safe). Missing field → defaults.
  let allowed;
  if (Array.isArray(data.allowedProductIds)) {
    allowed = [...new Set(data.allowedProductIds.map(normalizeProductId).filter(Boolean))];
  } else {
    allowed = DEFAULT_SETTINGS.allowedProductIds.slice();
  }
  return {
    enabled: data.enabled === true,
    bankName: String(data.bankName || DEFAULT_SETTINGS.bankName).trim() || DEFAULT_SETTINGS.bankName,
    accountNumber: String(data.accountNumber || DEFAULT_SETTINGS.accountNumber).trim() || DEFAULT_SETTINGS.accountNumber,
    accountHolder: String(data.accountHolder || DEFAULT_SETTINGS.accountHolder).trim() || DEFAULT_SETTINGS.accountHolder,
    userCopyKo: String(data.userCopyKo || DEFAULT_SETTINGS.userCopyKo).trim() || DEFAULT_SETTINGS.userCopyKo,
    allowedProductIds: allowed,
    allowCreditProducts: data.allowCreditProducts === true,
    updatedAt: data.updatedAt || null,
    updatedBy: String(data.updatedBy || '').trim()
  };
}

function publicSettings(settings) {
  return {
    enabled: settings.enabled === true,
    bankName: settings.bankName,
    accountNumber: settings.accountNumber,
    accountHolder: settings.accountHolder,
    userCopyKo: settings.userCopyKo,
    allowedProductIds: settings.allowedProductIds.slice(),
    allowCreditProducts: settings.allowCreditProducts === true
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

async function saveSettings(db, body, uid) {
  await assertAdminUid(db, uid);
  const prev = (await loadSettings(db)).settings;
  const next = normalizeSettings({
    ...prev,
    ...body,
    enabled: body && body.enabled === true,
    allowCreditProducts: body && body.allowCreditProducts === true
  });
  if (!next.bankName || !next.accountNumber || !next.accountHolder) {
    throw httpError(400, '은행·계좌·예금주 정보가 필요합니다.', 'SETTINGS_INCOMPLETE');
  }
  const stored = {
    enabled: next.enabled,
    bankName: next.bankName,
    accountNumber: next.accountNumber,
    accountHolder: next.accountHolder,
    userCopyKo: next.userCopyKo,
    allowedProductIds: next.allowedProductIds,
    allowCreditProducts: next.allowCreditProducts,
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    updatedBy: String(uid || '')
  };
  await db.collection(SETTINGS_COL).doc(SETTINGS_DOC).set(stored, { merge: true });
  await db.collection(AUDIT_COL).add({
    action: 'settings_save',
    before: {
      enabled: prev.enabled,
      bankName: prev.bankName,
      accountNumber: prev.accountNumber,
      accountHolder: prev.accountHolder,
      allowedProductIds: prev.allowedProductIds,
      allowCreditProducts: prev.allowCreditProducts
    },
    after: {
      enabled: next.enabled,
      bankName: next.bankName,
      accountNumber: next.accountNumber,
      accountHolder: next.accountHolder,
      allowedProductIds: next.allowedProductIds,
      allowCreditProducts: next.allowCreditProducts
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

async function loadKrProduct(db, productId, loadRegionCharge) {
  const pid = normalizeProductId(productId);
  if (!pid) throw httpError(400, '상품을 선택해 주세요.', 'PRODUCT_REQUIRED');
  if (!catalogEngine.isLicenseProductId(pid)) {
    throw httpError(400, '계좌이체는 이용권·라이선스 상품만 신청할 수 있습니다.', 'PRODUCT_NOT_ALLOWED');
  }
  const product = await loadRegionCharge('KR', catalogEngine.firestoreDocId(pid));
  const canonicalPid = normalizeProductId(product.productCanonicalId || product.productId || pid);
  const amount = productPriceKrw(product);
  if (!amount) throw httpError(400, '상품 가격을 확인할 수 없습니다.', 'PRICE_UNAVAILABLE');
  return {
    productId: canonicalPid,
    productDocId: product.productDocId || catalogEngine.firestoreDocId(canonicalPid),
    productName: product.productName || canonicalPid,
    amount,
    currency: String(product.currency || 'KRW').toUpperCase() || 'KRW',
    plan: product.plan || (catalogEngine.isPassProductId(canonicalPid) ? 'period' : 'lifetime'),
    durationDays: Number(product.durationDays || 0) || 0,
    product
  };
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
  const depositAtRaw = String((body && body.depositAt) || (body && body.depositDatetime) || '').trim();
  if (!depositorName) throw httpError(400, '입금자명을 입력해 주세요.', 'DEPOSITOR_REQUIRED');
  if (!depositAtRaw) throw httpError(400, '입금 일시를 입력해 주세요.', 'DEPOSIT_AT_REQUIRED');

  const { settings } = await loadSettings(db);
  if (!settings.enabled) {
    throw httpError(403, '계좌이체 구매가 현재 비활성화되어 있습니다.', 'BANK_TRANSFER_DISABLED');
  }
  if (!settings.bankName || !settings.accountNumber || !settings.accountHolder) {
    throw httpError(503, '계좌이체 안내 정보가 준비되지 않았습니다.', 'BANK_TRANSFER_NOT_CONFIGURED');
  }

  const charged = await loadKrProduct(db, body && body.productId, loadRegionCharge);
  if (!settings.allowedProductIds.includes(charged.productId)) {
    throw httpError(403, '이 상품은 계좌이체로 구매할 수 없습니다.', 'PRODUCT_NOT_ALLOWED');
  }

  // Dedup by clientRequestId (single-doc lookup — no composite index)
  if (clientRequestId) {
    const dedupRef = db.collection('bankTransferDedup').doc(`${user.uid}_${clientRequestId}`.slice(0, 700));
    const dedupSnap = await dedupRef.get();
    if (dedupSnap.exists) {
      const prev = dedupSnap.data() || {};
      return {
        ok: true,
        alreadyExists: true,
        requestId: prev.orderId || '',
        orderId: prev.orderId || '',
        ticketId: prev.ticketId || '',
        status: prev.status || STATUS.DEPOSIT_PENDING
      };
    }
  }

  // Soft dedup: same user+product pending open request (uid equality only — no composite index)
  const pendingSnap = await db.collection('orders').where('uid', '==', user.uid).limit(40).get();
  const openPending = pendingSnap.docs.find((d) => {
    const row = d.data() || {};
    return (
      String(row.paymentMethod || '') === 'bank_transfer' &&
      normalizeProductId(row.productId) === charged.productId &&
      (row.status === STATUS.DEPOSIT_PENDING || row.status === STATUS.DEPOSIT_CONFIRMED)
    );
  });
  if (openPending) {
    throw httpError(
      409,
      '이미 처리 중인 계좌이체 신청이 있습니다. 중복 신청하지 말고 기존 신청·문의를 확인해 주세요.',
      'DUPLICATE_PENDING'
    );
  }

  const orderRef = db.collection('orders').doc();
  const now = admin.firestore.FieldValue.serverTimestamp();
  const accountSnapshot = {
    bankName: settings.bankName,
    accountNumber: settings.accountNumber,
    accountHolder: settings.accountHolder
  };

  const ticketRef = db.collection('supportTickets').doc();
  const title = `계좌이체 입금 확인 · ${charged.productName}`;
  const content = [
    '계좌이체 입금 확인 요청입니다.',
    '',
    `신청 ID: ${orderRef.id}`,
    `상품: ${charged.productName} (${charged.productId})`,
    `금액: ${charged.amount.toLocaleString('ko-KR')} ${charged.currency}`,
    `입금 계좌: ${accountSnapshot.bankName} ${accountSnapshot.accountNumber} (${accountSnapshot.accountHolder})`,
    `입금자명: ${depositorName}`,
    `입금 일시: ${depositAtRaw}`,
    `상태: ${STATUS.DEPOSIT_PENDING}`
  ].join('\n');

  const batch = db.batch();
  batch.set(orderRef, {
    uid: user.uid,
    email: user.email || '',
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
    status: STATUS.DEPOSIT_PENDING,
    verificationStatus: 'awaiting_deposit',
    licenseIssued: false,
    bankTransfer: {
      ...accountSnapshot,
      depositorName,
      depositAt: depositAtRaw,
      userCopySnapshot: settings.userCopyKo,
      allowedProductIdsSnapshot: settings.allowedProductIds.slice()
    },
    accountSnapshot,
    depositorName,
    depositAt: depositAtRaw,
    amountSnapshot: charged.amount,
    currencySnapshot: charged.currency,
    productSnapshot: {
      productId: charged.productId,
      productName: charged.productName,
      amount: charged.amount,
      currency: charged.currency
    },
    clientRequestId: clientRequestId || null,
    supportTicketId: ticketRef.id,
    createdAt: now,
    updatedAt: now,
    submittedAt: now
  });

  batch.set(ticketRef, {
    uid: user.uid,
    email: user.email || '',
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
    bankTransferFields: {
      requestId: orderRef.id,
      account: accountSnapshot,
      productId: charged.productId,
      productName: charged.productName,
      amount: charged.amount,
      currency: charged.currency,
      depositorName,
      depositAt: depositAtRaw,
      submittedAt: Date.now(),
      status: STATUS.DEPOSIT_PENDING
    },
    lastMessage: content.slice(0, 120),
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
  return {
    ok: true,
    requestId: orderRef.id,
    orderId: orderRef.id,
    ticketId: ticketRef.id,
    status: STATUS.DEPOSIT_PENDING,
    amount: charged.amount,
    currency: charged.currency,
    account: accountSnapshot,
    productId: charged.productId,
    productName: charged.productName
  };
}

async function grantFromBankOrder(db, orderId, orderData, adminUid, { reprocess = false } = {}) {
  const orderRef = db.collection('orders').doc(orderId);
  const uid = String(orderData.uid || '');
  if (!uid) throw httpError(400, '주문에 사용자 정보가 없습니다.', 'ORDER_NO_UID');

  const productId = normalizeProductId(orderData.productId);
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
          Number(orderData.durationDays || 0) ||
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
          grantedAt: now,
          issuedAt: now,
          completedAt: now,
          updatedAt: now,
          grantAdminUid: String(adminUid || ''),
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

  // Sync linked ticket status fields (ticket status edit alone never grants)
  if (orderData.supportTicketId) {
    try {
      await db
        .collection('supportTickets')
        .doc(orderData.supportTicketId)
        .set(
          {
            bankTransferFields: {
              ...(orderData.bankTransferFields || {}),
              status: issued || orderData.licenseIssued ? STATUS.COMPLETED : STATUS.GRANT_FAILED,
              requestId: orderId
            },
            updatedAt: admin.firestore.FieldValue.serverTimestamp()
          },
          { merge: true }
        );
    } catch (_) { /* ignore */ }
  }

  return { ok: true, issued, alreadyGranted: !issued, orderId, status: STATUS.COMPLETED };
}

async function adminAct(db, body, adminUid, { loadRegionCharge }) {
  await assertAdminUid(db, adminUid);
  const action = String((body && body.action) || '').toLowerCase();
  const orderId = String((body && (body.orderId || body.requestId)) || '').trim();

  if (action === 'get_settings') {
    const loaded = await loadSettings(db);
    return { settings: publicSettings(loaded.settings), settingsSource: loaded.settingsSource };
  }
  if (action === 'save_settings') {
    return saveSettings(db, body, adminUid);
  }
  if (action === 'list') {
    const statusFilter = String((body && body.status) || 'all').toLowerCase();
    // Prefer paymentMethod equality (auto single-field index). Fallback scans recent orders.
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

  if (!orderId) throw httpError(400, 'requestId가 필요합니다.', 'REQUEST_ID_REQUIRED');
  const orderRef = db.collection('orders').doc(orderId);
  const snap = await orderRef.get();
  if (!snap.exists) throw httpError(404, '계좌이체 신청을 찾을 수 없습니다.', 'NOT_FOUND');
  const order = snap.data() || {};
  if (String(order.paymentMethod || '') !== 'bank_transfer') {
    throw httpError(400, '계좌이체 주문이 아닙니다.', 'NOT_BANK_TRANSFER');
  }

  const memo = String((body && body.memo) || '').trim().slice(0, 500);
  const now = admin.firestore.FieldValue.serverTimestamp();

  if (action === 'confirm_deposit') {
    if (order.status === STATUS.COMPLETED && order.licenseIssued === true) {
      return { ok: true, alreadyCompleted: true, orderId, status: order.status };
    }
    if (order.status === STATUS.CANCELLED) {
      throw httpError(409, '취소된 신청은 입금 확인할 수 없습니다.', 'CANCELLED');
    }
    await orderRef.set(
      {
        status: STATUS.DEPOSIT_CONFIRMED,
        verificationStatus: 'deposit_confirmed',
        depositConfirmedAt: now,
        depositConfirmedBy: adminUid,
        adminMemo: memo || order.adminMemo || '',
        updatedAt: now
      },
      { merge: true }
    );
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
          preview: '계좌이체 입금이 확인되었습니다. 이용권 지급을 진행합니다.'.slice(0, 160),
          targetUrl: '/account.html#orders'
        }
      );
    } catch (_) { /* ignore */ }
    if (order.supportTicketId) {
      await db
        .collection('supportTickets')
        .doc(order.supportTicketId)
        .set(
          {
            bankTransferFields: {
              ...(order.bankTransferFields || {}),
              status: STATUS.DEPOSIT_CONFIRMED,
              requestId: orderId
            },
            updatedAt: now
          },
          { merge: true }
        );
    }
    // Confirm ≠ grant. Optional autoGrant flag for admin convenience.
    if (body && body.alsoGrant === true) {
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
    if (order.licenseIssued === true || order.status === STATUS.COMPLETED) {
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
    return { ok: true, orderId, status: STATUS.UNVERIFIABLE };
  }

  if (action === 'cancel') {
    if (order.licenseIssued === true || order.status === STATUS.COMPLETED) {
      throw httpError(409, '이미 지급된 건은 취소할 수 없습니다.', 'ALREADY_GRANTED');
    }
    await orderRef.set(
      {
        status: STATUS.CANCELLED,
        verificationStatus: 'cancelled',
        adminMemo: memo || order.adminMemo || '',
        cancelledAt: now,
        cancelledBy: adminUid,
        updatedAt: now
      },
      { merge: true }
    );
    return { ok: true, orderId, status: STATUS.CANCELLED };
  }

  if (action === 'set_memo') {
    await orderRef.set({ adminMemo: memo, updatedAt: now, memoUpdatedBy: adminUid }, { merge: true });
    return { ok: true, orderId };
  }

  throw httpError(400, '알 수 없는 작업입니다.', 'UNKNOWN_ACTION');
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
        message: err.message || '계좌이체 신청에 실패했습니다.'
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
    manageBankTransferAdmin
  };
}

module.exports = {
  SETTINGS_COL,
  SETTINGS_DOC,
  STATUS,
  DEFAULT_SETTINGS,
  normalizeSettings,
  publicSettings,
  loadSettings,
  saveSettings,
  createBankTransferRequest,
  grantFromBankOrder,
  adminAct,
  createHandlers
};
