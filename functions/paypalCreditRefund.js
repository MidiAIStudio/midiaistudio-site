'use strict';

const portoneRefundSync = require('./portoneRefundSync');

function paypalCaptureIdFromEvent(event) {
  const resource = (event && event.resource) || {};
  const related = resource.supplementary_data && resource.supplementary_data.related_ids;
  if (related && related.capture_id) return String(related.capture_id).trim();
  const links = Array.isArray(resource.links) ? resource.links : [];
  for (const link of links) {
    const href = String((link && link.href) || '');
    const match = href.match(/\/captures\/([A-Za-z0-9]+)/);
    if (match && String((link && link.rel) || '') !== 'self') return match[1];
  }
  const selfIsRefund = links.some((link) => /\/refunds\//.test(String((link && link.href) || '')));
  if (!selfIsRefund && resource.id) return String(resource.id).trim();
  return '';
}

function moneyOf(node) {
  const value = node && node.amount && node.amount.value;
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function parsePayPalOrderRefund(order, options) {
  const reversed = !!(options && options.reversed);
  const units = Array.isArray(order && order.purchase_units) ? order.purchase_units : [];
  let original = 0;
  let refunded = 0;
  let captureStatus = '';
  for (const unit of units) {
    const payments = (unit && unit.payments) || {};
    const captures = Array.isArray(payments.captures) ? payments.captures : [];
    const refunds = Array.isArray(payments.refunds) ? payments.refunds : [];
    for (const capture of captures) {
      original += moneyOf(capture);
      if (capture && capture.status) captureStatus = String(capture.status).toUpperCase();
    }
    for (const refund of refunds) {
      const status = String((refund && refund.status) || 'COMPLETED').toUpperCase();
      if (status && status !== 'COMPLETED' && status !== 'SUCCESS') continue;
      refunded += moneyOf(refund);
    }
  }
  const statusFull = captureStatus === 'REFUNDED' || (reversed && captureStatus === 'REVERSED');
  const amountFull = original > 0 && Math.round(refunded * 100) >= Math.round(original * 100);
  const isFullCancel = statusFull || amountFull;
  if (isFullCancel && refunded <= 0 && original > 0) refunded = original;
  const paid = isFullCancel ? 0 : Math.max(0, Math.round((original - refunded) * 100) / 100);
  return {
    total: original,
    refunded,
    paid,
    captureStatus,
    isFullCancel
  };
}

function isPayPalCreditOrder(order) {
  if (!order) return false;
  if (portoneRefundSync.isCreditOrder(order)) return true;
  return Number(order.creditAmount || 0) > 0 && String(order.plan || order.productType || '').toLowerCase() !== 'lifetime';
}

module.exports = {
  paypalCaptureIdFromEvent,
  parsePayPalOrderRefund,
  isPayPalCreditOrder
};
