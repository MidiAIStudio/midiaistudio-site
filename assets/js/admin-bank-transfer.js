/**
 * Admin KO bank-transfer: official account + deposit confirm/grant panel.
 * Product eligibility is catalog-driven on the server (no per-product allow UI).
 */

function $(id) {
  return document.getElementById(id);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForCallFn(timeoutMs = 20000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const fn = window.__midiaiCallFunctionJson;
    if (typeof fn === 'function') return fn;
    await sleep(120);
  }
  throw new Error('관리자 API가 아직 준비되지 않았습니다.');
}

async function callFn(payload) {
  const fn = await waitForCallFn();
  return fn('manageBankTransferAdmin', payload);
}

function flash(msg, ok) {
  const el = $('adminBankTransferMsg');
  if (!el) return;
  el.textContent = msg || '';
  el.classList.toggle('hidden', !msg);
  el.classList.toggle('is-error', !ok && !!msg);
  el.classList.toggle('is-ok', !!ok && !!msg);
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[c]));
}

function paintHealth(settings) {
  const el = $('adminBankHealth');
  if (!el) return;
  const s = settings || {
    bankName: String($('adminBankName')?.value || '').trim(),
    accountNumber: String($('adminBankAccount')?.value || '').trim(),
    accountHolder: String($('adminBankHolder')?.value || '').trim()
  };
  const configured = !!(s.bankName && s.accountNumber && s.accountHolder);
  let state = 'missing';
  let label = '계좌 정보 부족 — 잘못된 계좌를 노출하지 않으며 계좌이체 신청만 막힙니다. 카카오/카드는 그대로 동작합니다.';
  if (configured) {
    state = 'ready';
    label = '준비됨 — 판매중 지급가능 상품(기간권·Lifetime·크레딧)에 계좌이체가 자동 제공됩니다.';
  }
  el.dataset.state = state;
  el.textContent = `상태: ${label}`;
  el.classList.toggle('is-ready', state === 'ready');
  el.classList.toggle('is-warn', state !== 'ready');
}

function applySettings(settings) {
  const s = settings || {};
  if ($('adminBankName')) $('adminBankName').value = s.bankName || '카카오뱅크';
  if ($('adminBankAccount')) $('adminBankAccount').value = s.accountNumber || '';
  if ($('adminBankHolder')) $('adminBankHolder').value = s.accountHolder || '';
  if ($('adminBankCopy')) $('adminBankCopy').value = s.userCopyKo || '';
  paintHealth(s);
}

async function loadSettings() {
  flash('', true);
  const data = await callFn({ action: 'get_settings' });
  applySettings(data.settings);
}

function readForm() {
  return {
    action: 'save_settings',
    bankName: String($('adminBankName')?.value || '').trim(),
    accountNumber: String($('adminBankAccount')?.value || '').trim(),
    accountHolder: String($('adminBankHolder')?.value || '').trim(),
    userCopyKo: String($('adminBankCopy')?.value || '').trim()
  };
}

function statusLabel(st) {
  return ({
    deposit_pending: '입금 확인 대기',
    deposit_confirmed: '입금 확인 완료',
    completed: '지급 완료',
    grant_failed: '지급 처리 오류',
    unverifiable: '입금 확인 필요',
    cancelled: '신청 취소'
  })[st] || st || '-';
}

