import assert from 'node:assert/strict';
import {
  accountOrderStatusInfo,
  accountOrderReclaimNote,
  accountOrderRefundNote,
  accountOrderProductLabel,
  accountOrderMethodLabel,
  mergeAccountOrders
} from './account-order-view.js';

const bank = { status: 'deposit_pending', paymentMethod: 'bank', amount: 10000 };
assert.equal(accountOrderStatusInfo(bank, 'ko').label, '입금 확인 대기');
assert.equal(accountOrderStatusInfo({ status: 'cancelled', paymentMethod: 'bank' }, 'ko').label, '신청 취소');
assert.equal(accountOrderStatusInfo({ status: 'cancelled', paymentMethod: 'kakaopay', creditAmount: 2000, creditsReclaimed: 1 }, 'ko').label, '결제 취소');
assert.equal(accountOrderStatusInfo({ status: 'partially_refunded' }, 'en').label, 'Partial cancel');
assert.equal(accountOrderStatusInfo({ status: 'refunded' }, 'ja').label, '返金完了');
assert.equal(accountOrderStatusInfo({ status: 'credited', paymentMethod: 'kakaopay' }, 'ko').label, '구매 완료');
assert.equal(accountOrderStatusInfo({ status: 'failed' }, 'ko').label, '결제 실패');
assert.equal(accountOrderStatusInfo(bank, 'ko').label.includes('deposit_pending'), false);

const incident = {
  status: 'cancelled',
  paymentMethod: 'kakaopay',
  creditAmount: 2000,
  amount: 2600,
  currency: 'KRW',
  refundedAmount: 2600,
  creditsReclaimed: 1,
  creditsReclaimStatus: 'reclaim'
};
assert.equal(accountOrderReclaimNote(incident, 'ko'), '크레딧 회수 1/2,000 · 미완료');
assert.equal(accountOrderRefundNote(incident, 'ko'), '환불 2,600원 / 2,600원');
assert.equal(accountOrderStatusInfo({
  status: 'partially_refunded',
  paymentMethod: 'kakaopay',
  creditAmount: 2000,
  amount: 2600,
  refundedAmount: 1300,
  creditsReclaimed: 1000,
  creditsReclaimTarget: 1000
}, 'ko').label, '부분 취소');
assert.equal(accountOrderReclaimNote({
  status: 'partially_refunded',
  creditAmount: 2000,
  amount: 2600,
  refundedAmount: 1300,
  creditsReclaimed: 1000,
  creditsReclaimTarget: 1000
}, 'ko'), '크레딧 회수 1,000/1,000');
assert.equal(accountOrderReclaimNote({ ...incident, creditsReclaimed: 2000, creditsReclaimTarget: 2000 }, 'ko'), '크레딧 회수 완료');
assert.equal(accountOrderProductLabel(incident, 'ko'), '2,000 크레딧');
assert.equal(accountOrderMethodLabel(incident, 'ko'), '카카오페이');
assert.equal(accountOrderMethodLabel({ provider: 'paypal' }, 'ko'), 'PayPal');
assert.equal(accountOrderMethodLabel({ paymentMethod: 'card' }, 'en'), 'Card');

const rows = mergeAccountOrders([
  [{ id: 'bank', status: 'deposit_pending', createdAt: '2026-12-01T00:00:00Z', paymentMethod: 'bank' }],
  [{ id: 'portone', status: 'cancelled', createdAt: '2026-12-11T05:00:00Z', paymentMethod: 'kakaopay', creditAmount: 2000 }],
  [{ id: 'hidden', status: 'created', createdAt: '2026-12-11T06:00:00Z' }]
]);
assert.deepEqual(rows.map((row) => row.id), ['portone', 'bank']);
console.log('account order view tests passed');
