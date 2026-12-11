import assert from 'node:assert/strict';
import {
  accountOrderStatusInfo,
  accountOrderReclaimNote,
  accountOrderRefundNote,
  accountOrderProductLabel,
  accountOrderMethodLabel,
  mergeAccountOrders,
  buildAccountActivity,
  filterAccountActivity,
  orderActivityNotes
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
const bankCancel = {
  id: 'bank-1',
  status: 'cancelled',
  paymentMethod: 'bank',
  creditAmount: 2000,
  amount: 2600,
  currency: 'KRW',
  createdAt: '2026-12-10T00:00:00Z'
};
assert.equal(orderActivityNotes(bankCancel, 'ko').reclaim, '');

const activity = buildAccountActivity([
  bankCancel,
  {
    id: 'pay-1',
    paymentId: 'pay-1',
    status: 'cancelled',
    paymentMethod: 'kakaopay',
    creditAmount: 2000,
    creditsGranted: true,
    amount: 2600,
    currency: 'KRW',
    refundedAmount: 2600,
    creditsReclaimed: 1,
    creditsReclaimStatus: 'reclaim',
    createdAt: '2026-12-11T05:00:00Z'
  },
  {
    id: 'life-1',
    status: 'completed',
    productId: 'LIFETIME',
    paymentMethod: 'paypal',
    amount: 49,
    currency: 'USD',
    createdAt: '2026-12-09T00:00:00Z'
  }
], [
  { id: 'l-buy', type: 'purchase', amount: 2000, paymentId: 'pay-1', createdAt: '2026-12-11T04:00:00Z' },
  { id: 'l-buy', type: 'purchase', amount: 2000, paymentId: 'pay-1', createdAt: '2026-12-11T04:00:00Z' },
  { id: 'l-use', type: 'conversion', amount: -4, displayTitle: 'song.mp3', createdAt: '2026-12-11T04:30:00Z' },
  { id: 'l-back', type: 'refund', amount: 4, createdAt: '2026-12-11T04:40:00Z' },
  { id: 'l-take', type: 'purchase_cancel_reclaim', amount: -1, paymentId: 'pay-1', createdAt: '2026-12-11T05:12:00Z' },
  { id: 'l-admin', type: 'admin_deduct', amount: -10, createdAt: '2026-12-08T00:00:00Z' }
]);
assert.deepEqual(filterAccountActivity(activity, 'usage').map((row) => row.key), ['ledger:l-use']);
assert.deepEqual(filterAccountActivity(activity, 'return').map((row) => row.key), ['ledger:l-back']);
assert.deepEqual(filterAccountActivity(activity, 'reclaim').map((row) => row.key), ['ledger:l-take', 'ledger:l-admin']);
assert.equal(filterAccountActivity(activity, 'charge').some((row) => row.key === 'order:pay-1'), false);
assert.equal(filterAccountActivity(activity, 'charge').some((row) => row.key === 'ledger:l-buy'), true);
assert.equal(activity.find((row) => row.key === 'ledger:l-buy').payOrder.id, 'pay-1');
assert.equal(filterAccountActivity(activity, 'charge').some((row) => row.key === 'order:life-1'), true);
assert.equal(filterAccountActivity(activity, 'cancel').some((row) => row.key === 'order:bank-1'), true);
assert.equal(filterAccountActivity(activity, 'cancel').some((row) => row.key === 'ledger:l-take'), false);
assert.equal(activity[0].key, 'ledger:l-take');
assert.equal(activity.find((row) => row.key === 'ledger:l-use').delta, -4);
assert.equal(activity.find((row) => row.key === 'order:pay-1').delta, null);
assert.equal(orderActivityNotes(activity.find((row) => row.key === 'order:pay-1').order, 'ko').reclaim.includes('1/2,000'), true);
console.log('account order view tests passed');
