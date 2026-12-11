'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const {
  isBankTransferTicket,
  linkedBankOrderId,
  closeGuidanceForPaymentStatus
} = require('./supportTicketClose');

function testDetectsBankTickets() {
  assert.strictEqual(isBankTransferTicket({ category: 'bank_transfer' }), true);
  assert.strictEqual(isBankTransferTicket({ ticketType: 'bank_transfer_deposit' }), true);
  assert.strictEqual(isBankTransferTicket({ bankTransferFields: { status: 'deposit_pending' } }), true);
  assert.strictEqual(isBankTransferTicket({ bankTransferRequestId: 'abc' }), true);
  assert.strictEqual(isBankTransferTicket({ category: 'bug', content: 'hello' }), false);
}

function testLinkedOrderId() {
  assert.strictEqual(
    linkedBankOrderId({ bankTransferFields: { requestId: 'ord1' }, bankTransferRequestId: 'other' }),
    'ord1'
  );
  assert.strictEqual(linkedBankOrderId({ linkedBankTransferRequestId: 'ord2' }), 'ord2');
}

function testCloseGuidance() {
  const pending = closeGuidanceForPaymentStatus('deposit_pending');
  assert.strictEqual(pending.code, 'BANK_CLOSE_PENDING');
  assert.ok(pending.choices.includes('keep_and_close'));
  assert.ok(pending.choices.includes('cancel_and_close'));

  const confirmed = closeGuidanceForPaymentStatus('deposit_confirmed', { isAdmin: true });
  assert.strictEqual(confirmed.code, 'BANK_CLOSE_NEEDS_GRANT');

  const failed = closeGuidanceForPaymentStatus('grant_failed');
  assert.strictEqual(failed.code, 'BANK_CLOSE_GRANT_FAILED');

  assert.strictEqual(closeGuidanceForPaymentStatus('completed'), null);
  assert.strictEqual(closeGuidanceForPaymentStatus('cancelled'), null);
}

function testSourceContractNoBlindPurgeForBank() {
  const src = fs.readFileSync(path.join(__dirname, 'supportTicketClose.js'), 'utf8');
  assert.ok(/softCloseBankTicket/.test(src));
  assert.ok(/isBankTransferTicket\(ticket\)/.test(src));
  assert.ok(/preservedPaymentRecord/.test(src));
  assert.ok(/cancelPurchase/.test(src));
  // Bank path returns soft-close; purge only runs for non-bank tickets afterward.
  assert.ok(/if \(isBankTransferTicket\(ticket\)\) \{[\s\S]*?return softCloseBankTicket/.test(src));
  assert.ok(/await purgeSupportTicket\(db, ticketRef/.test(src));
  // Soft-close body must not recursiveDelete.
  const softFn = src.slice(src.indexOf('async function softCloseBankTicket'), src.indexOf('async function handleSupportCloseTicket'));
  assert.ok(softFn.length > 100);
  assert.ok(!/recursiveDelete/.test(softFn));
  assert.ok(!/purgeSupportTicket/.test(softFn));
}

testDetectsBankTickets();
testLinkedOrderId();
testCloseGuidance();
testSourceContractNoBlindPurgeForBank();
console.log('supportTicketClose.test.js OK');
