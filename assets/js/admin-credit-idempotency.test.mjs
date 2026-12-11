import assert from 'node:assert/strict';
import { createAdminCreditRequestGuard } from './admin-credit-idempotency.js';

let n = 0;
function guard() {
  return createAdminCreditRequestGuard(() => `web_key_${++n}`);
}

const g = guard();
const same = g.logicalId('user1', 1, 10, '보상');
assert.equal(g.tryBegin(), true);
assert.equal(g.tryBegin(), false, 'second click while busy is blocked');
g.end();
assert.equal(g.tryBegin(), true);
const first = g.keyFor(same);
g.finish(same, Object.assign(new Error('Failed to fetch'), { name: 'TypeError' }));
g.end();

assert.equal(g.tryBegin(), true);
const retried = g.keyFor(same);
assert.equal(retried, first, 'network failure reuses the key');
g.finish(same, Object.assign(new Error('timed out'), { name: 'TimeoutError' }));
g.end();

assert.equal(g.keyFor(same), first, 'timeout reuses the key');
g.finish(same, null);
const fresh = g.keyFor(same);
assert.notEqual(fresh, first, 'a completed request creates a new key');

const otherAmount = g.logicalId('user1', 1, 11, '보상');
const other = g.keyFor(otherAmount);
assert.notEqual(other, fresh, 'a different amount creates a new key');
g.finish(otherAmount, { status: 500, message: 'unavailable' });
assert.equal(g.keyFor(otherAmount), other, 'HTTP 500 reuses the key');
g.finish(otherAmount, { status: 400, message: 'bad' });
assert.notEqual(g.keyFor(otherAmount), other, 'HTTP 400 does not reuse a rejected key');

const deduct = g.logicalId('user1', -1, 10, '보상');
assert.notEqual(g.keyFor(deduct), fresh, 'deduct is a different logical request');

console.log('admin-credit-idempotency.test.mjs OK');
