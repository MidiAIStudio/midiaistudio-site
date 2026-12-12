'use strict';

/**
 * Welcome Benefit (신규 가입 혜택) — device-once abuse prevention
 *
 * - Config: admin_config/welcome_benefit (admin HTTPS only)
 * - Device claim: signupBonusClaims/{deviceFingerprint}
 *   fingerprint = HMAC-SHA256(SIGNUP_BONUS_HMAC_SECRET, namespace+HWID) — never raw HWID,
 *   never client-supplied fingerprint
 * - Per-UID record: welcome_credit_grants/{uid} (email retry / idempotency)
 * - Active policy: grant PASS_3D (72h Full period) — not free credits.
 * - Legacy creditAmount in config is ignored for grants (kept for email templates).
 * - Website signup without HWID records pending only. The pass starts when
 *   Studio binds a verified HWID. Account history, device history, and the
 *   license write share one transaction. Existing passes are not revoked.
 * - Email failure never rolls back the pass; CF retry may email-only
 */

const creditWalletV2 = require('./creditWalletV2');
const passEntitlement = require('./passEntitlement');
const {
  normalizeHwid,
  isUsableHwid,
  deviceFingerprintFromHwid,
  getFingerprintSecret
} = require('./deviceFingerprint');
const { buildAdminBrandedEmail, normalizeBrandInput } = require('./adminEmailTemplate');
const { maskIp, pickClientIp } = require('./accessInfo');

const CONFIG_COLLECTION = 'admin_config';
const CONFIG_DOC_ID = 'welcome_benefit';
const GRANT_COLLECTION = 'welcome_credit_grants';
const CLAIM_COLLECTION = 'signupBonusClaims';
const LEDGER_TYPE = 'welcome_signup';
const LEDGER_ORIGIN = 'welcome_signup';
const PRODUCT_NAME = 'MidiAI Studio';
const WELCOME_PASS_PRODUCT_ID = 'PASS_WELCOME';
const WELCOME_PASS_DURATION_DAYS_DEFAULT = 3;
const MIN_PASS_DAYS = 1;
const MAX_PASS_DAYS = 90;
const MAX_CREDIT = 10000;

function resolvePassDurationDays(raw) {
  const n = parseNonNegInt(raw);
  if (n == null || n < MIN_PASS_DAYS) return WELCOME_PASS_DURATION_DAYS_DEFAULT;
  return Math.min(MAX_PASS_DAYS, n);
}

function passProductIdForDays(days) {
  const d = resolvePassDurationDays(days);
  if (d === 3) return 'PASS_3D';
  if (d === 7) return 'PASS_7D';
  if (d === 30) return 'PASS_30D';
  if (d === 90) return 'PASS_90D';
  return WELCOME_PASS_PRODUCT_ID;
}
const SUBJECT_MAX = 200;
const BODY_MAX = 20000;
const LARGE_AMOUNT_UI = 1000;
const ACTION_GRANTED = 'SIGNUP_BONUS_GRANTED';
const ACTION_SKIPPED = 'SIGNUP_BONUS_SKIPPED_DEVICE_ALREADY_CLAIMED';
const ACTION_SKIPPED_EXISTING_PAID = 'SIGNUP_BONUS_SKIPPED_EXISTING_PAID';

function httpError(status, code, message) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

function defaultConfig() {
  return {
    enabled: false,
    // Legacy field (unused for grants).
    creditAmount: 0,
    passProductId: passProductIdForDays(WELCOME_PASS_DURATION_DAYS_DEFAULT),
    passDurationDays: WELCOME_PASS_DURATION_DAYS_DEFAULT,
    emailEnabled: false,
    emailSubject: '',
    emailBody: '',
    configVersion: 1,
    updatedAt: null,
    updatedBy: '',
    updatedByEmail: ''
  };
}

function parseNonNegInt(value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) return null;
  return n;
}

function normalizeConfigInput(body, { bumpVersion, prevVersion } = {}) {
  const src = body && typeof body === 'object' ? body : {};
  // creditAmount is legacy (always 0 for grants). Accept missing → 0.
  let creditAmount = parseNonNegInt(src.creditAmount);
  if (creditAmount == null) creditAmount = 0;
  if (creditAmount > MAX_CREDIT) {
    throw httpError(400, 'AMOUNT_TOO_LARGE', `최대 ${MAX_CREDIT} Credits까지 설정할 수 있습니다.`);
  }
  const brand = normalizeBrandInput({
    subject: src.emailSubject,
    body: src.emailBody
  });
  const emailEnabled = !!src.emailEnabled;
  if (emailEnabled) {
    if (!brand.subject) throw httpError(400, 'SUBJECT_REQUIRED', '환영 메일 제목을 입력하세요.');
    if (!brand.body) throw httpError(400, 'BODY_REQUIRED', '환영 메일 본문을 입력하세요.');
  }
  const enabled = !!src.enabled;
  const nextVersion = bumpVersion
    ? Math.max(1, Number(prevVersion || 0) + 1)
    : Math.max(1, Number(src.configVersion || prevVersion || 1) || 1);
  const passDurationDays = resolvePassDurationDays(
    src.passDurationDays != null ? src.passDurationDays : src.days
  );
  if (parseNonNegInt(src.passDurationDays != null ? src.passDurationDays : src.days) != null) {
    const rawDays = parseNonNegInt(src.passDurationDays != null ? src.passDurationDays : src.days);
    if (rawDays < MIN_PASS_DAYS || rawDays > MAX_PASS_DAYS) {
      throw httpError(
        400,
        'PASS_DAYS_INVALID',
        `이용권 일수는 ${MIN_PASS_DAYS}~${MAX_PASS_DAYS}일 사이여야 합니다.`
      );
    }
  }
  return {
    enabled,
    creditAmount: 0,
    passProductId: passProductIdForDays(passDurationDays),
    passDurationDays,
    emailEnabled,
    emailSubject: brand.subject.slice(0, SUBJECT_MAX),
    emailBody: brand.body.slice(0, BODY_MAX),
    configVersion: nextVersion
  };
}

function publicConfig(raw) {
  const base = defaultConfig();
  const d = raw && typeof raw === 'object' ? raw : {};
  const passDurationDays = resolvePassDurationDays(
    d.passDurationDays != null ? d.passDurationDays : WELCOME_PASS_DURATION_DAYS_DEFAULT
  );
  return {
    ...base,
    enabled: !!d.enabled,
    creditAmount: 0,
    passProductId: passProductIdForDays(passDurationDays),
    passDurationDays,
    emailEnabled: !!d.emailEnabled,
    emailSubject: String(d.emailSubject || '').slice(0, SUBJECT_MAX),
    emailBody: String(d.emailBody || '').slice(0, BODY_MAX),
    configVersion: Math.max(1, Number(d.configVersion || 1) || 1),
    updatedAt: d.updatedAt || null,
    updatedBy: String(d.updatedBy || ''),
    updatedByEmail: String(d.updatedByEmail || '')
  };
}

