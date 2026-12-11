'use strict';

const REFUND_EVENT_TYPES = new Set([
  'PAYMENT.CAPTURE.REFUNDED',
  'PAYMENT.CAPTURE.REVERSED'
]);

/**
 * Unsigned refund events must not change orders or licenses.
 * Other unsigned events stay 200 so PayPal does not retry noise.
 * A failed signature is always rejected.
 */
function paypalWebhookUnsignedAction(verification, eventType) {
  if (verification && verification.ok) return 'process';
  if (!verification || !verification.skipped) return 'reject-signature';
  if (REFUND_EVENT_TYPES.has(String(eventType || ''))) return 'reject-unsigned-refund';
  return 'ignore';
}

module.exports = {
  REFUND_EVENT_TYPES,
  paypalWebhookUnsignedAction
};