async function loadList() {
  const status = $('adminBankTransferStatusFilter')?.value || 'all';
  const data = await callFn({ action: 'list', status });
  const rows = Array.isArray(data.rows) ? data.rows : [];
  const box = $('adminBankTransferList');
  if (!box) return;
  if (!rows.length) {
    box.innerHTML = '<p class="muted small">신청이 없습니다.</p>';
    return;
  }
  box.innerHTML = `<table class="admin-table"><thead><tr>
    <th>신청</th><th>사용자</th><th>상품</th><th>금액</th><th>입금자</th><th>상태</th><th>관리</th>
  </tr></thead><tbody>${rows.map((r) => {
    const id = esc(r.id);
    const amt = Number(r.amountSnapshot || r.amount);
    const amtTxt = Number.isFinite(amt) ? `${amt.toLocaleString('ko-KR')} ${esc(r.currency || 'KRW')}` : '-';
    const kind = esc(r.grantKind || r.grantSnapshot?.kind || '');
    return `<tr>
      <td class="mono">${id.slice(0, 12)}</td>
      <td>${esc(r.email || r.uid || '')}</td>
      <td>${esc(r.productName || r.productId || '')}${kind ? `<br><small>${kind}</small>` : ''}</td>
      <td>${amtTxt}</td>
      <td>${esc(r.depositorName || r.bankTransfer?.depositorName || '')}<br><small>${esc((() => {
        const recv = r.receivedAt || r.submittedAt || r.createdAt || r.bankTransfer?.receivedAtMs;
        if (recv && typeof recv === 'object' && recv.seconds != null) {
          return new Date(recv.seconds * 1000).toLocaleString('ko-KR');
        }
        if (typeof recv === 'number') return new Date(recv).toLocaleString('ko-KR');
        const legacy = r.depositAt || r.bankTransfer?.depositAt || '';
        return legacy ? `과거 입금일시: ${legacy}` : '';
      })())}</small></td>
      <td>${esc(statusLabel(r.status))}</td>
      <td class="admin-ticket-reply-actions">
        <button type="button" class="secondary mini-btn" data-bt-act="confirm_deposit" data-bt-id="${id}">입금확인</button>
        <button type="button" class="primary mini-btn" data-bt-act="confirm_and_grant" data-bt-id="${id}">확인+지급</button>
        <button type="button" class="secondary mini-btn" data-bt-act="grant" data-bt-id="${id}">지급</button>
        <button type="button" class="secondary mini-btn" data-bt-act="reprocess_grant" data-bt-id="${id}">재지급</button>
        <button type="button" class="secondary mini-btn" data-bt-act="mark_unverifiable" data-bt-id="${id}">미확인</button>
        <button type="button" class="secondary mini-btn danger-btn" data-bt-act="cancel" data-bt-id="${id}">취소</button>
        ${r.supportTicketId ? `<a class="secondary mini-btn" href="./admin.html?tab=tickets&open=${encodeURIComponent(r.supportTicketId)}">문의</a>` : ''}
      </td>
    </tr>`;
  }).join('')}</tbody></table>`;

  box.querySelectorAll('[data-bt-act]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const action = btn.getAttribute('data-bt-act');
      const orderId = btn.getAttribute('data-bt-id');
      const memo = window.prompt('관리 메모 (선택)', '') || '';
      callFn({ action, orderId, requestId: orderId, memo })
        .then(() => {
          flash('처리되었습니다.', true);
          return loadList();
        })
        .catch((err) => flash(err.message || '처리 실패', false));
    });
  });
}

function bindAdminBankTransferPanel() {
  if (document.body.dataset.adminBankTransferBound) return;
  document.body.dataset.adminBankTransferBound = '1';
  $('adminBankTransferReloadBtn')?.addEventListener('click', () => {
    Promise.all([loadSettings(), loadList()]).catch((err) => flash(err.message || '불러오기 실패', false));
  });
  $('adminBankTransferSaveBtn')?.addEventListener('click', () => {
    callFn(readForm())
      .then((data) => {
        applySettings(data.settings);
        flash('계좌이체 설정을 저장했습니다.', true);
      })
      .catch((err) => flash(err.message || '저장 실패', false));
  });
  $('adminBankTransferStatusFilter')?.addEventListener('change', () => {
    loadList().catch((err) => flash(err.message || '목록 실패', false));
  });
  ['adminBankName', 'adminBankAccount', 'adminBankHolder'].forEach((id) => {
    $(id)?.addEventListener('input', () => paintHealth());
    $(id)?.addEventListener('change', () => paintHealth());
  });
}

export function initAdminBankTransferPanel() {
  if (!$('adminBankTransferSection')) return;
  bindAdminBankTransferPanel();
  Promise.all([loadSettings(), loadList()]).catch((err) => flash(err.message || '불러오기 실패', false));
}
