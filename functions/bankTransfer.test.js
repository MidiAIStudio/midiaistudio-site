'use strict';

const assert = require('assert');
const {
  normalizeSettings,
  publicSettings,
  DEFAULT_SETTINGS,
  STATUS,
  ALLOW_MODES,
  resolveAllowMode,
  resolveGrantKind,
  assertProductAllowedBySettings
} = require('./bankTransfer');

function testNormalizeDefaults() {
  const s = normalizeSettings(DEFAULT_SETTINGS);
  assert.strictEqual(s.enabled, false);
  assert.strictEqual(s.bankName, DEFAULT_SETTINGS.bankName);
  assert.strictEqual(s.accountNumber, DEFAULT_SETTINGS.accountNumber);
  assert.strictEqual(s.accountHolder, DEFAULT_SETTINGS.accountHolder);
  assert.strictEqual(s.allowMode, 'all_selling');
  assert.deepStrictEqual(s.allowedProductIds, []);
  assert.strictEqual(s.allowCreditProducts, true);
}

function testLegacyCompatSelected() {
  // Existing prod docs without allowMode must NOT silently become all_selling.
  const s = normalizeSettings({
    enabled: true,
    allowedProductIds: ['PASS_30D', 'LIFETIME'],
    allowCreditProducts: false
  });
  assert.strictEqual(s.allowMode, 'selected');
  assert.strictEqual(resolveAllowMode({}), 'selected');
  assert.strictEqual(s.allowCreditProducts, false);
  assert.ok(s.allowedProductIds.includes('PASS_30D'));
}

function testPublicOmitsAudit() {
  const s = publicSettings(
    normalizeSettings({
      enabled: true,
      allowMode: 'all_selling',
      bankName: '카카오뱅크',
      accountNumber: '3333-37-8700109',
      accountHolder: 'MidiAIStudio',
      updatedBy: 'admin1',
      updatedAt: { seconds: 1 }
    })
  );
  assert.strictEqual(s.enabled, true);
  assert.strictEqual(s.allowMode, 'all_selling');
  assert.strictEqual(s.accountHolder, 'MidiAIStudio');
  assert.strictEqual(s.updatedBy, undefined);
  assert.strictEqual(s.updatedAt, undefined);
}

function testStatusConstants() {
  assert.strictEqual(STATUS.DEPOSIT_PENDING, 'deposit_pending');
  assert.strictEqual(STATUS.COMPLETED, 'completed');
  assert.strictEqual(STATUS.GRANT_FAILED, 'grant_failed');
  assert.ok(ALLOW_MODES.includes('all_selling'));
  assert.ok(ALLOW_MODES.includes('selected'));
  assert.ok(ALLOW_MODES.includes('disabled'));
}

function testDisabledBlocksIntent() {
  const s = normalizeSettings({ enabled: false, bankName: '', accountNumber: '', accountHolder: '' });
  assert.strictEqual(s.enabled, false);
  assert.ok(s.bankName);
}

function testEmptyAllowlistMeansNoneInSelected() {
  const s = normalizeSettings({
    enabled: true,
    allowMode: 'selected',
    allowedProductIds: [],
    allowCreditProducts: true
  });
  assert.deepStrictEqual(s.allowedProductIds, []);
  assert.strictEqual(s.allowMode, 'selected');
  assert.throws(
    () => assertProductAllowedBySettings(s, { productId: 'PASS_14D', grantKind: 'pass' }),
    (err) => err && err.code === 'PRODUCT_NOT_ALLOWED'
  );
}

function testGrantKindByTypeNotSkuList() {
  // New temporary catalog products (emulator-style) — no source SKU hardcoding required.
  assert.strictEqual(resolveGrantKind({ productId: 'PASS_14D', type: 'full_pass', durationDays: 14 }), 'pass');
  assert.strictEqual(resolveGrantKind({ productId: 'CREDIT_42', type: 'credit_pack', creditAmount: 42 }), 'credit');
  assert.strictEqual(resolveGrantKind({ productId: 'LIFETIME', type: 'lifetime' }), 'lifetime');
  assert.strictEqual(resolveGrantKind({ productId: 'WIDGET_X', type: 'addon_pack' }), null);
  assert.strictEqual(resolveGrantKind('MIRELO_CREDIT_900'), null);
}

function testAllSellingAutoIncludesNewProducts() {
  const s = normalizeSettings({
    enabled: true,
    allowMode: 'all_selling',
    allowedProductIds: [],
    allowCreditProducts: true
  });
  assert.strictEqual(
    assertProductAllowedBySettings(s, {
      productId: 'PASS_14D',
      grantKind: 'pass',
      productType: 'full_pass',
      durationDays: 14,
      amount: 1000
    }),
    'pass'
  );
  assert.strictEqual(
    assertProductAllowedBySettings(s, {
      productId: 'CREDIT_42',
      grantKind: 'credit',
      productType: 'credit_pack',
      creditAmount: 42,
      amount: 500
    }),
    'credit'
  );
}

function testAllowModeDisabledBlocks() {
  const s = normalizeSettings({
    enabled: true,
    allowMode: 'disabled',
    allowCreditProducts: true,
    allowedProductIds: ['CREDIT_42']
  });
  assert.throws(
    () => assertProductAllowedBySettings(s, { productId: 'CREDIT_42', grantKind: 'credit' }),
    (err) => err && err.code === 'BANK_PRODUCTS_DISABLED'
  );
}

function testUnsupportedGrantBlocked() {
  const s = normalizeSettings({
    enabled: true,
    allowMode: 'all_selling',
    allowCreditProducts: true
  });
  assert.throws(
    () => assertProductAllowedBySettings(s, { productId: 'WIDGET_X', grantKind: null, type: 'addon_pack' }),
    (err) => err && err.code === 'GRANT_TYPE_UNSUPPORTED'
  );
}

function testCreditFlagStillGates() {
  const s = normalizeSettings({
    enabled: true,
    allowMode: 'all_selling',
    allowCreditProducts: false
  });
  assert.throws(
    () => assertProductAllowedBySettings(s, { productId: 'CREDIT_42', grantKind: 'credit' }),
    (err) => err && err.code === 'CREDIT_BANK_DISABLED'
  );
}

testNormalizeDefaults();
testLegacyCompatSelected();
testPublicOmitsAudit();
testStatusConstants();
testDisabledBlocksIntent();
testEmptyAllowlistMeansNoneInSelected();
testGrantKindByTypeNotSkuList();
testAllSellingAutoIncludesNewProducts();
testAllowModeDisabledBlocks();
testUnsupportedGrantBlocked();
testCreditFlagStillGates();
console.log('bankTransfer.test.js OK');
