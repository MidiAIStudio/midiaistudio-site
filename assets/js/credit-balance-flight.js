// Same-user balance reads share one in-flight request.
// A newer snapshot may still replace the result; this only avoids a second call.

export function reuseCreditBalanceFlight(flight, uid) {
  return !!(flight && flight.uid && flight.uid === uid);
}

export function signinCreditRefreshAction({ reason, flightUid, uid, fetchedAt, now, balance } = {}) {
  if (reason !== 'signin') return 'fetch';
  if (flightUid && flightUid === uid) return 'join';
  const age = Number(now) - Number(fetchedAt);
  if (fetchedAt && age >= 0 && age < 4000 && balance != null) return 'recent';
  return 'fetch';
}
