const ACCOUNT_RE = /^[A-Za-z0-9_-]{6,128}$/;

export function normalizeStudioAccount(value) {
  const account = String(value || '').trim();
  return ACCOUNT_RE.test(account) ? account : '';
}

export function readStudioAccount(search) {
  const params = search instanceof URLSearchParams
    ? search
    : new URLSearchParams(String(search || ''));
  return normalizeStudioAccount(params.get('account'));
}

export function studioAccountGate(expectedUid, currentUid) {
  const expected = normalizeStudioAccount(expectedUid);
  if (!expected) return { required: false, ok: true, reason: '' };
  const current = String(currentUid || '').trim();
  if (!current) return { required: true, ok: false, reason: 'login' };
  if (current !== expected) return { required: true, ok: false, reason: 'mismatch' };
  return { required: true, ok: true, reason: '' };
}

export function studioAccountMessage(reason, lang) {
  const code = lang === 'en' || lang === 'ja' ? lang : 'ko';
  if (reason === 'login') {
    if (code === 'en') return 'Sign in with the same Google account used in MidiAI Studio.';
    if (code === 'ja') return 'MidiAI Studioと同じGoogleアカウントでログインしてください。';
    return 'MidiAI Studio와 같은 Google 계정으로 로그인해 주세요.';
  }
  if (reason === 'mismatch') {
    if (code === 'en') return 'This browser is signed in with a different account. Switch to the Studio account before paying.';
    if (code === 'ja') return 'ブラウザのログインアカウントがStudioと異なります。Studioと同じアカウントに切り替えてから決済してください。';
    return '홈페이지 로그인 계정이 Studio 계정과 다릅니다. Studio와 같은 계정으로 바꾼 뒤 결제해 주세요.';
  }
  if (code === 'en') return 'Payment is available because this account matches MidiAI Studio.';
  if (code === 'ja') return 'Studioと同じアカウントなので決済できます。';
  return 'Studio와 같은 계정이라 결제할 수 있습니다.';
}
