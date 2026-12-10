/**
 * Admin KO bank-transfer ops settings + request confirm/grant panel.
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

function formatKrw(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '-';
  return `${Math.round(v).toLocaleString('ko-KR')}원`;
}

/** Prefer live pass/lifetime catalog from the purchase pricing cache when available. */
function loadCatalogProducts() {
  const fromWindow = Array.isArray(window.__midiaiPassProducts)
    ? window.__midiaiPassProducts
    : [];
  const pricing = window.__midiaiPricingCache || window.__midiaiGetPricingCache?.();
  const products = Array.isArray(pricing?.products) ? pricing.products : [];
  const merged = new Map();

  const push = (raw) => {
    if (!raw) return;
    const id = String(raw.productId || raw.id || '').trim().toUpperCase();
    if (!id) return;
    if (!(id.startsWith('PASS_') || id === 'LIFETIME')) return;
    const name = String(
      raw.nameKo || raw.titleKo || raw.name || raw.title || raw.productName || id
    );
    const price = Number(
      raw.effectivePrice != null
        ? raw.effectivePrice
        : raw.salePriceKrw != null
          ? raw.salePriceKrw
          : raw.amount != null
            ? raw.amount
            : raw.krw != null
              ? raw.krw
              : raw.listPriceKrw
    );
    const status = String(raw.status || raw.saleStatus || 'active').toLowerCase();
    const discontinued = status === 'discontinued' || status === 'archived' || status === 'hidden' || raw.active === false;
    merged.set(id, {
      productId: id,
      name,
      price: Number.isFinite(price) ? price : null,
      discontinued
    });
  };

  fromWindow.forEach(push);
  products.forEach(push);

  // Always offer the core KO license SKUs even if catalog is still loading.
  ['PASS_7D', 'PASS_30D', 'PASS_90D', 'LIFETIME'].forEach((id) => {
    if (!merged.has(id)) {
      merged.set(id, {
        productId: id,
        name: id === 'LIFETIME' ? 'Lifetime' : id.replace('PASS_', '').replace('D', '일 Full'),
        price: null,
        discontinued: id === 'PASS_7D'
      });
    }
  });

  return [...merged.values()].sort((a, b) => a.productId.localeCompare(b.productId));
}

function selectedAllowedIds() {
  return [...document.querySelectorAll('#adminBankAllowedList input[type="checkbox"][data-bank-pid]:checked')]
    .map((el) => String(el.getAttribute('data-bank-pid') || '').toUpperCase())
    .filter(Boolean);
}

function syncAllowedHidden() {
  if ($('adminBankAllowed')) {
    $('adminBankAllowed').value = selectedAllowedIds().join(',');
  }
}

function renderAllowedList(selectedIds = []) {
  const box = $('adminBankAllowedList');
  if (!box) return;
  const selected = new Set((selectedIds || []).map((x) => String(x).toUpperCase()));
  const rows = loadCatalogProducts();
  box.innerHTML = rows.map((p) => {
    const id = esc(p.productId);
    const checked = selected.has(p.productId) ? 'checked' : '';
    const price = p.price != null ? formatKrw(p.price) : '가격 미확인';
    const mark = p.discontinued ? ' <em class="admin-bank-disc">(판매중단/비활성)</em>' : '';
    return `<label class="admin-bank-product-row">
      <input type="checkbox" data-bank-pid="${id}" ${checked}>
      <span><b>${esc(p.name)}</b> <code>${id}</code> · ${esc(price)}${mark}</span>
    </label>`;
  }).join('');
  box.querySelectorAll('input[type="checkbox"][data-bank-pid]').forEach((el) => {
    el.addEventListener('change', () => {
      syncAllowedHidden();
      paintHealth();
    });
  });
  syncAllowedHidden();
}