function displayNameFallback(name, langHint) {
  const n = String(name || '').trim();
  if (n) return n;
  const hint = String(langHint || '').toLowerCase();
  if (hint.startsWith('ja')) return 'ユーザー';
  if (hint.startsWith('en')) return 'Member';
  return '회원';
}

function applyTemplate(text, vars) {
  const days = String(
    vars.days != null
      ? vars.days
      : (vars.passDurationDays != null ? vars.passDurationDays : (vars.credits != null ? vars.credits : ''))
  );
  const map = {
    name: String(vars.name || ''),
    email: String(vars.email || ''),
    days,
    pass_days: days,
    // Legacy alias: old templates using {{credits}} now show days.
    credits: days,
    product_name: String(vars.product_name || PRODUCT_NAME)
  };
  return String(text || '').replace(
    /\{\{\s*(name|email|days|pass_days|credits|product_name)\s*\}\}/gi,
    (_, key) => {
      const k = String(key || '').toLowerCase();
      return map[k] != null ? map[k] : '';
    }
  );
}

function ledgerIdForUid(uid) {
  return `welcome_${String(uid || '').trim()}`;
}

/** Paid plans must never receive signup-bonus credits via this path. */
function isPaidLicensePlan(plan) {
  const p = String(plan || '').toLowerCase().trim();
  return p === 'lifetime' || p === 'period';
}

function auditIdFor(action, uid, fingerprint) {
  const fp = String(fingerprint || '').slice(0, 24);
  return `signup_bonus_${action}_${String(uid || '').slice(0, 40)}_${fp}`.slice(0, 140);
}

async function loadConfig(db) {
  const snap = await db.collection(CONFIG_COLLECTION).doc(CONFIG_DOC_ID).get();
  return publicConfig(snap.exists ? snap.data() : null);
}

/**
 * Find sibling UIDs that already received a welcome credit (legacy UID grants
 * before device claims). Uses stored HWID equality — same physical device.
 */
