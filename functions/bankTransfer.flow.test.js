'use strict';

const assert = require('assert');
const bankTransfer = require('./bankTransfer');
const { createMemoryDb } = require('./testMemoryDb');

function httpError(status, message, code) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

function mockRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(obj) {
      this.body = obj;
      return this;
    }
  };
}

function productFor(kind) {
  if (kind === 'pass') {
    return {
      productId: 'PASS_30D',
      productCanonicalId: 'PASS_30D',
      productDocId: 'PASS_30D',
      productName: '30일 이용권',
      status: 'active',
      currency: 'KRW',
      amount: 129000,
      productType: 'full_pass',
      durationDays: 30
    };
  }
  return {
    productId: 'CREDIT_100',
    productCanonicalId: 'CREDIT_100',
    productDocId: 'CREDIT_100',
    productName: '100 Credits',
    status: 'active',
    currency: 'KRW',
    amount: 10000,
    productType: 'credit_pack',
    creditAmount: 100
  };
}

function countOrders(store) {
  let n = 0;
  for (const key of store.keys()) {
    if (key.startsWith('orders/') && key.split('/').length === 2) n += 1;
  }
  return n;
}

function walletBalance(store, uid) {
  const row = store.get(`creditWalletsV2/${uid}`);
  return row ? row.balance : 0;
}

(async () => {
  const { db, store } = createMemoryDb();
  await db.collection('users').doc('admin1').set({ role: 'admin', email: 'admin@example.com' });
  const user = { uid: 'user1', email: 'user@example.com', displayName: '사용자' };
  let kind = 'credit';
  const loadRegionCharge = async () => productFor(kind);

  let denied = null;
  try {
    await bankTransfer.createBankTransferRequest(db, { email: 'x@example.com' }, {
      depositorName: '홍길동',
      productId: 'CREDIT_100',
      clientRequestId: 'req_unauth_01'
    }, { loadRegionCharge });
  } catch (err) {
    denied = err;
  }
  assert.strictEqual(denied && denied.code, 'AUTH_REQUIRED');
  assert.strictEqual(countOrders(store), 0);

  const created = await bankTransfer.createBankTransferRequest(db, user, {
    depositorName: '홍길동',
    productId: 'CREDIT_100',
    clientRequestId: 'req_credit_01'
  }, { loadRegionCharge });
  assert.strictEqual(created.ok, true);
  assert.strictEqual(created.status, 'deposit_pending');
  assert.ok(created.orderId);
  assert.strictEqual(countOrders(store), 1);

  const dup = await bankTransfer.createBankTransferRequest(db, user, {
    depositorName: '홍길동',
    productId: 'CREDIT_100',
    clientRequestId: 'req_credit_01'
  }, { loadRegionCharge });
  assert.strictEqual(dup.alreadyExists, true);
  assert.strictEqual(dup.orderId, created.orderId);
  assert.strictEqual(countOrders(store), 1);

  let other = null;
  try {
    await bankTransfer.cancelBankTransferOrder(db, created.orderId, { actorUid: 'user2', role: 'user' });
  } catch (err) {
    other = err;
  }
  assert.strictEqual(other && other.code, 'FORBIDDEN');

  const cancelled = await bankTransfer.cancelBankTransferOrder(db, created.orderId, {
    actorUid: user.uid,
    role: 'user'
  });
  assert.strictEqual(cancelled.status, 'cancelled');
  const cancelledAgain = await bankTransfer.cancelBankTransferOrder(db, created.orderId, {
    actorUid: user.uid,
    role: 'user'
  });
  assert.strictEqual(cancelledAgain.alreadyCancelled, true);

  const fresh = await bankTransfer.createBankTransferRequest(db, user, {
    depositorName: '홍길동',
    productId: 'CREDIT_100',
    clientRequestId: 'req_credit_02'
  }, { loadRegionCharge });
  let notAdmin = null;
  try {
    await bankTransfer.adminAct(db, { action: 'confirm_and_grant', orderId: fresh.orderId }, 'user1', { loadRegionCharge });
  } catch (err) {
    notAdmin = err;
  }
  assert.strictEqual(notAdmin && notAdmin.status, 403);
  assert.strictEqual(walletBalance(store, user.uid), 0);

  const granted = await bankTransfer.adminAct(
    db,
    { action: 'confirm_and_grant', orderId: fresh.orderId, memo: '입금 확인' },
    'admin1',
    { loadRegionCharge }
  );
  assert.strictEqual(granted.ok, true);
  assert.strictEqual(granted.kind, 'credit');
  assert.strictEqual(granted.issued, true);
  assert.strictEqual(walletBalance(store, user.uid), 100);

  const grantedAgain = await bankTransfer.adminAct(
    db,
    { action: 'confirm_and_grant', orderId: fresh.orderId },
    'admin1',
    { loadRegionCharge }
  );
  assert.strictEqual(grantedAgain.alreadyCompleted, true);
  assert.strictEqual(walletBalance(store, user.uid), 100);
  const purchase = await db.collection('creditPurchases').doc(fresh.orderId).get();
  assert.strictEqual(purchase.exists, true);
  assert.strictEqual(purchase.data().granted, true);

  kind = 'pass';
  const passReq = await bankTransfer.createBankTransferRequest(db, user, {
    depositorName: '홍길동',
    productId: 'PASS_30D',
    clientRequestId: 'req_pass_01'
  }, { loadRegionCharge });
  const passGrant = await bankTransfer.adminAct(
    db,
    { action: 'confirm_and_grant', orderId: passReq.orderId },
    'admin1',
    { loadRegionCharge }
  );
  assert.strictEqual(passGrant.issued, true);
  const license = await db.collection('licenses').doc(user.uid).get();
  assert.strictEqual(license.exists, true);
  const entitlement = await db.collection('entitlementGrants').doc(passReq.orderId).get();
  assert.strictEqual(entitlement.exists, true);
  const passAgain = await bankTransfer.adminAct(
    db,
    { action: 'confirm_and_grant', orderId: passReq.orderId },
    'admin1',
    { loadRegionCharge }
  );
  assert.strictEqual(passAgain.alreadyCompleted, true);
  const entitlement2 = await db.collection('entitlementGrants').doc(passReq.orderId).get();
  assert.strictEqual(entitlement2.data().status, 'active');
  assert.strictEqual(walletBalance(store, user.uid), 100);

  const handlers = bankTransfer.createHandlers({
    cors: () => false,
    requireUser: async () => { throw httpError(401, '로그인이 필요합니다.', 'AUTH_REQUIRED'); },
    requireAdmin: async () => { throw httpError(401, '로그인이 필요합니다.', 'AUTH_REQUIRED'); },
    loadRegionCharge
  });
  const createRes = mockRes();
  await handlers.createBankTransferRequest({ method: 'POST', body: { depositorName: '홍길동' } }, createRes);
  assert.strictEqual(createRes.statusCode, 401);
  const cancelRes = mockRes();
  await handlers.cancelBankTransferRequest({ method: 'POST', body: { orderId: fresh.orderId } }, cancelRes);
  assert.strictEqual(cancelRes.statusCode, 401);
  const adminRes = mockRes();
  await handlers.manageBankTransferAdmin({ method: 'POST', body: { action: 'confirm_and_grant', orderId: fresh.orderId } }, adminRes);
  assert.strictEqual(adminRes.statusCode, 401);
  assert.strictEqual(walletBalance(store, user.uid), 100);

  console.log('bankTransfer.flow.test.js OK');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
