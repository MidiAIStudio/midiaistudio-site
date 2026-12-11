'use strict';

/**
 * Shared run lease for a scheduled job. A second region or a retry
 * during the lease does not start the same business pass.
 * An expired lease can be taken so a crashed run is recovered
 * on the next schedule tick.
 */
function decideSchedulerLease(existing, nowMs, leaseMs, owner) {
  const now = Number(nowMs);
  const lease = Number(leaseMs);
  const nextOwner = String(owner || '').trim();
  if (!nextOwner || !Number.isFinite(now) || !Number.isFinite(lease) || lease <= 0) {
    return { acquire: false, reason: 'invalid' };
  }
  const row = existing && typeof existing === 'object' ? existing : null;
  const until = Number(row && row.leaseUntil) || 0;
  const holder = String((row && row.owner) || '');
  if (until > now && holder && holder !== nextOwner) {
    return { acquire: false, reason: 'held', owner: holder, leaseUntil: until };
  }
  return {
    acquire: true,
    reason: !row ? 'new' : (until > now ? 'renew' : 'expired'),
    owner: nextOwner,
    leaseUntil: now + lease
  };
}

async function acquireSchedulerLease(db, FieldValue, name, owner, nowMs, leaseMs) {
  const ref = db.collection('schedulerLeases').doc(String(name || 'scheduler'));
  const decisionInput = { owner, nowMs, leaseMs };
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const decision = decideSchedulerLease(
      snap.exists ? (snap.data() || {}) : null,
      decisionInput.nowMs,
      decisionInput.leaseMs,
      decisionInput.owner
    );
    if (!decision.acquire) return decision;
    tx.set(ref, {
      name: String(name || ''),
      owner: decision.owner,
      leaseUntil: decision.leaseUntil,
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    return decision;
  });
}

module.exports = {
  decideSchedulerLease,
  acquireSchedulerLease
};
