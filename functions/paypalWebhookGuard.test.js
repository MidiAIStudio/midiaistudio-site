'use strict';
const assert = require('assert');
const { paypalWebhookUnsignedAction } = require('./paypalWebhookGuard');

assert.strictEqual(paypalWebhookUnsignedAction({ ok: true }, 'PAYMENT.CAPTURE.REFUNDED'), 'process');
assert.strictEqual(paypalWebhookUnsignedAction({ ok: false, skipped: false }, 'PAYMENT.CAPTURE.REFUNDED'), 'reject-signature');
assert.strictEqual(paypalWebhookUnsignedAction({ ok: false, skipped: true }, 'PAYMENT.CAPTURE.REFUNDED'), 'reject-unsigned-refund');
assert.strictEqual(paypalWebhookUnsignedAction({ ok: false, skipped: true }, 'PAYMENT.CAPTURE.REVERSED'), 'reject-unsigned-refund');
assert.strictEqual(paypalWebhookUnsignedAction({ ok: false, skipped: true }, ''), 'ignore');
assert.strictEqual(paypalWebhookUnsignedAction({ ok: false, skipped: true }, 'BILLING.SUBSCRIPTION.CREATED'), 'ignore');
console.log('paypalWebhookGuard: ok');
