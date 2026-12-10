'use strict';

const assert = require('assert');
const {
  normalizeSettings,
  publicSettings,
  DEFAULT_SETTINGS,
  STATUS
} = require('./bankTransfer');

function testNormalizeDefaults() {
  const s = normalizeSettings({});
  assert.strictEqual(s.enabled, false);
  assert.strictEqual(s.bankName, DEFAULT_SETTINGS.bankName);
  assert.strictEqual(s.accountNumber, DEFAULT_SETTINGS.accountNumber);
  assert.strictEqual(s.accountHolder, DEFAULT_SETTINGS.accountHolder);
  assert.ok(Array.isArray(s.allowedProductIds));
  assert.ok(s.allowedProductIds.includes('PASS_30D'));
}

function testPublicOmitsAudit() {
  const s = publicSettings(
    normalizeSettings({
      enabled: true,
      bankName: '카카오뱅크',
      accountNumber: '3333-37-8700109',
      accountHolder: 'MidiAIStudio',
      updatedBy: 'admin1',
      updatedAt: { seconds: 1 }
    })
  );
  assert.strictEqual(s.enabled, true);
  assert.strictEqual(s.accountHolder, 'MidiAIStudio');
  assert.strictEqual(s.updatedBy, undefined);
  assert.strictEqual(s.updatedAt, undefined);
}

function testStatusConstants() {
  assert.strictEqual(STATUS.DEPOSIT_PENDING, 'deposit_pending');
  assert.strictEqual(STATUS.COMPLETED, 'completed');
  assert.strictEqual(STATUS.GRANT_FAILED, 'grant_failed');
}

function testDisabledBlocksIntent() {
  const s = normalizeSettings({ enabled: false, bankName: '', accountNumber: '', accountHolder: '' });
  assert.strictEqual(s.enabled, false);
  // Empty strings fall back to defaults for display, but enabled stays false
  assert.ok(s.bankName);
}

function testEmptyAllowlistMeansNone() {
  const s = normalizeSettings({
    enabled: true,
    allowedProductIds: []
  });
  assert.deepStrictEqual(s.allowedProductIds, []);
  assert.strictEqual(s.enabled, true);
}

testNormalizeDefaults();
testPublicOmitsAudit();
testStatusConstants();
testDisabledBlocksIntent();
testEmptyAllowlistMeansNone();
console.log('bankTransfer.test.js OK');
