/**
 * Login/session access metadata — Geo-IP from the request, never from
 * email / nickname / browser language.
 *
 * Writes users/{uid}.accessInfo via Admin SDK. Full IP is not persisted.
 */

const ACCESS_INFO_THROTTLE_MS = 30 * 60 * 1000;

const PRIVATE_V4 = [
  /^127\./,
  /^10\./,
  /^192\.168\./,
  /^169\.254\./,
  /^0\./,
  /^255\./
];

function inPrivateV4Range(ip) {
  const parts = ip.split('.').map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  return parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31;
}

function stripIpv4Mapped(ip) {
  const s = String(ip || '').trim().replace(/^\[|\]$/g, '');
  const mapped = s.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  return mapped ? mapped[1] : s;
}

function isPrivateIp(ip) {
  const s = stripIpv4Mapped(ip);
  if (!s) return true;
  if (s === '::1' || s === 'localhost') return true;
  if (PRIVATE_V4.some((re) => re.test(s)) || inPrivateV4Range(s)) return true;
  if (/^(fc|fd)/i.test(s)) return true; // unique local IPv6
  if (/^fe80:/i.test(s)) return true;
  return false;
}

function maskIp(ip) {
  const s = stripIpv4Mapped(ip);
  if (!s) return '';
  if (/^\d+\.\d+\.\d+\.\d+$/.test(s)) {
    const p = s.split('.');
    return `${p[0]}.${p[1]}.***.***`;
  }
  if (s.includes(':')) {
    const raw = s.split(':');
    const first = raw[0] || '';
    const second = raw[1] || '';
    if (!first) return '****:****:****:****';
    return second ? `${first}:${second}:****:****:****:****` : `${first}:****:****:****:****`;
  }
  return '';
}

function normalizeCountryCode(code) {
  const cc = String(code || '').trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(cc) || cc === 'ZZ' || cc === 'XX') return '';
  return cc;
}

function titleCity(city) {
  const s = String(city || '').trim().replace(/\+/g, ' ');
  if (!s || s === '?' || /^zz$/i.test(s)) return '';
  return s.replace(/\b\w/g, (c) => c.toUpperCase());
}

function countryNameFor(code, locale = 'ko') {
  const cc = normalizeCountryCode(code);
  if (!cc) return '';
  try {
    const loc = locale === 'en' ? 'en' : locale === 'ja' ? 'ja' : 'ko';
    const name = new Intl.DisplayNames([loc], { type: 'region' }).of(cc);
    return name && name !== cc ? name : cc;
  } catch {
    return cc;
  }
}

function parseGoogleGeoHeaders(headers = {}) {
  const h = headers || {};
  const countryCode = normalizeCountryCode(
    h['x-appengine-country'] || h['x-appengine-country'.toLowerCase()] || h['x-country-code']
  );
  const city = titleCity(h['x-appengine-city'] || h['x-appengine-region'] || '');
  return { countryCode, city };
}

function forwardedIps(value) {
  return String(value || '')
    .split(',')
    .map((p) => stripIpv4Mapped(p.trim()))
    .filter(Boolean);
}

/** Google Front End / LB hops that must not be Geo-IP'd as the user. */
function isGoogleFrontendIp(ip) {
  const s = stripIpv4Mapped(ip);
  if (!s || s.includes(':')) return false;
  return (
    /^35\.191\./.test(s) ||
    /^130\.211\./.test(s) ||
    /^35\.190\./.test(s) ||
    /^35\.186\./.test(s) ||
    /^108\.177\./.test(s)
  );
}

function isUsablePublicClientIp(ip) {
  const s = stripIpv4Mapped(ip);
  return !!(s && !isPrivateIp(s) && !isGoogleFrontendIp(s));
}

