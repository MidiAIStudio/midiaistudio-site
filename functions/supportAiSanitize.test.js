'use strict';

const assert = require('assert');
const { sanitizeUserFacingText } = require('./supportAi');

function testStripsPlanEquals() {
  const out = sanitizeUserFacingText('현재 plan=trial, status=active 입니다.', 'ko');
  assert.ok(!/plan\s*=/i.test(out), out);
  assert.ok(!/status\s*=/i.test(out), out);
}

function testStripsLicenseFields() {
  const out = sanitizeUserFacingText('license_plan=lifetime license_status=active', 'ko');
  assert.ok(!/license_plan/i.test(out), out);
  assert.ok(!/license_status/i.test(out), out);
}

function testAdminClaimRedirect() {
  const out = sanitizeUserFacingText('입금 확인을 완료했습니다.', 'ko');
  assert.ok(/공식|상담사|1:1/.test(out), out);
}

function testNaturalAnswerPreserved() {
  const out = sanitizeUserFacingText('기간 이용권은 구매 페이지에서 확인할 수 있습니다.', 'ko');
  assert.ok(out.includes('구매 페이지'), out);
}

testStripsPlanEquals();
testStripsLicenseFields();
testAdminClaimRedirect();
testNaturalAnswerPreserved();
console.log('supportAiSanitize.test.js OK');