function grantSortMillis(value) {
  if (!value) return 0;
  if (typeof value.toMillis === 'function') return value.toMillis();
  if (typeof value.toDate === 'function') {
    const date = value.toDate();
    return date instanceof Date ? date.getTime() : 0;
  }
  if (value instanceof Date) return value.getTime();
  if (typeof value.seconds === 'number') return value.seconds * 1000;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function grantCountsAsDeviceBenefit(data) {
  if (!data || data.skippedDeviceClaimed === true || data.skippedExistingPaid === true) return false;
  if (data.pendingDevice === true) return false;
  const amount = Number(data.amount || 0) || 0;
  return amount > 0 || data.creditGranted === true || data.passGranted === true;
}

function isPendingWelcomeGrant(data) {
  if (!data || data.pendingDevice !== true) return false;
  return !grantCountsAsDeviceBenefit(data)
    && data.skippedDeviceClaimed !== true
    && data.skippedExistingPaid !== true;
}

async function findLegacyDeviceClaimant(db, normalizedHwid, excludeUid) {
  if (!normalizedHwid) return null;
  try {
    const licSnap = await db.collection('licenses')
      .where('hwid', '==', normalizedHwid)
      .limit(25)
      .get();
    let earliest = null;
    for (const doc of licSnap.docs || []) {
      const sibUid = String(doc.id || '').trim();
      if (!sibUid || sibUid === excludeUid) continue;
      const g = await db.collection(GRANT_COLLECTION).doc(sibUid).get();
      if (!g.exists) continue;
      const data = g.data() || {};
      if (!grantCountsAsDeviceBenefit(data)) continue;
      const candidate = {
        uid: sibUid,
        amount: Number(data.amount || 0) || 0,
        grantedAt: data.grantedAt || null,
        passGranted: data.passGranted === true,
        legacy: true
      };
      if (!earliest || grantSortMillis(candidate.grantedAt) < grantSortMillis(earliest.grantedAt)) {
        earliest = candidate;
      }
    }
    return earliest;
  } catch (err) {
    console.warn('welcomeBenefit.legacyClaimScan', err && err.message);
  }
  return null;
}

async function deviceBenefitOwnerInTransaction(tx, db, normalizedHwid, excludeUid) {
  if (!normalizedHwid) return null;
  const licSnap = await tx.get(
    db.collection('licenses').where('hwid', '==', normalizedHwid).limit(25)
  );
  let earliest = null;
  for (const doc of licSnap.docs || []) {
    const sibUid = String(doc.id || '').trim();
    if (!sibUid || sibUid === excludeUid) continue;
    const grantSnap = await tx.get(db.collection(GRANT_COLLECTION).doc(sibUid));
    if (!grantSnap.exists) continue;
    const data = grantSnap.data() || {};
    if (!grantCountsAsDeviceBenefit(data)) continue;
    const candidate = {
      uid: sibUid,
      amount: Number(data.amount || 0) || 0,
      grantedAt: data.grantedAt || null,
      passGranted: data.passGranted === true,
      legacy: true
    };
    if (!earliest || grantSortMillis(candidate.grantedAt) < grantSortMillis(earliest.grantedAt)) {
      earliest = candidate;
    }
  }
  return earliest;
}

async function writeSignupBonusAudit(db, FieldValue, {
  action,
  uid,
  fingerprint,
  amount,
  claimedByUid,
  ipMasked,
  summary
}) {
  const auditRef = db.collection('adminAuditLogs').doc(auditIdFor(action, uid, fingerprint));
  try {
    const existing = await auditRef.get();
    if (existing.exists) return false;
    await auditRef.set({
      timestamp: FieldValue.serverTimestamp(),
      targetUserId: uid,
      category: 'credit',
      action,
      actorId: 'system',
      actorEmail: '',
      actorType: 'system',
      result: action === ACTION_GRANTED ? 'success' : 'skipped',
      summary: summary || action,
      after: {
        amount: Number(amount || 0) || 0,
        deviceFingerprint: String(fingerprint || ''),
        claimedByUid: String(claimedByUid || uid || ''),
        ipMasked: String(ipMasked || ''),
        source: LEDGER_ORIGIN
      }
    });
    return true;
  } catch (err) {
    console.warn('welcomeBenefit.audit', action, err && err.message);
    return false;
  }
}

/**
 * Atomic device claim + optional credit grant + per-UID grant record.
 * Server is source of truth — client cannot force a grant.
 */
async function grantWelcomeCreditOnce(db, FieldValue, {
  uid,
  email,
  displayName,
  photoURL,
  createdAt,
  config,
  deviceFingerprint,
  normalizedHwid,
  ipMasked,
  legacyClaimant,
  Timestamp: TimestampIn
}) {
  const uidKey = String(uid || '').trim();
  const fingerprint = String(deviceFingerprint || '').trim();
  if (!uidKey) throw httpError(400, 'UID_REQUIRED', 'uid required');
  if (!fingerprint) throw httpError(400, 'DEVICE_REQUIRED', 'device fingerprint required');

  const grantRef = db.collection(GRANT_COLLECTION).doc(uidKey);
  const claimRef = db.collection(CLAIM_COLLECTION).doc(fingerprint);
  const userRef = db.collection('users').doc(uidKey);
  const licRef = db.collection('licenses').doc(uidKey);
  // Policy: welcome benefit = Full pass for admin-configured days. No free credits.
  const amount = 0;
  const passDurationDays = resolvePassDurationDays(
    config && config.passDurationDays != null
      ? config.passDurationDays
      : WELCOME_PASS_DURATION_DAYS_DEFAULT
  );
  const passProductId = passProductIdForDays(passDurationDays);
  const emailEnabled = !!config.emailEnabled;
  const configVersion = Math.max(1, Number(config.configVersion || 1) || 1);
  const legacyUid = legacyClaimant && legacyClaimant.uid ? String(legacyClaimant.uid) : '';

  return db.runTransaction(async (tx) => {
    // Reads finish before any write. A completed grant only backfills a missing device claim.
    const [grantSnap, claimSnap, licSnap, userSnap] = await Promise.all([
      tx.get(grantRef),
      tx.get(claimRef),
      tx.get(licRef),
      tx.get(userRef)
    ]);
    const userPrev = userSnap.exists ? (userSnap.data() || {}) : {};
    const profilePatch = missingProfilePatch(userPrev, { email, displayName, photoURL, createdAt });

    if (grantSnap.exists && !isPendingWelcomeGrant(grantSnap.data() || {})) {
      const g = grantSnap.data() || {};
      const claimUid = claimSnap.exists ? String((claimSnap.data() || {}).uid || '') : '';
      if (grantCountsAsDeviceBenefit(g) && !claimUid) {
        tx.set(claimRef, {
          uid: uidKey,
          claimedUid: uidKey,
          claimed: true,
          deviceFingerprint: fingerprint,
          grantedAt: g.grantedAt || FieldValue.serverTimestamp(),
          amount: Number(g.amount || 0) || 0,
          passGranted: g.passGranted === true,
          source: LEDGER_ORIGIN,
          adoptedFromAccountGrant: true,
          creditSystemVersion: creditWalletV2.CREDIT_SYSTEM_VERSION
        }, { merge: true });
      }
      return {
        granted: false,
        alreadyGranted: true,
        skippedDeviceClaimed: !!g.skippedDeviceClaimed,
        skippedExistingPaid: !!g.skippedExistingPaid,
        amount: Number(g.amount || 0) || 0,
        emailEnabled: !!g.emailEnabled,
        emailSent: !!g.emailSent,
        emailSubject: String(g.emailSubject || ''),
        emailBody: String(g.emailBody || ''),
        configVersion: Number(g.configVersion || 0) || 0,
        ledgerId: String(g.ledgerId || ledgerIdForUid(uidKey)),
        balance: null,
        deviceFingerprint: fingerprint,
        claimedByUid: String(g.deviceClaimUid || claimUid || g.uid || uidKey)
      };
    }

    const inTxLegacy = await deviceBenefitOwnerInTransaction(tx, db, normalizedHwid, uidKey);
    const legacyOwnerUid = inTxLegacy && inTxLegacy.uid ? String(inTxLegacy.uid) : legacyUid;

    const licData = licSnap.exists ? (licSnap.data() || {}) : {};
    const licensePlan = String(licData.plan || '').toLowerCase();
    const existingPaid = isPaidLicensePlan(licensePlan);

    const existingClaim = claimSnap.exists ? (claimSnap.data() || {}) : null;
    const claimedByOther = !!(
      (existingClaim && existingClaim.uid && String(existingClaim.uid) !== uidKey)
      || (legacyOwnerUid && legacyOwnerUid !== uidKey)
    );

    if (claimedByOther) {
      const claimedByUid = String(
        (existingClaim && existingClaim.uid) || legacyOwnerUid || ''
      );
      // Ensure claim doc exists (adopt legacy) without granting credits.
      if (!claimSnap.exists && legacyOwnerUid) {
        tx.set(claimRef, {
          uid: legacyOwnerUid,
          claimedUid: legacyOwnerUid,
          claimed: true,
          deviceFingerprint: fingerprint,
          grantedAt: FieldValue.serverTimestamp(),
          amount: Number((legacyClaimant && legacyClaimant.amount) || 0) || 0,
          source: LEDGER_ORIGIN,
          adoptedFromLegacy: true,
          creditSystemVersion: creditWalletV2.CREDIT_SYSTEM_VERSION
        });
      }
      tx.set(grantRef, {
        uid: uidKey,
        email: String(email || ''),
        displayName: String(displayName || ''),
        amount: 0,
        creditGranted: false,
        skippedDeviceClaimed: true,
        skippedExistingPaid: false,
        deviceFingerprint: fingerprint,
        deviceClaimUid: claimedByUid,
        grantedAt: FieldValue.serverTimestamp(),
        source: LEDGER_ORIGIN,
        configVersion,
        emailEnabled,
        emailSubject: emailEnabled ? String(config.emailSubject || '').slice(0, SUBJECT_MAX) : '',
        emailBody: emailEnabled ? String(config.emailBody || '').slice(0, BODY_MAX) : '',
        emailSent: false,
        emailSentAt: null,
        emailError: '',
        ledgerId: '',
        pendingDevice: false,
        creditSystemVersion: creditWalletV2.CREDIT_SYSTEM_VERSION,
        ipMasked: String(ipMasked || '')
      });
      tx.set(userRef, {
        uid: uidKey,
        deviceFingerprint: fingerprint,
        signupBonusStatus: 'skipped_device_claimed',
        signupBonusGranted: false,
        signupBonusClaimedBy: claimedByUid,
        signupBonusCheckedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
        ...profilePatch
      }, { merge: true });

      return {
        granted: false,
        alreadyGranted: false,
        skippedDeviceClaimed: true,
        skippedExistingPaid: false,
        amount: 0,
        emailEnabled,
        emailSent: false,
        emailSubject: emailEnabled ? String(config.emailSubject || '') : '',
        emailBody: emailEnabled ? String(config.emailBody || '') : '',
        configVersion,
        ledgerId: '',
        balance: null,
        deviceFingerprint: fingerprint,
        claimedByUid
      };
    }

    // Existing Lifetime / period: claim fingerprint only — never +Credits, never touch license.
    if (existingPaid) {
      if (!claimSnap.exists) {
        tx.set(claimRef, {
          uid: uidKey,
          claimedUid: uidKey,
          claimed: true,
          email: String(email || ''),
          deviceFingerprint: fingerprint,
          grantedAt: FieldValue.serverTimestamp(),
          amount: 0,
          creditGranted: false,
          skippedExistingPaid: true,
          licensePlan,
          source: LEDGER_ORIGIN,
          configVersion,
          creditSystemVersion: creditWalletV2.CREDIT_SYSTEM_VERSION,
          ipMasked: String(ipMasked || '')
        });
      }
      tx.set(grantRef, {
        uid: uidKey,
        email: String(email || ''),
        displayName: String(displayName || ''),
        amount: 0,
        creditGranted: false,
        skippedDeviceClaimed: false,
        skippedExistingPaid: true,
        deviceFingerprint: fingerprint,
        deviceClaimUid: uidKey,
        grantedAt: FieldValue.serverTimestamp(),
        source: LEDGER_ORIGIN,
        configVersion,
        emailEnabled,
        emailSubject: emailEnabled ? String(config.emailSubject || '').slice(0, SUBJECT_MAX) : '',
        emailBody: emailEnabled ? String(config.emailBody || '').slice(0, BODY_MAX) : '',
        emailSent: false,
        emailSentAt: null,
        emailError: '',
        ledgerId: '',
        creditSystemVersion: creditWalletV2.CREDIT_SYSTEM_VERSION,
        ipMasked: String(ipMasked || ''),
        pendingDevice: false,
        licensePlan
      });
      tx.set(userRef, {
        uid: uidKey,
        deviceFingerprint: fingerprint,
        signupBonusStatus: 'skipped_existing_paid',
        signupBonusGranted: false,
        signupBonusClaimedBy: uidKey,
        signupBonusCheckedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
        ...profilePatch
      }, { merge: true });

      return {
        granted: false,
        alreadyGranted: false,
        skippedDeviceClaimed: false,
        skippedExistingPaid: true,
        amount: 0,
        emailEnabled,
        emailSent: false,
        emailSubject: emailEnabled ? String(config.emailSubject || '') : '',
        emailBody: emailEnabled ? String(config.emailBody || '') : '',
        configVersion,
        ledgerId: '',
        balance: null,
        deviceFingerprint: fingerprint,
        claimedByUid: uidKey,
        licensePlan
      };
    }

    // First claim for this device (or claim already owned by this uid):
    // grant PASS_3D Full period (replaces trial). No free credits.
    if (!TimestampIn || typeof TimestampIn.fromDate !== 'function') {
      throw httpError(500, 'TIMESTAMP_REQUIRED', 'Firestore Timestamp required for welcome pass');
    }
    const passPayload = passEntitlement.buildPassLicensePayload({
      user: { email: String(email || ''), displayName: String(displayName || '') },
      passProductId,
      durationDays: passDurationDays,
      existingLicense: licData,
      method: 'welcome_signup',
      memo: `신규 가입 ${passDurationDays}일 Full 이용권`,
      FieldValue,
      Timestamp: TimestampIn,
      extra: {
        passSource: LEDGER_ORIGIN,
        welcomePass: true
      }
    });
    tx.set(licRef, passPayload, { merge: true });

    if (!claimSnap.exists) {
      tx.set(claimRef, {
        uid: uidKey,
        claimedUid: uidKey,
        claimed: true,
        email: String(email || ''),
        deviceFingerprint: fingerprint,
        grantedAt: FieldValue.serverTimestamp(),
        amount: 0,
        creditGranted: false,
        passGranted: true,
        passProductId,
        passDurationDays,
        source: LEDGER_ORIGIN,
        configVersion,
        creditSystemVersion: creditWalletV2.CREDIT_SYSTEM_VERSION,
        ipMasked: String(ipMasked || '')
      });
    }

    tx.set(grantRef, {
      uid: uidKey,
      email: String(email || ''),
      displayName: String(displayName || ''),
      amount: 0,
      creditGranted: false,
      passGranted: true,
      pendingDevice: false,
      passProductId,
      passDurationDays,
      skippedDeviceClaimed: false,
      skippedExistingPaid: false,
      deviceFingerprint: fingerprint,
      deviceClaimUid: uidKey,
      grantedAt: FieldValue.serverTimestamp(),
      source: LEDGER_ORIGIN,
      configVersion,
      emailEnabled,
      emailSubject: emailEnabled ? String(config.emailSubject || '').slice(0, SUBJECT_MAX) : '',
      emailBody: emailEnabled ? String(config.emailBody || '').slice(0, BODY_MAX) : '',
      emailSent: false,
      emailSentAt: null,
      emailError: '',
      ledgerId: '',
      creditSystemVersion: creditWalletV2.CREDIT_SYSTEM_VERSION,
      ipMasked: String(ipMasked || '')
    });

    tx.set(userRef, {
      uid: uidKey,
      deviceFingerprint: fingerprint,
      signupBonusStatus: 'granted_pass',
      signupBonusGranted: true,
      signupBonusPassProductId: passProductId,
      signupBonusPassDays: passDurationDays,
      signupBonusClaimedBy: uidKey,
      signupBonusCheckedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
      ...profilePatch
    }, { merge: true });

    return {
      granted: true,
      alreadyGranted: false,
      skippedDeviceClaimed: false,
      skippedExistingPaid: false,
      amount: 0,
      passGranted: true,
      passProductId,
      passDurationDays,
      emailEnabled,
      emailSent: false,
      emailSubject: emailEnabled ? String(config.emailSubject || '') : '',
      emailBody: emailEnabled ? String(config.emailBody || '') : '',
      configVersion,
      ledgerId: '',
      balance: null,
      deviceFingerprint: fingerprint,
      claimedByUid: uidKey
    };
  });
}

async function claimWelcomeEmailSend(db, FieldValue, uid, nowMs = Date.now()) {
  const grantRef = db.collection(GRANT_COLLECTION).doc(String(uid || ''));
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(grantRef);
    if (!snap.exists) return { ok: false, reason: 'missing' };
    const row = snap.data() || {};
    if (row.emailSent === true) return { ok: false, reason: 'sent' };
    const until = Number(row.emailClaimUntil) || 0;
    if (until > nowMs) return { ok: false, reason: 'claimed' };
    tx.set(grantRef, {
      emailClaimUntil: nowMs + 120000,
      emailClaimAt: FieldValue.serverTimestamp()
    }, { merge: true });
    return { ok: true };
  });
}

