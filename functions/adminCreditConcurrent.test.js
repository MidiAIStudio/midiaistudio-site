'use strict';

const assert = require('assert');
const creditWalletV2 = require('./creditWalletV2');
const adminCredits = require('./adminCredits');

const FieldValue = { serverTimestamp: () => new Date('2026-12-11T00:00:00.000Z') };

function createRacingDb() {
  const store = new Map();
  const versions = new Map();
  let seq = 0;
  let releaseGate = null;
  const gate = new Promise((resolve) => { releaseGate = resolve; });
  let waitingReads = 0;

  function documentApi(path) {
    return {
      id: path.split('/').pop(),
      path,
      async get() {
        const v = store.get(path);
        const copy = v ? { ...v } : undefined;
        return { exists: v != null, id: this.id, data: () => (copy ? { ...copy } : undefined) };
      },
      set(data, opts) {
        const prev = store.get(path) || {};
        store.set(path, opts && opts.merge ? { ...prev, ...(data || {}) } : { ...(data || {}) });
        versions.set(path, (versions.get(path) || 0) + 1);
      }
    };
  }

  function collectionApi(colPath) {
    return {
      doc(id) {
        const docId = id == null || id === '' ? `auto${++seq}` : String(id);
        return documentApi(`${colPath}/${docId}`);
      }
    };
  }

  const db = {
    collection(name) { return collectionApi(name); },
    async runTransaction(fn) {
      for (let attempt = 0; attempt < 8; attempt += 1) {
        const seen = new Map();
        const ops = [];
        const tx = {
          async get(ref) {
            seen.set(ref.path, versions.get(ref.path) || 0);
            const snap = await ref.get();
            if (attempt === 0 && ref.path.startsWith('creditLedgerV2/')) {
              waitingReads += 1;
              if (waitingReads >= 2) releaseGate();
              await gate;
            }
            return snap;
          },
          set(ref, data, opts) {
            ops.push({ ref, data, opts });
          }
        };
        const result = await fn(tx);
        let conflict = false;
        for (const [path, ver] of seen) {
          if ((versions.get(path) || 0) !== ver) conflict = true;
        }
        if (conflict) continue;
        for (const op of ops) op.ref.set(op.data, op.opts);
        return result;
      }
      throw new Error('transaction contention was not resolved');
    }
  };
  return { db, store };
}

function mockRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(obj) { this.body = obj; return this; }
  };
}

(async () => {
  const { db, store } = createRacingDb();
  await db.collection('users').doc('user1').set({ email: 'u@example.com' });
  const key = 'web_same_request_01';
  const handlers = adminCredits.createHandlers({
    db,
    admin: { firestore: { FieldValue, Timestamp: { fromMillis: (ms) => ms } } },
    cors: () => false,
    requireAdmin: async () => ({ uid: 'adminA' }),
    userNotify: {}
  });
  const us = mockRes();
  const seoul = mockRes();
  const body = { targetUid: 'user1', amount: 10, reason: '동시', idempotencyKey: key };
  await Promise.all([
    handlers.adminGrantCredits({ method: 'POST', body }, us),
    handlers.adminGrantPoints({ method: 'POST', body }, seoul)
  ]);
  assert.strictEqual(us.statusCode, 200);
  assert.strictEqual(seoul.statusCode, 200);
  const applied = [us.body, seoul.body].filter((row) => row && row.alreadyApplied === false);
  const replay = [us.body, seoul.body].filter((row) => row && row.alreadyApplied === true);
  assert.strictEqual(applied.length, 1);
  assert.strictEqual(replay.length, 1);
  assert.strictEqual(store.get('creditWalletsV2/user1').balance, 10);

  const direct = await Promise.all([
    creditWalletV2.applyWalletCreditDeltaV2(db, FieldValue, {
      uid: 'user1', delta: 4, ledgerId: 'adm_adminA_web_other_0001', ledger: { type: 'admin_grant' }
    }),
    creditWalletV2.applyWalletCreditDeltaV2(db, FieldValue, {
      uid: 'user1', delta: 4, ledgerId: 'adm_adminA_web_other_0002', ledger: { type: 'admin_grant' }
    })
  ]);
  assert.strictEqual(direct.filter((row) => row.alreadyApplied).length, 0);
  assert.strictEqual(store.get('creditWalletsV2/user1').balance, 18);

  console.log('adminCreditConcurrent.test.js OK');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
