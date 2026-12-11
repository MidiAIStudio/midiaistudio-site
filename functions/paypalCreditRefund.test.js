'use strict';

const assert = require('assert');
const paypal = require('./paypalCreditRefund');
const refund = require('./portoneRefundSync');

function testCaptureId() {
  const fromLink = paypal.paypalCaptureIdFromEvent({
    resource: {
      id: 'REFUND1',
      links: [
        { rel: 'self', href: 'https://api.paypal.com/v2/payments/refunds/REFUND1' },
        { rel: 'up', href: 'https://api.paypal.com/v2/payments/captures/CAP123' }
      ]
    }
  });
  assert.strictEqual(fromLink, 'CAP123');
  const captureEvent = paypal.paypalCaptureIdFromEvent({
    resource: { id: 'CAP999', links: [{ rel: 'self', href: 'https://api.paypal.com/v2/payments/captures/CAP999' }] }
  });
  assert.strictEqual(captureEvent, 'CAP999');
  console.log('ok paypal capture id');
}

function testPayPalAmounts() {
  const partial = paypal.parsePayPalOrderRefund({
    purchase_units: [{
      payments: {
        captures: [{ status: 'PARTIALLY_REFUNDED', amount: { value: '10.00' } }],
        refunds: [{ status: 'COMPLETED', amount: { value: '3.33' } }]
      }
    }]
  });
  assert.strictEqual(partial.isFullCancel, false);
  assert.strictEqual(partial.refunded, 3.33);
  const decision = refund.decideCreditReclaim({
    grantAmount: 100,
    originalAmount: partial.total,
    refundedAmount: partial.refunded,
    unusedBalance: 100,
    alreadyReclaimed: 0,
    isFullCancel: partial.isFullCancel
  });
  assert.strictEqual(decision.reclaim, 33);

  const second = refund.decideCreditReclaim({
    grantAmount: 100,
    originalAmount: 10,
    refundedAmount: 10,
    unusedBalance: 67,
    alreadyReclaimed: 33,
    isFullCancel: true
  });
  assert.strictEqual(second.reclaim, 67);

  const full = paypal.parsePayPalOrderRefund({
    purchase_units: [{
      payments: {
        captures: [{ status: 'REFUNDED', amount: { value: '10.00' } }],
        refunds: []
      }
    }]
  });
  assert.strictEqual(full.isFullCancel, true);
  assert.strictEqual(full.refunded, 10);
  console.log('ok paypal amounts');
}

testCaptureId();
testPayPalAmounts();
console.log('paypal credit refund tests passed');