function paintHealth(settings) {
  const el = $('adminBankHealth');
  if (!el) return;
  const s = settings || {
    enabled: !!$('adminBankEnabled')?.checked,
    bankName: String($('adminBankName')?.value || '').trim(),
    accountNumber: String($('adminBankAccount')?.value || '').trim(),
    accountHolder: String($('adminBankHolder')?.value || '').trim(),
    allowedProductIds: selectedAllowedIds()
  };
  const allowed = Array.isArray(s.allowedProductIds) ? s.allowedProductIds : selectedAllowedIds();
  let state = 'disabled';
  let label = '비활성 — 구매 페이지에 표시되지 않습니다.';
  if (!s.bankName || !s.accountNumber || !s.accountHolder) {
    state = 'missing';
    label = '계좌 정보 부족 — 잘못된 계좌를 노출하지 않으며 구매 신청이 막힙니다.';
  } else if (s.enabled !== true) {
    state = 'disabled';
    label = '비활성 — 운영 설정에서 활성화해야 구매 페이지에 안내가 보입니다.';
  } else if (!allowed.length) {
    state = 'no_products';
    label = '활성이나 허용 상품이 없음 — 일반 안내는 가능해도 신청 가능한 상품이 없습니다.';
  } else {
    state = 'ready';
    label = `구매 페이지 표시 준비됨 (허용 ${allowed.length}개: ${allowed.join(', ')})`;
  }
  el.dataset.state = state;
  el.textContent = `상태: ${label}`;
  el.classList.toggle('is-ready', state === 'ready');
  el.classList.toggle('is-warn', state !== 'ready');
}

function applySettings(settings) {
  const s = settings || {};
  if ($('adminBankEnabled')) $('adminBankEnabled').checked = s.enabled === true;
  if ($('adminBankName')) $('adminBankName').value = s.bankName || '카카오뱅크';
  if ($('adminBankAccount')) $('adminBankAccount').value = s.accountNumber || '';
  if ($('adminBankHolder')) $('adminBankHolder').value = s.accountHolder || '';
  if ($('adminBankCopy')) $('adminBankCopy').value = s.userCopyKo || '';
  renderAllowedList(Array.isArray(s.allowedProductIds) ? s.allowedProductIds : []);
  paintHealth(s);
}

async function loadSettings() {
  flash('', true);
  const data = await callFn({ action: 'get_settings' });
  applySettings(data.settings);
}

function readForm() {
  const allowedProductIds = selectedAllowedIds();
  syncAllowedHidden();
  return {
    action: 'save_settings',
    enabled: !!$('adminBankEnabled')?.checked,
    bankName: String($('adminBankName')?.value || '').trim(),
    accountNumber: String($('adminBankAccount')?.value || '').trim(),
    accountHolder: String($('adminBankHolder')?.value || '').trim(),
    allowedProductIds,
    userCopyKo: String($('adminBankCopy')?.value || '').trim(),
    allowCreditProducts: false
  };
}

function statusLabel(st) {
  return ({
    deposit_pending: '입금 대기',
    deposit_confirmed: '입금 확인',
    completed: '지급 완료',
    grant_failed: '지급 실패',
    unverifiable: '미확인',
    cancelled: '취소'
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
    return `<tr>
      <td class="mono">${id.slice(0, 12)}</td>
      <td>${esc(r.email || r.uid || '')}</td>
      <td>${esc(r.productName || r.productId || '')}</td>
      <td>${amtTxt}</td>
      <td>${esc(r.depositorName || r.bankTransfer?.depositorName || '')}<br><small>${esc(r.depositAt || r.bankTransfer?.depositAt || '')}</small></td>
      <td>${esc(statusLabel(r.status))}</td>
      <td class="admin-ticket-reply-actions">
        <button type="button" class="secondary mini-btn" data-bt-act="confirm_deposit" data-bt-id="${id}">입금확인</button>
        <button type="button" class="primary mini-btn" data-bt-act="grant" data-bt-id="${id}">지급</button>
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
  $('adminBankAllowAll')?.addEventListener('click', () => {
    document.querySelectorAll('#adminBankAllowedList input[type="checkbox"][data-bank-pid]').forEach((el) => {
      el.checked = true;
    });
    syncAllowedHidden();
    paintHealth();
  });
  $('adminBankAllowNone')?.addEventListener('click', () => {
    document.querySelectorAll('#adminBankAllowedList input[type="checkbox"][data-bank-pid]').forEach((el) => {
      el.checked = false;
    });
    syncAllowedHidden();
    paintHealth();
  });
  ['adminBankEnabled', 'adminBankName', 'adminBankAccount', 'adminBankHolder'].forEach((id) => {
    $(id)?.addEventListener('input', () => paintHealth());
    $(id)?.addEventListener('change', () => paintHealth());
  });
}

export function initAdminBankTransferPanel() {
  if (!$('adminBankTransferSection')) return;
  bindAdminBankTransferPanel();
  renderAllowedList([]);
  Promise.all([loadSettings(), loadList()]).catch((err) => flash(err.message || '불러오기 실패', false));
}
