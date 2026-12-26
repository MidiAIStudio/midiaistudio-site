'use strict';

const assert = require('assert');
const { SESSION_ID_RE, createHandlers } = require('./studioCheckout');

function memoryDb(seed) {
  const docs = new Map(Object.entries(seed || {}));
  return {
    collection(name) {
      return {
        doc(id) {
          const key = name + '/' + id;
          return {
            async get() {
              const data = docs.get(key);
              return { exists: !!data, id, data: () => data };
            },
            async set(value, opts) {
              if (opts && opts.merge && docs.has(key)) docs.set(key, Object.assign({}, docs.get(key), value));
              else docs.set(key, value);
            }
          };
        },
        async get() {
          const prefix = name + '/';
          const found = [];
          for (const [key, value] of docs.entries()) {
            if (key.startsWith(prefix)) found.push({ id: key.slice(prefix.length), data: () => value });
          }
          return { docs: found };
        }
      };
    },
    _docs: docs
  };
}

function response() {
  return {
    statusCode: 200,
    body: null,
    set() {},
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; }
  };
}

async function run() {
  assert.strictEqual(SESSION_ID_RE.test('a'.repeat(32)), true);
  assert.strictEqual(SESSION_ID_RE.test('nope'), false);

  const db = memoryDb({
    'products/CREDIT_2000': {
      productId: 'CREDIT_2000',
      type: 'credit_pack',
      status: 'active',
      creditAmount: 2000,
      listPriceKrw: 2600,
      nameKo: '2,000 크레딧'
    },
    'products/CREDIT_10': {
      productId: 'CREDIT_10',
      type: 'credit_pack',
      status: 'paused',
      creditAmount: 10,
      listPriceKrw: 7900
    }
  });
  const admin = {
    firestore: {
      FieldValue: { serverTimestamp: () => 'ts' },
      Timestamp: { fromDate: (date) => ({ toDate: () => date }) }
    },
    auth() {
      return {
        async createCustomToken(uid) { return 'custom-' + uid; }
      };
    }
  };
  const handlers = createHandlers({
    db,
    admin,
    cors: () => false,
    requireUser: async () => ({ uid: 'user-1' })
  });

  const created = response();
  await handlers.createStudioCheckoutSession({
    method: 'POST',
    body: { productId: 'CREDIT_2000', lang: 'ko', amountKrw: 1, price: 1 }
  }, created);
  assert.strictEqual(created.statusCode, 200);
  assert.strictEqual(created.body.ok, true);
  assert.strictEqual(created.body.amountKrw, 2600);
  assert.strictEqual(created.body.productId, 'CREDIT_2000');
  assert.strictEqual(created.body.orderId, created.body.sessionId);
  assert.strictEqual(created.body.currency, 'KRW');
  assert.strictEqual(created.body.payMethod, 'kakaopay');
  assert.strictEqual(created.body.status, 'open');
  assert.ok(!JSON.stringify(created.body).includes('custom-'));

  const paused = response();
  await handlers.createStudioCheckoutSession({ method: 'POST', body: { productId: 'CREDIT_10' } }, paused);
  assert.strictEqual(paused.body.ok, false);
  assert.strictEqual(paused.body.code, 'SALE_DISABLED');

  const redeemed = response();
  await handlers.redeemStudioCheckoutSession({ method: 'POST', body: { sessionId: created.body.sessionId } }, redeemed);
  assert.strictEqual(redeemed.body.ok, true);
  assert.strictEqual(redeemed.body.uid, 'user-1');
  assert.strictEqual(redeemed.body.product.amountKrw, 2600);
  assert.strictEqual(redeemed.body.customToken, 'custom-user-1');

  const wrongProduct = response();
  await handlers.redeemStudioCheckoutSession({
    method: 'POST',
    body: { sessionId: created.body.sessionId, productId: 'PASS_30D' }
  }, wrongProduct);
  assert.strictEqual(wrongProduct.body.ok, false);
  assert.strictEqual(wrongProduct.body.code, 'SESSION_PRODUCT_MISMATCH');

  const wrongUid = response();
  await handlers.redeemStudioCheckoutSession({
    method: 'POST',
    body: { sessionId: created.body.sessionId, uid: 'user-2' }
  }, wrongUid);
  assert.strictEqual(wrongUid.body.ok, false);
  assert.strictEqual(wrongUid.body.code, 'SESSION_UID_MISMATCH');

  const reused = response();
  await handlers.redeemStudioCheckoutSession({ method: 'POST', body: { sessionId: created.body.sessionId } }, reused);
  assert.strictEqual(reused.body.ok, true);

  const status = response();
  await handlers.getStudioCheckoutSession({
    method: 'POST',
    body: { sessionId: created.body.sessionId }
  }, status);
  assert.strictEqual(status.body.ok, true);
  assert.strictEqual(status.body.status, 'redeemed');
  assert.strictEqual(status.body.amountKrw, 2600);
  assert.ok(!JSON.stringify(status.body).includes('custom-'));

  const other = createHandlers({
    db,
    admin,
    cors: () => false,
    requireUser: async () => ({ uid: 'user-2' })
  });
  const foreign = response();
  await other.getStudioCheckoutSession({
    method: 'POST',
    body: { sessionId: created.body.sessionId }
  }, foreign);
  assert.strictEqual(foreign.body.ok, false);
  assert.strictEqual(foreign.body.code, 'SESSION_UID_MISMATCH');

  const missing = response();
  await handlers.redeemStudioCheckoutSession({ method: 'POST', body: { sessionId: 'b'.repeat(32) } }, missing);
  assert.strictEqual(missing.body.ok, false);

  const stored = [...db._docs.entries()].find(([key]) => key.startsWith('studioCheckoutSessions/'));
  stored[1].amountKrw = 1;
  const changed = response();
  await handlers.redeemStudioCheckoutSession({ method: 'POST', body: { sessionId: created.body.sessionId } }, changed);
  assert.strictEqual(changed.body.ok, false);
  assert.strictEqual(changed.body.code, 'PRICE_CHANGED');

  stored[1].amountKrw = 2600;
  stored[1].status = 'paid';
  const paid = response();
  await handlers.redeemStudioCheckoutSession({ method: 'POST', body: { sessionId: created.body.sessionId } }, paid);
  assert.strictEqual(paid.body.ok, false);
  assert.strictEqual(paid.body.code, 'SESSION_CLOSED');

  const unpaidMark = await handlers.markStudioCheckoutPaid({
    uid: 'user-1',
    sessionId: created.body.sessionId,
    productId: 'CREDIT_2000',
    paymentRef: 'pay-missing',
    kind: 'credits'
  });
  assert.strictEqual(unpaidMark, false);

  db._docs.set('creditPurchases/pay-1', { uid: 'user-1', productId: 'CREDIT_2000', status: 'credited', granted: true });
  stored[1].status = 'redeemed';
  const marked = await handlers.markStudioCheckoutPaid({
    uid: 'user-1',
    sessionId: created.body.sessionId,
    productId: 'CREDIT_2000',
    paymentRef: 'pay-1',
    kind: 'credits'
  });
  assert.strictEqual(marked, true);
  const paidStatus = response();
  await handlers.getStudioCheckoutSession({ method: 'POST', body: { sessionId: created.body.sessionId } }, paidStatus);
  assert.strictEqual(paidStatus.body.status, 'paid');

  const otherMark = await handlers.markStudioCheckoutPaid({
    uid: 'user-2',
    sessionId: created.body.sessionId,
    productId: 'CREDIT_2000',
    paymentRef: 'pay-1',
    kind: 'credits'
  });
  assert.strictEqual(otherMark, false);

  const live = [...db._docs.entries()].find(([key]) => key.startsWith('studioCheckoutSessions/'));
  live[1].status = 'redeemed';
  live[1].expiresAt = { toDate: () => new Date(Date.now() - 1000) };
  const expired = response();
  await handlers.redeemStudioCheckoutSession({ method: 'POST', body: { sessionId: created.body.sessionId } }, expired);
  assert.strictEqual(expired.body.ok, false);
  assert.strictEqual(expired.body.code, 'SESSION_EXPIRED');

  console.log('studioCheckout.test.js ok');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
