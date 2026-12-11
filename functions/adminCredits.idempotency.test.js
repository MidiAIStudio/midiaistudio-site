'use strict';

const assert = require('assert');
const adminCredits = require('./adminCredits');
const { createMemoryDb } = require('./testMemoryDb');

const FieldValue = { serverTimestamp: () => new Date('2026-12-11T00:00:00.000Z') };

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

function handlersFor(db, notifyLog) {
  return adminCredits.createHandlers({
    db,
    admin: { firestore: { FieldValue, Timestamp: { fromMillis: (ms) => ({ toMillis: () => ms }) } } },
    cors: () => false,
    requireAdmin: async () => ({ uid: 'adminA' }),
    userNotify: {
      notifyAdminCreditGrant: async () => { notifyLog.push('grant'); },
      notifyAdminCreditDeduct: async () => { notifyLog.push('deduct'); }
    }
  });
}

async function post(handler, body) {
  const res = mockRes();
  await handler({ method: 'POST', body }, res);
  return res;
}

(async () => {
  const { db, writes } = createMemoryDb();
  await db.collection('users').doc('user1').set({ email: 'u@example.com' });
  const before = writes.length;
  const notifyLog = [];
  const h = handlersFor(db, notifyLog);

  const missing = await post(h.adminGrantCredits, { targetUid: 'user1', amount: 10 });
  assert.strictEqual(missing.statusCode, 200);
  assert.strictEqual(missing.body.balance, 10);
  assert.strictEqual(missing.body.alreadyApplied, false);

  const again = await post(h.adminGrantCredits, { targetUid: 'user1', amount: 10 });
  assert.strictEqual(again.body.balance, 20, 'a click without a key is a new grant');
  assert.strictEqual(again.body.alreadyApplied, false);

  const key = 'web_retry_same_01';
  const first = await post(h.adminGrantCredits, {
    targetUid: 'user1',
    amount: 7,
    reason: '보상',
    idempotencyKey: key
  });
  assert.strictEqual(first.body.balance, 27);
  assert.strictEqual(first.body.alreadyApplied, false);

  const retry = await post(h.adminGrantPoints, {
    targetUid: 'user1',
    amount: 7,
    reason: '보상',
    idempotencyKey: key
  });
  assert.strictEqual(retry.statusCode, 200);
  assert.strictEqual(retry.body.alreadyApplied, true);
  assert.strictEqual(retry.body.balance, 27, 'same key on the alias handler does not grant again');

  const clash = await post(h.adminDeductCredits, {
    targetUid: 'user1',
    amount: 7,
    idempotencyKey: key
  });
  assert.strictEqual(clash.statusCode, 409);
  assert.strictEqual(clash.body.code, 'IDEMPOTENCY_CONFLICT');
  const still = await db.collection('creditWalletsV2').doc('user1').get();
  assert.strictEqual(still.data().balance, 27);

  const bad = await post(h.adminGrantCredits, { targetUid: 'user1', amount: 1, idempotencyKey: 'short' });
  assert.strictEqual(bad.statusCode, 400);
  assert.strictEqual(bad.body.code, 'IDEMPOTENCY_KEY_INVALID');
  const afterBad = await db.collection('creditWalletsV2').doc('user1').get();
  assert.strictEqual(afterBad.data().balance, 27);

  const deductKey = 'web_deduct_once_1';
  const d1 = await post(h.adminDeductCredits, { targetUid: 'user1', amount: 4, idempotencyKey: deductKey });
  assert.strictEqual(d1.body.balance, 23);
  const d2 = await post(h.adminDeductPoints, { targetUid: 'user1', amount: 4, idempotencyKey: deductKey });
  assert.strictEqual(d2.body.alreadyApplied, true);
  assert.strictEqual(d2.body.balance, 23);

  const overviewWrites = writes.length;
  const light = await post(h.adminCreditOverview, { targetUid: 'user1', light: true });
  assert.strictEqual(light.statusCode, 200);
  assert.strictEqual(light.body.balance, 23);
  assert.strictEqual(writes.length, overviewWrites, 'light overview does not write');
  const full = await post(h.adminPointOverview, { targetUid: 'user1' });
  assert.strictEqual(full.statusCode, 200);
  assert.strictEqual(full.body.balance, 23);
  assert.ok(Array.isArray(full.body.ledger));
  assert.strictEqual(writes.length, overviewWrites, 'full overview does not write');

  const noAuth = mockRes();
  await adminCredits.createHandlers({
    db,
    admin: { firestore: { FieldValue, Timestamp: { fromMillis: (ms) => ms } } },
    cors: () => false,
    requireAdmin: async () => {
      const err = new Error('로그인이 필요합니다.');
      err.status = 401;
      err.code = 'AUTH_REQUIRED';
      throw err;
    },
    userNotify: {}
  }).adminGrantCredits({ method: 'POST', body: { targetUid: 'user1', amount: 5, idempotencyKey: 'web_no_auth_01' } }, noAuth);
  assert.strictEqual(noAuth.statusCode, 401);
  const after401 = await db.collection('creditWalletsV2').doc('user1').get();
  assert.strictEqual(after401.data().balance, 23);

  assert.ok(writes.length > before);
  console.log('adminCredits.idempotency.test.js OK');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
