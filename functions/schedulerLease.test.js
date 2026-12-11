'use strict';

const assert = require('assert');
const { decideSchedulerLease } = require('./schedulerLease');

const held = decideSchedulerLease(
  { owner: 'us-1', leaseUntil: 1_000_000 },
  1_000_000 - 1,
  60_000,
  'seoul-1'
);
assert.strictEqual(held.acquire, false);
assert.strictEqual(held.reason, 'held');

const expired = decideSchedulerLease(
  { owner: 'us-1', leaseUntil: 500 },
  1_000,
  60_000,
  'seoul-1'
);
assert.strictEqual(expired.acquire, true);
assert.strictEqual(expired.reason, 'expired');
assert.strictEqual(expired.owner, 'seoul-1');

const fresh = decideSchedulerLease(null, 10, 1000, 'seoul-2');
assert.strictEqual(fresh.acquire, true);
assert.strictEqual(fresh.reason, 'new');

const renew = decideSchedulerLease(
  { owner: 'seoul-2', leaseUntil: 5_000 },
  1_000,
  1000,
  'seoul-2'
);
assert.strictEqual(renew.acquire, true);
assert.strictEqual(renew.reason, 'renew');

console.log('schedulerLease: ok');