async function markEmailResult(db, FieldValue, uid, { ok, error }) {
  const grantRef = db.collection(GRANT_COLLECTION).doc(uid);
  if (ok) {
    await grantRef.set({
      emailSent: true,
      emailSentAt: FieldValue.serverTimestamp(),
      emailError: '',
      emailClaimUntil: 0
    }, { merge: true });
    return;
  }
  await grantRef.set({
    emailSent: false,
    emailClaimUntil: 0,
    emailError: String(error || 'SEND_FAILED').slice(0, 300)
  }, { merge: true });
}

async function sendWelcomeEmail({
  sendMail,
  to,
  subjectTemplate,
  bodyTemplate,
  name,
  email,
  days,
  credits
}) {
  if (typeof sendMail !== 'function') {
    throw httpError(503, 'MAIL_NOT_CONFIGURED', '메일 발송 설정이 완료되지 않았습니다.');
  }
  const dayCount = resolvePassDurationDays(
    days != null ? days : (credits != null ? credits : WELCOME_PASS_DURATION_DAYS_DEFAULT)
  );
  const vars = {
    name: displayNameFallback(name),
    email: String(email || to || ''),
    days: dayCount,
    passDurationDays: dayCount,
    credits: dayCount,
    product_name: PRODUCT_NAME
  };
  const subject = applyTemplate(subjectTemplate, vars).slice(0, SUBJECT_MAX);
  const body = applyTemplate(bodyTemplate, vars).slice(0, BODY_MAX);
  if (!subject || !body) {
    throw httpError(400, 'EMAIL_TEMPLATE_EMPTY', '메일 제목/본문이 비어 있습니다.');
  }
  const rendered = buildAdminBrandedEmail({ subject, body });
  await sendMail({
    to,
    subject: rendered.subject || subject,
    text: rendered.text || body,
    html: rendered.html
  });
  return { subject, body };
}