function pickClientIp(headers = {}, fallback = '') {
  const h = headers || {};
  // Prefer App Engine's client IP, then walk XFF left-to-right skipping
  // private and Google proxy hops. Never take an arbitrary XFF slot.
  const ordered = [
    h['x-appengine-user-ip'],
    ...forwardedIps(h['x-forwarded-for']),
    h['fastly-client-ip'],
    h['x-real-ip'],
    fallback
  ];
  for (const c of ordered) {
    if (isUsablePublicClientIp(c)) return stripIpv4Mapped(c);
  }
  return '';
}

function accessUpdatedAtMs(prev) {
  if (!prev || prev.updatedAt == null) return 0;
  const v = prev.updatedAt;
  if (typeof v.toMillis === 'function') return v.toMillis();
  if (typeof v.toDate === 'function') {
    const t = v.toDate().getTime();
    return Number.isFinite(t) ? t : 0;
  }
  if (typeof v.seconds === 'number') return v.seconds * 1000;
  if (typeof v._seconds === 'number') return v._seconds * 1000;
  if (typeof v === 'number') return v > 1e12 ? v : v * 1000;
  return 0;
}

function shouldSkipAccessWrite(prev, nowMs, throttleMs = ACCESS_INFO_THROTTLE_MS) {
  if (!prev || typeof prev !== 'object') return false;
  const last = accessUpdatedAtMs(prev);
  if (!last) return false;
  return nowMs - last < throttleMs;
}

function normalizeLanguage(value) {
  const s = String(value || '').trim().slice(0, 32);
  if (!/^[A-Za-z]{2,3}([-_][A-Za-z0-9]{2,8})*$/.test(s)) return '';
  return s.replace(/_/g, '-');
}

function normalizeClientType(value) {
  const s = String(value || '').trim().toLowerCase();
  if (s === 'app' || s === 'studio' || s === 'desktop') return 'app';
  return 'web';
}

function lookupGeoLite(ip) {
  if (!ip || isPrivateIp(ip)) return null;
  try {
    // Lazy load — keeps tests/header-only paths free of the DB.
    const geoip = require('geoip-lite');
    const r = geoip.lookup(ip);
    if (!r || !r.country) return null;
    return {
      countryCode: normalizeCountryCode(r.country),
      city: titleCity(r.city || r.region || '')
    };
  } catch {
    return null;
  }
}

/**
 * Country comes from Google/Firebase headers or Geo-IP of the request IP.
 * language / email / displayName must never influence country.
 */
function resolveGeo({ headers, ip, lookupGeo = lookupGeoLite }) {
  const fromHeader = parseGoogleGeoHeaders(headers);
  if (fromHeader.countryCode) {
    return { countryCode: fromHeader.countryCode, city: fromHeader.city, source: 'header' };
  }
  const looked = typeof lookupGeo === 'function' ? lookupGeo(ip) : null;
  if (looked && looked.countryCode) {
    return {
      countryCode: looked.countryCode,
      city: titleCity(looked.city || ''),
      source: 'geoip'
    };
  }
  return { countryCode: '', city: '', source: '' };
}

function buildAccessInfo({ headers, ip, language, clientType, lookupGeo }) {
  const geo = resolveGeo({ headers, ip, lookupGeo });
  const masked = ip && !isPrivateIp(ip) ? maskIp(ip) : '';
  const countryCode = geo.countryCode;
  return {
    countryCode: countryCode || '',
    countryName: countryCode ? countryNameFor(countryCode, 'ko') : '',
    city: geo.city || '',
    language: normalizeLanguage(language),
    clientType: normalizeClientType(clientType),
    lastIpMasked: masked
  };
}

function textBlank(value) {
  return !String(value || '').trim();
}

