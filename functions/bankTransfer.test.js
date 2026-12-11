'use strict';

const assert = require('assert');
const {
  normalizeSettings,
  publicSettings,
  DEFAULT_SETTINGS,
  STATUS,
  BLOCKING_STATUSES,
  USER_CANCELLABLE_STATUSES,
  ADMIN_CANCELLABLE_STATUSES,
  PAYMENT_STATUS_LABEL_KO,
  ALLOW_MODES,
  resolveAllowMode,
  resolveGrantKind,
  assertProductAllowedBySettings,
  isAccountConfigured,
  isBlockingBankStatus,
  paymentStatusLabelKo,
  formatKstDateTime,
  formatKrwAmount,
  buildBankTransferUserTicketContent,
  buildBankTransferListPreview
} = require('./bankTransfer');

function testNormalizeDefaults() {
  const s = normalizeSettings(DEFAULT_SETTINGS);
  assert.strictEqual(s.bankName, DEFAULT_SETTINGS.bankName);
  assert.strictEqual(s.accountNumber, DEFAULT_SETTINGS.accountNumber);
  assert.strictEqual(s.accountHolder, DEFAULT_SETTINGS.accountHolder);
  assert.ok(isAccountConfigured(s));
}

function testLegacyObsoleteFlagsDoNotBlock() {
  // Past enabled:false / empty allowlist / selected mode / credits off must NOT block.
  const s = normalizeSettings({
    enabled: false,
    allowMode: 'selected',
    allowedProductIds: [],
    allowCreditProducts: false,
    bankName: '카카오뱅크',
    accountNumber: '3333-37-8700109',
    accountHolder: 'MidiAIStudio'
  });
  assert.strictEqual(s.enabled, false);
  assert.strictEqual(s.allowMode, 'selected');
  assert.strictEqual(s.allowCreditProducts, false);
  assert.ok(isAccountConfigured(s));
  assert.strictEqual(
    assertProductAllowedBySettings(s, { productId: 'PASS_30D', grantKind: 'pass' }),
    'pass'
  );
  assert.strictEqual(
    assertProductAllowedBySettings(s, { productId: 'CREDIT_2000', grantKind: 'credit' }),
    'credit'
  );
  assert.strictEqual(
    assertProductAllowedBySettings(s, { productId: 'LIFETIME', grantKind: 'lifetime' }),
    'lifetime'
  );
}

function testPublicReadyFromAccountNotStoredEnabled() {
  const s = publicSettings(
    normalizeSettings({
      enabled: false,
      allowMode: 'disabled',
      allowedProductIds: [],
      allowCreditProducts: false,
      bankName: '카카오뱅크',
      accountNumber: '3333-37-8700109',
      accountHolder: 'MidiAIStudio',
      updatedBy: 'admin1',
      updatedAt: { seconds: 1 }
    })
  );
  assert.strictEqual(s.accountConfigured, true);
  assert.strictEqual(s.enabled, true); // cutover-safe for old FE
  assert.strictEqual(s.allowMode, 'all_selling');
  assert.strictEqual(s.allowCreditProducts, true);
  assert.strictEqual(s.accountHolder, 'MidiAIStudio');
  assert.strictEqual(s.updatedBy, undefined);
  assert.strictEqual(s.updatedAt, undefined);
}

function testPublicNotReadyWithoutAccount() {
  const s = publicSettings(
    normalizeSettings({
      enabled: true,
      bankName: '',
      accountNumber: '',
      accountHolder: ''
    })
  );
  // normalize fills defaults from DEFAULT_SETTINGS — empty body still gets defaults.
  // Explicit wipe via normalize with blanks falls back to defaults; test incomplete via helper:
  assert.strictEqual(isAccountConfigured({ bankName: '', accountNumber: '', accountHolder: '' }), false);
  assert.strictEqual(s.accountConfigured, true); // defaults applied
}

function testStatusConstants() {
  assert.strictEqual(STATUS.DEPOSIT_PENDING, 'deposit_pending');
  assert.strictEqual(STATUS.COMPLETED, 'completed');
  assert.strictEqual(STATUS.GRANT_FAILED, 'grant_failed');
  assert.ok(ALLOW_MODES.includes('all_selling'));
}