async function resolveRecipientEmail(admin, uid, fallbackEmail) {
  const direct = String(fallbackEmail || '').trim();
  if (direct.includes('@')) return direct;
  try {
    const rec = await admin.auth().getUser(uid);
    const authEmail = String(rec.email || '').trim();
    if (authEmail.includes('@')) return authEmail;
  } catch (_) { /* ignore */ }
  return '';
}

function blankProfileText(value) {
  return !String(value || '').trim();
}

function missingProfilePatch(prev, profile) {
  const before = prev && typeof prev === 'object' ? prev : {};
  const patch = {};
  const email = String((profile && profile.email) || '').trim();
  const displayName = String((profile && profile.displayName) || '').trim();
  const photoURL = String((profile && profile.photoURL) || '').trim();
  if (email && blankProfileText(before.email)) patch.email = email;
  if (displayName && blankProfileText(before.displayName)) patch.displayName = displayName;
  if (photoURL && blankProfileText(before.photoURL)) patch.photoURL = photoURL;
  if (!before.createdAt && profile && profile.createdAt) patch.createdAt = profile.createdAt;
  return patch;
}

function authProfileFallback(admin, user) {
  const raw = user && user.metadata && user.metadata.creationTime;
  let createdAt = null;
  if (raw) {
    const when = new Date(raw);
    if (!Number.isNaN(when.getTime())) {
      try { createdAt = admin.firestore.Timestamp.fromDate(when); } catch (_) { createdAt = null; }
    }
  }
  return {
    email: user && user.email,
    displayName: user && (user.displayName || user.name),
    photoURL: user && (user.photoURL || user.photoUrl),
    createdAt
  };
}

async function resolveUserProfile(db, admin, uid, fallback = {}) {
  let email = String((fallback && fallback.email) || '').trim();
  let displayName = String((fallback && (fallback.displayName || fallback.name)) || '').trim();
  let photoURL = String((fallback && (fallback.photoURL || fallback.photoUrl)) || '').trim();
  let createdAt = (fallback && fallback.createdAt) || null;
  let hasCreatedAt = false;
  try {
    const userSnap = await db.collection('users').doc(uid).get();
    if (userSnap.exists) {
      const d = userSnap.data() || {};
      if (!email) email = String(d.email || '').trim();
      if (!displayName) displayName = String(d.displayName || d.name || '').trim();
      if (!photoURL) photoURL = String(d.photoURL || '').trim();
      if (d.createdAt) {
        hasCreatedAt = true;
        createdAt = null;
      }
    }
  } catch (_) { /* optional */ }
  if (!email || !displayName || !photoURL || !hasCreatedAt) {
    try {
      const rec = await admin.auth().getUser(uid);
      if (!email) email = String(rec.email || '').trim();
      if (!displayName) displayName = String(rec.displayName || '').trim();
      if (!photoURL) photoURL = String(rec.photoURL || '').trim();
      if (!hasCreatedAt && !createdAt && rec.metadata && rec.metadata.creationTime) {
        const when = new Date(rec.metadata.creationTime);
        if (!Number.isNaN(when.getTime())) createdAt = admin.firestore.Timestamp.fromDate(when);
      }
    } catch (_) { /* optional */ }
  }
  return { email, displayName, photoURL, createdAt };
}

async function mergeMissingUserProfile(db, uid, profile) {
  const ref = db.collection('users').doc(uid);
  const snap = await ref.get();
  const prev = snap.exists ? (snap.data() || {}) : {};
  const patch = missingProfilePatch(prev, profile);
  if (!Object.keys(patch).length) return false;
  if (!prev.uid) patch.uid = uid;
  await ref.set(patch, { merge: true });
  return true;
}

async function recordWelcomePending(db, FieldValue, {
  uid,
  email,
  displayName,
  photoURL,
  createdAt,
  config
}) {
  const uidKey = String(uid || '').trim();
  const grantRef = db.collection(GRANT_COLLECTION).doc(uidKey);
  const userRef = db.collection('users').doc(uidKey);
  const configVersion = Math.max(1, Number(config && config.configVersion || 1) || 1);
  return db.runTransaction(async (tx) => {
    const [grantSnap, userSnap] = await Promise.all([tx.get(grantRef), tx.get(userRef)]);
    const prev = grantSnap.exists ? (grantSnap.data() || {}) : null;
    if (prev && !isPendingWelcomeGrant(prev)) {
      return {
        pending: false,
        alreadyGranted: true,
        granted: false,
        skippedDeviceClaimed: !!prev.skippedDeviceClaimed
      };
    }
    if (prev && isPendingWelcomeGrant(prev)) {
      return { pending: true, alreadyGranted: false, granted: false };
    }
    const userPrev = userSnap.exists ? (userSnap.data() || {}) : {};
    const profilePatch = missingProfilePatch(userPrev, { email, displayName, photoURL, createdAt });
    tx.set(grantRef, {
      uid: uidKey,
      email: String(email || ''),
      displayName: String(displayName || ''),
      pendingDevice: true,
      passGranted: false,
      creditGranted: false,
      skippedDeviceClaimed: false,
      skippedExistingPaid: false,
      amount: 0,
      source: LEDGER_ORIGIN,
      configVersion,
      pendingAt: FieldValue.serverTimestamp()
    });
    tx.set(userRef, {
      uid: uidKey,
      signupBonusStatus: 'pending_device',
      signupBonusGranted: false,
      updatedAt: FieldValue.serverTimestamp(),
      ...profilePatch
    }, { merge: true });
    return { pending: true, alreadyGranted: false, granted: false };
  });
}