async function missingProfileFromVerifiedUser(adminNs, decoded, prevDoc) {
  const prev = prevDoc && typeof prevDoc === 'object' ? prevDoc : {};
  const patch = {};
  const tokenEmail = String((decoded && decoded.email) || '').trim();
  const tokenName = String((decoded && (decoded.name || decoded.displayName)) || '').trim();
  const tokenPhoto = String((decoded && (decoded.picture || decoded.photoURL)) || '').trim();
  if (textBlank(prev.email) && tokenEmail) patch.email = tokenEmail;
  if (textBlank(prev.displayName) && tokenName) patch.displayName = tokenName;
  if (textBlank(prev.photoURL) && tokenPhoto) patch.photoURL = tokenPhoto;

  const needAuth = (textBlank(prev.email) && !patch.email)
    || (textBlank(prev.displayName) && !patch.displayName)
    || !prev.createdAt;
  if (!needAuth || !decoded || !decoded.uid) return patch;
  if (!adminNs || typeof adminNs.auth !== 'function') return patch;

  let rec = null;
  try {
    rec = await adminNs.auth().getUser(decoded.uid);
  } catch (_) {
    rec = null;
  }
  if (!rec) return patch;
  const authEmail = String(rec.email || '').trim();
  const authName = String(rec.displayName || '').trim();
  const authPhoto = String(rec.photoURL || '').trim();
  if (textBlank(prev.email) && !patch.email && authEmail) patch.email = authEmail;
  if (textBlank(prev.displayName) && !patch.displayName && authName) patch.displayName = authName;
  if (textBlank(prev.photoURL) && !patch.photoURL && authPhoto) patch.photoURL = authPhoto;
  if (!prev.createdAt && rec.metadata && rec.metadata.creationTime && adminNs.firestore && adminNs.firestore.Timestamp) {
    const when = new Date(rec.metadata.creationTime);
    if (!Number.isNaN(when.getTime())) patch.createdAt = adminNs.firestore.Timestamp.fromDate(when);
  }
  return patch;
}

async function recordUserAccessInfo(db, adminNs, decoded, req, lookupGeo) {
  const uid = decoded && decoded.uid;
  if (!uid) {
    throw Object.assign(new Error('로그인이 필요합니다.'), { status: 401 });
  }
  const ref = db.collection('users').doc(uid);
  const snap = await ref.get();
  const prevDoc = snap.exists ? (snap.data() || {}) : {};
  const prev = prevDoc.accessInfo || null;
  const accessSkipped = shouldSkipAccessWrite(prev, Date.now());
  const profilePatch = await missingProfileFromVerifiedUser(adminNs, decoded, prevDoc);
  if (accessSkipped && !Object.keys(profilePatch).length) {
    return { updated: false, throttled: true };
  }

  const payload = { uid, ...profilePatch };
  if (!accessSkipped) {
    const ip = pickClientIp(req.headers || {}, req.ip || '');
    const body = req.body || {};
    // Clients must not supply country/IP. Ignore spoof fields if present.
    const accessInfo = buildAccessInfo({
      headers: req.headers || {},
      ip,
      language: body.language,
      clientType: body.clientType,
      lookupGeo
    });
    const prevCode = prev ? normalizeCountryCode(prev.countryCode) : '';
    if (!accessInfo.countryCode && prevCode) {
      accessInfo.countryCode = prevCode;
      accessInfo.countryName = prev.countryName || countryNameFor(prevCode);
      if (!accessInfo.city && prev.city) accessInfo.city = prev.city;
      if (!accessInfo.lastIpMasked && prev.lastIpMasked) accessInfo.lastIpMasked = prev.lastIpMasked;
    }
    payload.accessInfo = {
      ...accessInfo,
      updatedAt: adminNs.firestore.FieldValue.serverTimestamp()
    };
  }

  await ref.set(payload, { merge: true });
  return {
    updated: true,
    throttled: accessSkipped,
    profileFilled: Object.keys(profilePatch).length > 0
  };
}

module.exports = {
  ACCESS_INFO_THROTTLE_MS,
  maskIp,
  isPrivateIp,
  pickClientIp,
  isGoogleFrontendIp,
  parseGoogleGeoHeaders,
  shouldSkipAccessWrite,
  normalizeCountryCode,
  normalizeLanguage,
  normalizeClientType,
  countryNameFor,
  resolveGeo,
  buildAccessInfo,
  recordUserAccessInfo
};