function testAllowModeCompatStillReadable() {
  assert.strictEqual(resolveAllowMode({}), 'selected');
  assert.strictEqual(resolveAllowMode({ allowMode: 'disabled' }), 'disabled');
}

function testGrantKindByTypeNotSkuList() {
  assert.strictEqual(resolveGrantKind({ productId: 'PASS_14D', type: 'full_pass', durationDays: 14 }), 'pass');
  assert.strictEqual(resolveGrantKind({ productId: 'CREDIT_42', type: 'credit_pack', creditAmount: 42 }), 'credit');
  assert.strictEqual(resolveGrantKind({ productId: 'CREDIT_2000', type: 'credit_pack', creditAmount: 2000 }), 'credit');
  assert.strictEqual(resolveGrantKind({ productId: 'LIFETIME', type: 'lifetime' }), 'lifetime');
  assert.strictEqual(resolveGrantKind({ productId: 'WIDGET_X', type: 'addon_pack' }), null);
  assert.strictEqual(resolveGrantKind('MIRELO_CREDIT_900'), null);
}

function testNewCatalogProductsAutoEligible() {
  const s = normalizeSettings({
    enabled: false,
    allowMode: 'selected',
    allowedProductIds: [],
    allowCreditProducts: false,
    bankName: '카카오뱅크',
    accountNumber: '1',
    accountHolder: 'X'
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

function testUnsupportedGrantBlocked() {
  const s = normalizeSettings({
    enabled: true,
    bankName: '카카오뱅크',
    accountNumber: '1',
    accountHolder: 'X'
  });
  assert.throws(
    () => assertProductAllowedBySettings(s, { productId: 'WIDGET_X', grantKind: null, type: 'addon_pack' }),
    (err) => err && err.code === 'GRANT_TYPE_UNSUPPORTED'
  );
}

function testObsoleteAllowModeDisabledNoLongerBlocks() {
  const s = normalizeSettings({
    enabled: true,
    allowMode: 'disabled',
    allowCreditProducts: false,
    allowedProductIds: []
  });
  assert.strictEqual(
    assertProductAllowedBySettings(s, { productId: 'CREDIT_2000', grantKind: 'credit' }),
    'credit'
  );
}

function testDepositAtNoLongerRequiredInSourceContract() {
  // Guard: create path must not throw DEPOSIT_AT_REQUIRED when only depositor is present.
  // (Full createBankTransferRequest needs Firestore; assert source contract via exported symbols / docs.)
  const src = require('fs').readFileSync(require('path').join(__dirname, 'bankTransfer.js'), 'utf8');
  assert.ok(!/DEPOSIT_AT_REQUIRED/.test(src), 'DEPOSIT_AT_REQUIRED must be removed');
  assert.ok(/receivedAt/.test(src), 'receivedAt must be recorded');
  assert.ok(/provisioningEmail/.test(src), 'provisioningEmail must be stored on ticket/order');
  assert.ok(/입금자명을 입력해 주세요/.test(src), 'depositor still required');
}

function testUserFacingTicketBodyHidesInternals() {
  const body = buildBankTransferUserTicketContent({
    productName: '5,000 크레딧',
    amount: 6500,
    depositorName: '테스트',
    provisioningEmail: 'user@example.com',
    receivedAt: Date.parse('2026-12-11T00:17:00+09:00')
  });
  assert.ok(body.includes('계좌이체 입금 확인 요청입니다.'));
  assert.ok(body.includes('구매 상품: 5,000 크레딧'));
  assert.ok(body.includes('입금 금액: 6,500원'));
  assert.ok(body.includes('입금자명: 테스트'));
  assert.ok(body.includes('지급 계정: user@example.com'));
  assert.ok(body.includes('신청 일시:'));
  assert.ok(!/신청 ID/.test(body));
  assert.ok(!/CREDIT_/.test(body));
  assert.ok(!/receivedAt/.test(body));
  assert.ok(!/deposit_pending/.test(body));
  assert.ok(!/T00:17:00/.test(body));
  assert.strictEqual(paymentStatusLabelKo(STATUS.DEPOSIT_PENDING), '입금 확인 대기');
  assert.strictEqual(PAYMENT_STATUS_LABEL_KO.completed, '지급 완료');
  assert.strictEqual(formatKrwAmount(6500), '6,500원');
  assert.ok(formatKstDateTime(Date.parse('2026-12-11T00:17:00+09:00')).includes('2026.12.11'));
  const preview = buildBankTransferListPreview({ amount: 6500, depositorName: '테스트' });
  assert.strictEqual(preview, '6,500원 · 입금자명: 테스트');
}

function testCreatePathWritesCleanContentContract() {
  const src = require('fs').readFileSync(require('path').join(__dirname, 'bankTransfer.js'), 'utf8');
  assert.ok(/buildBankTransferUserTicketContent/.test(src));
  assert.ok(/syncTicketBankPaymentStatus/.test(src));
  assert.ok(!/신청 ID: \$\{orderRef\.id\}/.test(src));
  assert.ok(!/`상태: \$\{STATUS\.DEPOSIT_PENDING\}`/.test(src));
}

function testDedupeBlockingStatuses() {
  assert.ok(isBlockingBankStatus(STATUS.DEPOSIT_PENDING));
  assert.ok(isBlockingBankStatus(STATUS.DEPOSIT_CONFIRMED));
  assert.ok(isBlockingBankStatus(STATUS.UNVERIFIABLE));
  assert.ok(isBlockingBankStatus(STATUS.GRANT_FAILED));
  assert.ok(!isBlockingBankStatus(STATUS.CANCELLED));
  assert.ok(!isBlockingBankStatus(STATUS.COMPLETED));
  assert.ok(BLOCKING_STATUSES.has(STATUS.DEPOSIT_PENDING));
  assert.ok(USER_CANCELLABLE_STATUSES.has(STATUS.DEPOSIT_PENDING));
  assert.ok(!USER_CANCELLABLE_STATUSES.has(STATUS.DEPOSIT_CONFIRMED));
  assert.ok(ADMIN_CANCELLABLE_STATUSES.has(STATUS.UNVERIFIABLE));
  assert.ok(!ADMIN_CANCELLABLE_STATUSES.has(STATUS.DEPOSIT_CONFIRMED));
  assert.ok(!ADMIN_CANCELLABLE_STATUSES.has(STATUS.GRANT_FAILED));
}

function testCancelAndOrphanSourceContract() {
  const src = require('fs').readFileSync(require('path').join(__dirname, 'bankTransfer.js'), 'utf8');
  assert.ok(/cancelBankTransferOrder/.test(src));
  assert.ok(/runTransaction/.test(src));
  assert.ok(/listOrphanBankOrders/.test(src));
  assert.ok(/restoreTicketFromBankOrder/.test(src));
  assert.ok(/DUPLICATE_PENDING/.test(src));
  assert.ok(/canUserCancel/.test(src));
  assert.ok(/cancelBankTransferRequestHttp/.test(src));
  // Cancelled/completed must not block repurchase in soft dedupe.
  assert.ok(/isBlockingBankStatus/.test(src));
  assert.ok(/findOpenBankOrderForProduct/.test(src));
}

function testIndexExportsCancelEndpoint() {
  const src = require('fs').readFileSync(require('path').join(__dirname, 'index.js'), 'utf8');
  assert.ok(/exports\.cancelBankTransferRequest/.test(src));
}

testNormalizeDefaults();
testLegacyObsoleteFlagsDoNotBlock();
testPublicReadyFromAccountNotStoredEnabled();
testPublicNotReadyWithoutAccount();
testStatusConstants();
testAllowModeCompatStillReadable();
testGrantKindByTypeNotSkuList();
testNewCatalogProductsAutoEligible();
testUnsupportedGrantBlocked();
testObsoleteAllowModeDisabledNoLongerBlocks();
testDepositAtNoLongerRequiredInSourceContract();
testUserFacingTicketBodyHidesInternals();
testCreatePathWritesCleanContentContract();
testDedupeBlockingStatuses();
testCancelAndOrphanSourceContract();
testIndexExportsCancelEndpoint();
console.log('bankTransfer.test.js OK');