/**
 * Auth onCreate — without a verified HWID the welcome pass stays pending.
 * Studio's first successful HWID bind decides the grant.
 */
async function processWelcomeForAuthUser(db, admin, user, { sendMail } = {}) {
  const uid = String((user && user.uid) || '').trim();
  if (!uid) return { ok: false, code: 'UID_REQUIRED' };

  try {
    const licSnap = await db.collection('licenses').doc(uid).get();
    const hwid = licSnap.exists ? String((licSnap.data() || {}).hwid || '') : '';
    if (isUsableHwid(hwid)) {
      return processWelcomeForDevice(db, admin, {
        uid,
        hwid,
        ...authProfileFallback(admin, user),
        sendMail
      });
    }
  } catch (_) { /* fall through to account grant */ }

  return processWelcomeForDevice(db, admin, {
    uid,
    accountGrant: true,
    ...authProfileFallback(admin, user),
    sendMail
  });
}

/**
 * Authoritative grant path — requires usable HWID from app identity logic.
 */
async function processWelcomeForDevice(db, admin, {
  uid,
  hwid,
  email: emailIn,
  displayName: nameIn,
  photoURL: photoIn,
  createdAt: createdIn,
  sendMail,
  ipMasked,
  req,
  accountGrant
} = {}) {
  const uidKey = String(uid || '').trim();
  if (!uidKey) return { ok: false, code: 'UID_REQUIRED' };

  const FieldValue = admin.firestore.FieldValue;
  const Timestamp = admin.firestore.Timestamp;
  const accountOnly = !!accountGrant && !isUsableHwid(hwid);
  const normalized = accountOnly ? '' : normalizeHwid(hwid);
  const fingerprint = accountOnly
    ? `acct:${uidKey}`
    : deviceFingerprintFromHwid(normalized);
  if (!fingerprint) {
    if (isUsableHwid(normalized) && !getFingerprintSecret()) {
      return { ok: true, skipped: true, reason: 'hmac_secret_missing', uid: uidKey };
    }
    return { ok: true, skipped: true, reason: 'invalid_hwid', uid: uidKey };
  }

  const config = await loadConfig(db);
  if (!config.enabled) {
    return { ok: true, skipped: true, reason: 'disabled', uid: uidKey, deviceFingerprint: fingerprint };
  }

  const profile = await resolveUserProfile(db, admin, uidKey, {
    email: emailIn,
    displayName: nameIn,
    photoURL: photoIn,
    createdAt: createdIn
  });
  const email = profile.email;
  const displayName = profile.displayName;
  await mergeMissingUserProfile(db, uidKey, profile);
  const masked = String(ipMasked || (req ? maskIp(pickClientIp(req.headers || {}, req.ip || '')) : '') || '');

  if (accountOnly) {
    const pending = await recordWelcomePending(db, FieldValue, {
      uid: uidKey,
      email,
      displayName,
      photoURL: profile.photoURL,
      createdAt: profile.createdAt,
      config
    });
    return {
      ok: true,
      pending: !!pending.pending,
      granted: false,
      alreadyGranted: !!pending.alreadyGranted,
      skippedDeviceClaimed: !!pending.skippedDeviceClaimed,
      amount: 0,
      uid: uidKey,
      deviceFingerprint: ''
    };
  }

  const legacyClaimant = accountOnly
    ? null
    : await findLegacyDeviceClaimant(db, normalized, uidKey);

  const grant = await grantWelcomeCreditOnce(db, FieldValue, {
    uid: uidKey,
    email,
    displayName,
    photoURL: profile.photoURL,
    createdAt: profile.createdAt,
    config,
    deviceFingerprint: fingerprint,
    normalizedHwid: normalized,
    ipMasked: masked,
    legacyClaimant,
    Timestamp
  });

  if (grant.granted) {
    await writeSignupBonusAudit(db, FieldValue, {
      action: ACTION_GRANTED,
      uid: uidKey,
      fingerprint,
      amount: grant.amount,
      claimedByUid: uidKey,
      ipMasked: masked,
      summary: accountOnly
        ? `신규 가입 혜택 ${grant.passDurationDays || 0}일 Full (account)`
        : `신규 가입 혜택 ${grant.passDurationDays || 0}일 Full (device)`
    });
  } else if (grant.skippedDeviceClaimed) {
    await writeSignupBonusAudit(db, FieldValue, {
      action: ACTION_SKIPPED,
      uid: uidKey,
      fingerprint,
      amount: 0,
      claimedByUid: grant.claimedByUid,
      ipMasked: masked,
      summary: `동일 기기 보너스 이미 지급됨 (claimedBy=${grant.claimedByUid || '-'})`
    });
  } else if (grant.skippedExistingPaid) {
    await writeSignupBonusAudit(db, FieldValue, {
      action: ACTION_SKIPPED_EXISTING_PAID,
      uid: uidKey,
      fingerprint,
      amount: 0,
      claimedByUid: grant.claimedByUid || uidKey,
      ipMasked: masked,
      summary: `기존 유료 라이선스(${grant.licensePlan || 'paid'}) — claim만, Credits +0`
    });
  }

  if (!grant.emailEnabled) {
    return {
      ok: true,
      granted: grant.granted,
      alreadyGranted: grant.alreadyGranted,
      skippedDeviceClaimed: !!grant.skippedDeviceClaimed,
      skippedExistingPaid: !!grant.skippedExistingPaid,
      amount: grant.amount,
      passGranted: !!grant.passGranted,
      passProductId: grant.passProductId || '',
      passDurationDays: grant.passDurationDays || 0,
      emailSkipped: true,
      uid: uidKey,
      balance: grant.balance,
      deviceFingerprint: fingerprint,
      claimedByUid: grant.claimedByUid
    };
  }

  // Skipped device claim: still allow welcome email with 0 credits if configured.
  const to = await resolveRecipientEmail(admin, uidKey, email);
  if (!to) {
    await markEmailResult(db, FieldValue, uidKey, { ok: false, error: 'NO_EMAIL' });
    return {
      ok: true,
      granted: grant.granted,
      skippedDeviceClaimed: !!grant.skippedDeviceClaimed,
      amount: grant.amount,
      emailSent: false,
      code: 'NO_EMAIL',
      uid: uidKey,
      balance: grant.balance,
      deviceFingerprint: fingerprint
    };
  }

  const emailClaim = await claimWelcomeEmailSend(db, FieldValue, uidKey);
  if (!emailClaim.ok) {
    return {
      ok: true,
      granted: grant.granted,
      alreadyGranted: grant.alreadyGranted || emailClaim.reason === 'sent',
      skippedDeviceClaimed: !!grant.skippedDeviceClaimed,
      amount: grant.amount,
      emailSent: emailClaim.reason === 'sent',
      emailSkipped: emailClaim.reason === 'claimed',
      uid: uidKey,
      balance: grant.balance,
      deviceFingerprint: fingerprint,
      claimedByUid: grant.claimedByUid
    };
  }
  try {
    await sendWelcomeEmail({
      sendMail,
      to,
      subjectTemplate: grant.emailSubject || config.emailSubject,
      bodyTemplate: grant.emailBody || config.emailBody,
      name: displayName,
      email: to,
      days: Number(grant.passDurationDays || config.passDurationDays || WELCOME_PASS_DURATION_DAYS_DEFAULT)
        || WELCOME_PASS_DURATION_DAYS_DEFAULT
    });
    await markEmailResult(db, FieldValue, uidKey, { ok: true });
    return {
      ok: true,
      granted: grant.granted,
      alreadyGranted: grant.alreadyGranted,
      skippedDeviceClaimed: !!grant.skippedDeviceClaimed,
      amount: grant.amount,
      passGranted: !!grant.passGranted,
      passProductId: grant.passProductId || '',
      passDurationDays: grant.passDurationDays || 0,
      emailSent: true,
      uid: uidKey,
      balance: grant.balance,
      deviceFingerprint: fingerprint,
      claimedByUid: grant.claimedByUid
    };
  } catch (err) {
    const code = err.code || 'SEND_FAILED';
    await markEmailResult(db, FieldValue, uidKey, { ok: false, error: code });
    console.warn('welcomeBenefit.email', { uid: uidKey, code, message: err.message });
    return {
      ok: true,
      granted: grant.granted,
      alreadyGranted: grant.alreadyGranted,
      skippedDeviceClaimed: !!grant.skippedDeviceClaimed,
      amount: grant.amount,
      passGranted: !!grant.passGranted,
      passProductId: grant.passProductId || '',
      passDurationDays: grant.passDurationDays || 0,
      emailSent: false,
      code,
      uid: uidKey,
      balance: grant.balance,
      deviceFingerprint: fingerprint,
      claimedByUid: grant.claimedByUid
    };
  }
}

