/**
 * One in-flight admin credit adjust, and one idempotency key per logical request.
 * A network failure keeps the key. A new amount, reason, direction, or a
 * completed request gets a new key.
 */
export function createAdminCreditRequestGuard(createKey) {
  let busy = false;
  const pending = new Map();

  function logicalId(target, sign, amount, reason) {
    return JSON.stringify([
      String(target || ''),
      sign > 0 ? 1 : -1,
      Number(amount),
      String(reason || '')
    ]);
  }

  function retryable(err) {
    if (!err) return false;
    const status = Number(err.status || 0);
    if (!status) return true;
    if (status === 408 || status === 429 || status >= 500) return true;
    const msg = `${err.name || ''} ${err.message || ''}`.toLowerCase();
    return msg.includes('timeout') || msg.includes('network') || msg.includes('failed to fetch') || msg.includes('abort');
  }

  return {
    logicalId,
    tryBegin() {
      if (busy) return false;
      busy = true;
      return true;
    },
    end() {
      busy = false;
    },
    keyFor(id) {
      const existing = pending.get(id);
      if (existing) return existing;
      const key = String(createKey() || '');
      pending.set(id, key);
      return key;
    },
    finish(id, err) {
      if (!retryable(err)) pending.delete(id);
    },
    pendingKey(id) {
      return pending.get(id) || '';
    }
  };
}
