/**
 * Admin KO bank-transfer ops settings + request confirm/grant panel.
 * Catalog list is live (passes + credits); allowMode drives eligibility.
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

let cachedCatalogProducts = [];

function grantKindFromRaw(raw) {
  if (raw && raw.grantKind) return String(raw.grantKind);
  const id = String(raw?.productId || raw?.id || '').trim().toUpperCase();
  const type = String(raw?.type || raw?.productType || raw?.entitlement || '').toLowerCase();
  if (type === 'mirelo_credit_pack' || /^MIRELO_CREDIT_/.test(id)) return null;
  if (type === 'credit_pack' || type === 'credits' || type === 'credit' || /^CREDIT_/.test(id)) return 'credit';
  if (type === 'full_pass' || type === 'pass' || type === 'period' || /^PASS_/.test(id) || /^TEST_/.test(id)) return 'pass';
  if (type === 'lifetime' || id === 'LIFETIME') return 'lifetime';
  return null;
}

/** Merge server catalog + pricing cache. No hardcoded selling SKU seeds. */
function loadCatalogProducts() {
  const merged = new Map();
  const push = (raw) => {
    if (!raw) return;
    const id = String(raw.productId || raw.id || '').trim().toUpperCase();
    if (!id) return;
    const grantKind = grantKindFromRaw(raw);
    if (!grantKind) return;
    const name = String(
      raw.name || raw.nameKo || raw.titleKo || raw.title || raw.productName || raw.orderNameKo || id
    );
    const price = Number(
      raw.price != null
        ? raw.price
        : raw.effectivePrice != null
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
    const discontinued =
      raw.discontinued === true ||
      raw.sellable === false ||
      status === 'discontinued' ||
      status === 'archived' ||
      status === 'hidden' ||
      status === 'paused' ||
      raw.active === false ||
      raw.saleOk === false;
    const prev = merged.get(id);
    merged.set(id, {
      productId: id,
      name,
      price: Number.isFinite(price) ? price : (prev && prev.price != null ? prev.price : null),
      grantKind,
      type: raw.type || grantKind,
      creditAmount: Number(raw.creditAmount || 0) || 0,
      durationDays: Number(raw.durationDays || 0) || 0,
      discontinued,
      sellable: !discontinued
    });
  };

  cachedCatalogProducts.forEach(push);
  const pricing = window.__midiaiPricingCache || window.__midiaiGetPricingCache?.();
  const products = Array.isArray(pricing?.products) ? pricing.products : [];
  products.forEach(push);
  const fromPass = Array.isArray(window.__midiaiPassProducts) ? window.__midiaiPassProducts : [];
  fromPass.forEach(push);
  const fromCredits = Array.isArray(window.__midiaiCreditProducts) ? window.__midiaiCreditProducts : [];
  fromCredits.forEach(push);

  return [...merged.values()].sort((a, b) => a.productId.localeCompare(b.productId));
}

function selectedAllowMode() {
  const el = document.querySelector('input[name="adminBankAllowMode"]:checked');
  const v = String(el?.value || 'selected').toLowerCase();
  return v === 'all_selling' || v === 'disabled' || v === 'selected' ? v : 'selected';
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

function syncAllowModeUi() {
  const mode = selectedAllowMode();
  const listWrap = $('adminBankAllowlistWrap');
  if (listWrap) {
    listWrap.hidden = mode !== 'selected';
    listWrap.setAttribute('aria-hidden', mode !== 'selected' ? 'true' : 'false');
  }
  paintHealth();
}

function renderAllowedList(selectedIds = []) {
  const box = $('adminBankAllowedList');
  if (!box) return;
  const selected = new Set((selectedIds || []).map((x) => String(x).toUpperCase()));
  const rows = loadCatalogProducts();
  if (!rows.length) {
    box.innerHTML = '<p class="muted small">카탈로그에 지급 가능 상품이 없습니다. 가격/상품 관리에서 판매 상품을 확인하세요.</p>';
    syncAllowedHidden();
    return;
  }
  box.innerHTML = rows.map((p) => {
    const id = esc(p.productId);
    const checked = selected.has(p.productId) ? 'checked' : '';
    const price = p.price != null ? formatKrw(p.price) : '가격 미확인';
    const kindLabel = p.grantKind === 'credit' ? '크레딧' : (p.grantKind === 'pass' ? '기간권' : 'Lifetime');
    const mark = p.discontinued ? ' <em class="admin-bank-disc">(판매중단/비활성)</em>' : '';
    return `<label class="admin-bank-product-row">
      <input type="checkbox" data-bank-pid="${id}" ${checked}>
      <span><b>${esc(p.name)}</b> <code>${id}</code> · ${esc(kindLabel)} · ${esc(price)}${mark}</span>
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
  const mode = settings?.allowMode || selectedAllowMode();
  const s = settings || {
    enabled: !!$('adminBankEnabled')?.checked,
    bankName: String($('adminBankName')?.value || '').trim(),
    accountNumber: String($('adminBankAccount')?.value || '').trim(),
    accountHolder: String($('adminBankHolder')?.value || '').trim(),
    allowMode: mode,
    allowCreditProducts: !!$('adminBankAllowCredits')?.checked,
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
  } else if (mode === 'disabled') {
    state = 'no_products';
    label = '상품 정책: 비활성 — 계좌이체 버튼이 표시되지 않습니다.';
  } else if (mode === 'all_selling') {
    state = 'ready';
    label = `상품 정책: 판매중 전체 (지급 가능 유형 자동 포함${s.allowCreditProducts === true ? ', 크레딧 포함' : ', 크레딧 제외'})`;
  } else if (!allowed.length) {
    state = 'no_products';
    label = '상품 정책: 선택만 — 허용 상품이 없어 신청 가능한 상품이 없습니다.';
  } else {
    state = 'ready';
    label = `상품 정책: 선택만 (허용 ${allowed.length}개: ${allowed.join(', ')})`;
  }
  el.dataset.state = state;
  el.textContent = `상태: ${label}`;
  el.classList.toggle('is-ready', state === 'ready');
  el.classList.toggle('is-warn', state !== 'ready');
}

function applySettings(settings, catalogProducts) {
  const s = settings || {};
  if (Array.isArray(catalogProducts)) cachedCatalogProducts = catalogProducts;
  if ($('adminBankEnabled')) $('adminBankEnabled').checked = s.enabled === true;
  if ($('adminBankName')) $('adminBankName').value = s.bankName || '카카오뱅크';
  if ($('adminBankAccount')) $('adminBankAccount').value = s.accountNumber || '';
  if ($('adminBankHolder')) $('adminBankHolder').value = s.accountHolder || '';
  if ($('adminBankCopy')) $('adminBankCopy').value = s.userCopyKo || '';
  if ($('adminBankAllowCredits')) $('adminBankAllowCredits').checked = s.allowCreditProducts === true;
  const mode = String(s.allowMode || 'selected').toLowerCase();
  const modeEl = document.querySelector(`input[name="adminBankAllowMode"][value="${mode === 'all_selling' || mode === 'disabled' ? mode : 'selected'}"]`);
  if (modeEl) modeEl.checked = true;
  renderAllowedList(Array.isArray(s.allowedProductIds) ? s.allowedProductIds : []);
  syncAllowModeUi();
  paintHealth(s);
}

async function loadSettings() {
  flash('', true);
  const data = await callFn({ action: 'get_settings' });
  applySettings(data.settings, data.catalogProducts);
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
    allowMode: selectedAllowMode(),
    allowedProductIds,
    userCopyKo: String($('adminBankCopy')?.value || '').trim(),
    allowCreditProducts: !!$('adminBankAllowCredits')?.checked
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
    const kind = esc(r.grantKind || r.grantSnapshot?.kind || '');
    return `<tr>
      <td class="mono">${id.slice(0, 12)}</td>
      <td>${esc(r.email || r.uid || '')}</td>
      <td>${esc(r.productName || r.productId || '')}${kind ? `<br><small>${kind}</small>` : ''}</td>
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
        applySettings(data.settings, data.catalogProducts);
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
  document.querySelectorAll('input[name="adminBankAllowMode"]').forEach((el) => {
    el.addEventListener('change', () => syncAllowModeUi());
  });
  ['adminBankEnabled', 'adminBankName', 'adminBankAccount', 'adminBankHolder', 'adminBankAllowCredits'].forEach((id) => {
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