/**
 * Firestore licenses/{uid} HWID first-bind → attempt device-once welcome grant.
 */
async function processWelcomeOnLicenseHwidWrite(db, admin, {
  uid,
  beforeData,
  afterData,
  sendMail
} = {}) {
  const uidKey = String(uid || '').trim();
  if (!uidKey || !afterData) return { ok: true, skipped: true, reason: 'missing' };
  const beforeHwid = normalizeHwid(beforeData && beforeData.hwid);
  const afterHwid = normalizeHwid(afterData.hwid);
  if (!isUsableHwid(afterHwid)) return { ok: true, skipped: true, reason: 'no_hwid' };
  // Only act when HWID newly appears or changes from empty.
  if (beforeHwid && beforeHwid === afterHwid) {
    return { ok: true, skipped: true, reason: 'unchanged' };
  }
  if (beforeHwid && beforeHwid !== afterHwid) {
    // HWID change after reset — still try (uid grant doc blocks re-credit).
  }
  return processWelcomeForDevice(db, admin, {
    uid: uidKey,
    hwid: afterHwid,
    sendMail
  });
}

function createHandlers({ db, admin, cors, requireAdmin, requireUser, sendMail }) {
  const FieldValue = admin.firestore.FieldValue;
  const mailFn = typeof sendMail === 'function' ? sendMail : null;

  async function getWelcomeBenefitConfig(req, res) {
    if (cors(req, res)) return;
    if (req.method !== 'POST') return res.status(405).json({ ok: false, message: 'POST only' });
    try {
      await requireAdmin(req);
      const config = await loadConfig(db);
      return res.json({
        ok: true,
        config,
        limits: {
          maxCredit: MAX_CREDIT,
          largeAmountConfirm: LARGE_AMOUNT_UI,
          minPassDays: MIN_PASS_DAYS,
          maxPassDays: MAX_PASS_DAYS,
          defaultPassDays: WELCOME_PASS_DURATION_DAYS_DEFAULT
        },
        policy: {
          oncePer: 'device',
          claimCollection: CLAIM_COLLECTION,
          storesRawHwid: false
        }
      });
    } catch (err) {
      return res.status(err.status || 500).json({
        ok: false,
        code: err.code || 'CONFIG_READ_FAILED',
        message: err.message || '설정을 불러오지 못했습니다.'
      });
    }
  }

  async function saveWelcomeBenefitConfig(req, res) {
    if (cors(req, res)) return;
    if (req.method !== 'POST') return res.status(405).json({ ok: false, message: 'POST only' });
    try {
      const adminUser = await requireAdmin(req);
      const prevSnap = await db.collection(CONFIG_COLLECTION).doc(CONFIG_DOC_ID).get();
      const prev = publicConfig(prevSnap.exists ? prevSnap.data() : null);
      const normalized = normalizeConfigInput(req.body || {}, {
        bumpVersion: true,
        prevVersion: prevSnap.exists ? prev.configVersion : 0
      });
      const payload = {
        ...normalized,
        updatedAt: FieldValue.serverTimestamp(),
        updatedBy: adminUser.uid,
        updatedByEmail: String(adminUser.email || '')
      };
      await db.collection(CONFIG_COLLECTION).doc(CONFIG_DOC_ID).set(payload, { merge: true });
      try {
        await db.collection('adminAuditLogs').add({
          timestamp: FieldValue.serverTimestamp(),
          targetUserId: '',
          category: 'ops',
          action: 'WELCOME_BENEFIT_CONFIG',
          actorId: adminUser.uid,
          actorEmail: String(adminUser.email || ''),
          actorType: 'admin',
          result: 'success',
          summary: `welcome benefit v${normalized.configVersion} enabled=${normalized.enabled} passDays=${normalized.passDurationDays} email=${normalized.emailEnabled} oncePer=device`,
          after: {
            enabled: normalized.enabled,
            passDurationDays: normalized.passDurationDays,
            passProductId: normalized.passProductId,
            emailEnabled: normalized.emailEnabled,
            configVersion: normalized.configVersion,
            oncePer: 'device'
          }
        });
      } catch (auditErr) {
        console.warn('welcomeBenefit.audit', auditErr && auditErr.message);
      }
      return res.json({ ok: true, config: publicConfig({ ...payload, updatedAt: new Date().toISOString() }) });
    } catch (err) {
      return res.status(err.status || 500).json({
        ok: false,
        code: err.code || 'CONFIG_SAVE_FAILED',
        message: err.message || '설정을 저장하지 못했습니다.'
      });
    }
  }

  async function previewWelcomeBenefitEmail(req, res) {
    if (cors(req, res)) return;
    if (req.method !== 'POST') return res.status(405).json({ ok: false, message: 'POST only' });
    try {
      await requireAdmin(req);
      const body = req.body || {};
      const name = displayNameFallback(body.name);
      const email = String(body.email || 'user@example.com');
      const days = resolvePassDurationDays(
        body.days != null
          ? body.days
          : (body.passDurationDays != null
            ? body.passDurationDays
            : (body.credits != null ? body.credits : body.creditAmount))
      );
      const vars = {
        name,
        email,
        days,
        passDurationDays: days,
        credits: days,
        product_name: PRODUCT_NAME
      };
      const subject = applyTemplate(body.emailSubject || body.subject || '', vars);
      const textBody = applyTemplate(body.emailBody || body.body || '', vars);
      const rendered = buildAdminBrandedEmail({ subject, body: textBody });
      return res.json({
        ok: true,
        subject: rendered.subject || subject,
        text: rendered.text || textBody,
        html: rendered.html || '',
        vars
      });
    } catch (err) {
      return res.status(err.status || 500).json({
        ok: false,
        code: err.code || 'PREVIEW_FAILED',
        message: err.message || '미리보기에 실패했습니다.'
      });
    }
  }

  /**
   * Authenticated claim — auth UID must equal target UID.
   * Uses server-bound licenses/{uid}.hwid only (ignores/rejects client fingerprint).
   */
  async function claimSignupBonus(req, res) {
    if (cors(req, res)) return;
    if (req.method !== 'POST') return res.status(405).json({ ok: false, message: 'POST only' });
    try {
      if (typeof requireUser !== 'function') {
        throw httpError(500, 'AUTH_NOT_CONFIGURED', 'requireUser missing');
      }
      const user = await requireUser(req);
      const body = req.body && typeof req.body === 'object' ? req.body : {};

      // Clients must never supply or forge the claim document id.
      if (
        body.deviceFingerprint != null
        || body.fingerprint != null
        || body.signupBonusFingerprint != null
      ) {
        return res.status(400).json({
          ok: false,
          code: 'FORGED_FINGERPRINT',
          message: 'device fingerprint는 클라이언트가 지정할 수 없습니다.'
        });
      }

      const targetUid = String(body.uid != null ? body.uid : user.uid).trim();
      if (!targetUid || targetUid !== String(user.uid)) {
        return res.status(403).json({
          ok: false,
          code: 'UID_MISMATCH',
          message: '인증된 UID와 대상 UID가 일치해야 합니다.'
        });
      }

      const licSnap = await db.collection('licenses').doc(user.uid).get();
      const boundHwid = normalizeHwid(licSnap.exists ? (licSnap.data() || {}).hwid : '');
      if (!isUsableHwid(boundHwid)) {
        return res.status(400).json({
          ok: false,
          code: 'HWID_NOT_BOUND',
          message: '서버에 바인딩된 기기 HWID가 없습니다.'
        });
      }

      const clientHwid = String(body.hwid || body.deviceId || body.deviceHwid || '').trim();
      if (clientHwid && normalizeHwid(clientHwid) !== boundHwid) {
        return res.status(403).json({
          ok: false,
          code: 'HWID_MISMATCH',
          message: '요청 HWID가 서버 바인딩 기기와 일치하지 않습니다.'
        });
      }

      const out = await processWelcomeForDevice(db, admin, {
        uid: user.uid,
        hwid: boundHwid,
        sendMail: mailFn || undefined,
        req
      });
      return res.json({
        ok: true,
        granted: !!out.granted,
        alreadyGranted: !!out.alreadyGranted,
        skippedDeviceClaimed: !!out.skippedDeviceClaimed,
        skippedExistingPaid: !!out.skippedExistingPaid,
        skipped: !!out.skipped,
        reason: out.reason || '',
        amount: Number(out.amount || 0) || 0,
        deviceFingerprint: out.deviceFingerprint || '',
        claimedByUid: out.claimedByUid || '',
        balance: out.balance
      });
    } catch (err) {
      return res.status(err.status || 500).json({
        ok: false,
        code: err.code || 'CLAIM_FAILED',
        message: err.message || '가입 보너스 처리에 실패했습니다.'
      });
    }
  }

  return {
    getWelcomeBenefitConfig,
    saveWelcomeBenefitConfig,
    previewWelcomeBenefitEmail,
    claimSignupBonus
  };
}

