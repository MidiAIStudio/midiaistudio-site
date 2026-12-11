import { reuseCreditBalanceFlight, signinCreditRefreshAction } from './credit-balance-flight.js';

const uid = 'user-a';
const now = 10_000;

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

assert(reuseCreditBalanceFlight({ uid }, uid) === true, 'same uid shares the in-flight read');
assert(reuseCreditBalanceFlight({ uid: 'user-b' }, uid) === false, 'another account does not share');
assert(reuseCreditBalanceFlight(null, uid) === false, 'no flight starts a read');

assert(signinCreditRefreshAction({
  reason: 'signin', flightUid: uid, uid, fetchedAt: 0, now, balance: null
}) === 'join', 'signin waits for the license read already in flight');

assert(signinCreditRefreshAction({
  reason: 'signin', flightUid: '', uid, fetchedAt: now - 1000, now, balance: 12
}) === 'recent', 'signin skips a balance that just arrived');

assert(signinCreditRefreshAction({
  reason: 'signin', flightUid: '', uid, fetchedAt: now - 5000, now, balance: 12
}) === 'fetch', 'signin fetches again after the recent window');

assert(signinCreditRefreshAction({
  reason: 'license', flightUid: uid, uid, fetchedAt: now, now, balance: 12
}) === 'fetch', 'license refresh is not treated as the duplicate signin call');

assert(signinCreditRefreshAction({
  reason: 'signin', flightUid: '', uid, fetchedAt: now - 1000, now, balance: null
}) === 'fetch', 'a recent empty balance still fetches');

console.log('credit-balance-flight: ok');