module.exports = {
  CONFIG_COLLECTION,
  CONFIG_DOC_ID,
  GRANT_COLLECTION,
  CLAIM_COLLECTION,
  LEDGER_TYPE,
  LEDGER_ORIGIN,
  WELCOME_PASS_PRODUCT_ID,
  WELCOME_PASS_DURATION_DAYS_DEFAULT,
  WELCOME_PASS_DURATION_DAYS: WELCOME_PASS_DURATION_DAYS_DEFAULT,
  MIN_PASS_DAYS,
  MAX_PASS_DAYS,
  resolvePassDurationDays,
  passProductIdForDays,
  MAX_CREDIT,
  LARGE_AMOUNT_UI,
  PRODUCT_NAME,
  ACTION_GRANTED,
  ACTION_SKIPPED,
  ACTION_SKIPPED_EXISTING_PAID,
  defaultConfig,
  publicConfig,
  normalizeConfigInput,
  applyTemplate,
  displayNameFallback,
  ledgerIdForUid,
  isPaidLicensePlan,
  loadConfig,
  grantWelcomeCreditOnce,
  markEmailResult,
  sendWelcomeEmail,
  processWelcomeForAuthUser,
  processWelcomeForDevice,
  processWelcomeOnLicenseHwidWrite,
  findLegacyDeviceClaimant,
  createHandlers
};
