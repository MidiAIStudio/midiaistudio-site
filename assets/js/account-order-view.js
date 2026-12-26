function accountUi(lang, ko, en, ja) {
  return lang === 'en' ? en : lang === 'ja' ? ja : ko;
}

function accountOrderWhenMs(o) {
  const v = o?.completedAt || o?.verifiedAt || o?.issuedAt || o?.createdAt || o?.updatedAt;
  if (v == null || v === '') return 0;
  if (typeof v === 'number' && Number.isFinite(v)) return v > 1e12 ? v : v * 1000;
  if (typeof v?.toMillis === 'function') return v.toMillis();
  const sec = Number(v?.seconds || v?._seconds || 0);
  if (sec) return sec * 1000;
  if (v instanceof Date) {
    const t = v.getTime();
    return Number.isFinite(t) ? t : 0;
  }
  const d = new Date(v);
  return Number.isFinite(d.getTime()) ? d.getTime() : 0;
}

function accountOrderVisible(o) {
  const s = String(o?.status || '').toLowerCase();
  return s !== 'created' && s !== 'open';
}

function accountOrderIsBank(o) {
  const raw = String(o?.paymentMethod || o?.provider || o?.method || '').toLowerCase();
  return raw.includes('bank') || raw.includes('계좌') || o?.ticketType === 'bank_transfer_deposit';
}

function accountOrderProductLabel(o, lang) {
  const credits = Number(o?.creditAmount || 0);
  if (Number.isFinite(credits) && credits > 0) {
    const n = Math.round(credits).toLocaleString(lang === 'en' ? 'en-US' : 'ko-KR');
    return accountUi(lang, `${n} 크레딧`, `${n} Credits`, `${n} クレジット`);
  }
  const pid = String(o?.productId || o?.productDocId || '').trim().toUpperCase();
  if (pid === 'PASS_7D' || pid === 'PASS_7DAY') return accountUi(lang, '7일 Full', '7-Day Full', '7日 Full');
  if (pid === 'PASS_30D') return accountUi(lang, '30일 Full', '30-Day Full', '30日 Full');
  if (pid === 'PASS_90D') return accountUi(lang, '90일 Full', '90-Day Full', '90日 Full');
  if (pid === 'LIFETIME' || pid.includes('LIFETIME')) return 'Lifetime Full';
  const named = o?.productName || o?.orderName || o?.plan;
  if (named && String(named).toLowerCase() !== 'credits') return String(named);
  const plan = String(o?.plan || '').toLowerCase();
  if (plan === 'lifetime') return 'Lifetime Full';
  if (plan === 'period') return accountUi(lang, '기간 Full', 'Full Pass', '期間 Full');
  return accountUi(lang, '라이선스', 'License', 'ライセンス');
}

function accountOrderAmountLabel(o) {
  if (o?.amount == null || o?.amount === '') return '-';
  const n = Number(o.amount);
  const cur = String(o.currency || 'KRW').toUpperCase();
  if (!Number.isFinite(n)) return '-';
  if (cur === 'KRW' || cur === '원') return `${Math.round(n).toLocaleString('ko-KR')}원`;
  if (cur === 'USD') return `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  return `${n.toLocaleString()} ${cur}`;
}

function accountOrderMethodLabel(o, lang) {
  const raw = String(o?.paymentMethod || o?.provider || o?.method || '').toLowerCase();
  if (raw.includes('kakao')) return '카카오페이';
  if (raw.includes('paypal')) return 'PayPal';
  if (raw.includes('inicis') || raw === 'card' || raw.includes('card')) return accountUi(lang, '카드', 'Card', 'カード');
  if (raw.includes('bank') || raw.includes('계좌')) return accountUi(lang, '계좌입금', 'Bank transfer', '銀行振込');
  if (raw === 'admin' || raw === 'manual') return accountUi(lang, '관리자 지급', 'Admin grant', '管理者付与');
  if (raw === 'portone') return '카카오페이';
  return raw ? accountUi(lang, '기타 결제', 'Other', 'その他') : '-';
}

function accountOrderStatusInfo(o, lang) {
  const s = String(o?.status || '').toLowerCase();
  const bank = accountOrderIsBank(o);
  if (s === 'deposit_pending' || s === 'unverifiable') {
    return { key: 'pending', label: accountUi(lang, '입금 확인 대기', 'Waiting for deposit', '入金確認待ち') };
  }
  if (s === 'deposit_confirmed' || s === 'pending' || s === 'created' || s === 'open' || s === 'pay_pending') {
    return { key: 'pending', label: accountUi(lang, '결제 진행 중', 'Payment in progress', '支払い処理中') };
  }
  if (s === 'failed' || s === 'grant_failed') {
    return { key: 'failed', label: accountUi(lang, '결제 실패', 'Payment failed', '支払い失敗') };
  }
  if (s === 'refund_review_required') {
    return { key: 'review', label: accountUi(lang, '결제 취소', 'Payment canceled', '支払いキャンセル') };
  }
  if (s === 'partially_refunded') {
    return { key: 'refund', label: accountUi(lang, '부분 취소', 'Partial cancel', '一部取消') };
  }
  if (s === 'refunded' || s === 'duplicate_refunded') {
    return { key: 'refund', label: accountUi(lang, '환불 완료', 'Refunded', '返金完了') };
  }
  if (bank && (s === 'cancelled' || s === 'canceled')) {
    return { key: 'refund', label: accountUi(lang, '신청 취소', 'Request canceled', '申込キャンセル') };
  }
  if (s === 'cancelled' || s === 'canceled') {
    return { key: 'refund', label: accountUi(lang, '결제 취소', 'Payment canceled', '支払いキャンセル') };
  }
  if (s === 'completed' || s === 'paid' || s === 'verified' || s === 'credited' || s === 'license_issued') {
    return { key: 'paid', label: accountUi(lang, '구매 완료', 'Purchased', '購入完了') };
  }
  return { key: 'pending', label: accountUi(lang, '결제 진행 중', 'Payment in progress', '支払い処理中') };
}

function creditReclaimTarget(o) {
  const grant = Math.max(0, Math.round(Number(o?.creditAmount || 0)));
  if (!(grant > 0)) return 0;
  const stored = Number(o?.creditsReclaimTarget);
  if (Number.isFinite(stored) && stored >= 0 && o?.creditsReclaimTarget != null && o?.creditsReclaimTarget !== '') return Math.round(stored);
  const originalMinor = Math.round(Number(o?.amount || 0) * 100);
  const refunded = Number(o?.refundedAmount != null ? o.refundedAmount : o?.cancelledAmount || 0);
  const refundMinor = Math.max(0, Math.round(refunded * 100));
  const status = String(o?.status || '').toLowerCase();
  const full = status === 'refunded' || status === 'cancelled' || status === 'canceled' || (originalMinor > 0 && refundMinor >= originalMinor);
  if (full) return grant;
  if (originalMinor <= 0 || refundMinor <= 0) return 0;
  return Math.floor((grant * Math.min(refundMinor, originalMinor)) / originalMinor);
}

function accountOrderRefundNote(o, lang) {
  const refunded = Number(o?.refundedAmount != null ? o.refundedAmount : o?.cancelledAmount);
  if (!(refunded > 0)) return '';
  const refundText = accountOrderAmountLabel({ amount: refunded, currency: o?.currency });
  const original = Number(o?.amount);
  if (original > 0) {
    const totalText = accountOrderAmountLabel({ amount: original, currency: o?.currency });
    return accountUi(lang, `환불 ${refundText} / ${totalText}`, `Refund ${refundText} / ${totalText}`, `返金 ${refundText} / ${totalText}`);
  }
  return accountUi(lang, `환불 ${refundText}`, `Refund ${refundText}`, `返金 ${refundText}`);
}

function accountOrderReclaimNote(o, lang) {
  const granted = Number(o?.creditAmount || 0);
  if (!(granted > 0)) return '';
  const s = String(o?.status || '').toLowerCase();
  const cancelled = s === 'cancelled' || s === 'canceled' || s === 'refunded' || s === 'partially_refunded' || s === 'refund_review_required';
  if (!cancelled) return '';
  const reclaimed = Math.max(0, Math.round(Number(o?.creditsReclaimed || 0)));
  const target = creditReclaimTarget(o);
  const reclaimStatus = String(o?.creditsReclaimStatus || '').toLowerCase();
  const shownTarget = target > 0 ? target : granted;
  const count = `${reclaimed.toLocaleString(lang === 'en' ? 'en-US' : 'ko-KR')}/${shownTarget.toLocaleString(lang === 'en' ? 'en-US' : 'ko-KR')}`;
  if (reclaimStatus === 'review' || reclaimed < shownTarget) {
    return accountUi(lang, `크레딧 회수 ${count} · 미완료`, `Credits reclaimed ${count} · incomplete`, `クレジット回収 ${count} · 未完了`);
  }
  if (reclaimed >= granted) return accountUi(lang, '크레딧 회수 완료', 'Credits reclaimed', 'クレジット回収完了');
  return accountUi(lang, `크레딧 회수 ${count}`, `Credits reclaimed ${count}`, `クレジット回収 ${count}`);
}

function mergeAccountOrders(groups, limit = 40) {
  return groups.flat()
    .filter(accountOrderVisible)
    .sort((a, b) => accountOrderWhenMs(b) - accountOrderWhenMs(a))
    .slice(0, limit);
}

const ACCOUNT_ACTIVITY_PAGE = 12;

function orderCreditsWereGranted(o) {
  if (o?.creditsGranted === true || o?.granted === true) return true;
  if (Number(o?.creditsReclaimed) > 0) return true;
  const reclaim = String(o?.creditsReclaimStatus || '').toLowerCase();
  return reclaim === 'reclaim' || reclaim === 'review';
}

function classifyLedgerActivity(item) {
  const type = String(item?.type || '').toLowerCase();
  const amount = Number(item?.amount);
  if (type === 'purchase_cancel_reclaim' || type === 'admin_deduct' || type === 'admin_bulk_deduct') return 'reclaim';
  if (type === 'refund') return 'return';
  if (type === 'purchase' || type === 'admin_grant' || type === 'admin_bulk_credit' || type === 'welcome_signup') return 'charge';
  if (type === 'conversion') return 'usage';
  if (Number.isFinite(amount) && amount < 0) return 'usage';
  return 'record';
}

function classifyOrderActivity(o) {
  const s = String(o?.status || '').toLowerCase();
  if (s === 'cancelled' || s === 'canceled' || s === 'partially_refunded' || s === 'refunded' || s === 'duplicate_refunded' || s === 'refund_review_required') {
    return 'cancel';
  }
  if (s === 'completed' || s === 'paid' || s === 'verified' || s === 'credited' || s === 'license_issued' || s === 'deposit_confirmed') {
    return 'charge';
  }
  return 'record';
}

function ledgerActivityTitle(item, lang) {
  const type = String(item?.type || '').toLowerCase();
  const title = String(item?.displayTitle || item?.title || '')
    .replace(/\b(jobId|paymentId|uid)\s*[:=]\s*\S+/ig, '')
    .trim();
  if (type === 'purchase_cancel_reclaim') return accountUi(lang, '결제 취소 회수', 'Payment reclaim', '支払い回収');
  if (type === 'refund') {
    if (String(item?.conversionType || '') === 'full_song_export') {
      return title || accountUi(lang, '전곡 내보내기 실패 반환', 'Full-export refund', '全曲書き出しの返還');
    }
    return accountUi(lang, '크레딧 반환', 'Credit return', 'クレジット返還');
  }
  if (type === 'welcome_signup') return title || accountUi(lang, '이벤트 지급', 'Event grant', 'イベント付与');
  if (type === 'admin_grant' || type === 'admin_bulk_credit') return title || accountUi(lang, '관리자 지급', 'Admin grant', '管理者付与');
  if (type === 'admin_deduct' || type === 'admin_bulk_deduct') return title || accountUi(lang, '관리자 회수', 'Admin reclaim', '管理者回収');
  if (type === 'purchase') return title || accountUi(lang, '크레딧 충전', 'Credit purchase', 'クレジット購入');
  if (type === 'conversion') return title || accountUi(lang, 'AI 변환', 'AI conversion', 'AI変換');
  if (type === 'full_export') return title || accountUi(lang, '전곡 내보내기', 'Full-song export', '全曲書き出し');
  return title || accountUi(lang, '크레딧 거래', 'Credit activity', 'クレジット取引');
}

function ledgerActivityDelta(item) {
  const amount = Number(item?.amount);
  if (!Number.isFinite(amount) || amount === 0) return null;
  return amount;
}

function orderActivityNotes(o, lang) {
  const status = accountOrderStatusInfo(o, lang).label;
  const refund = ['cancelled', 'canceled', 'partially_refunded', 'refunded', 'duplicate_refunded']
    .includes(String(o?.status || '').toLowerCase())
    ? accountOrderRefundNote(o, lang)
    : '';
  const reclaim = orderCreditsWereGranted(o) ? accountOrderReclaimNote(o, lang) : '';
  return { status, refund, reclaim };
}

function buildAccountActivity(orders, ledgerItems) {
  const rows = [];
  const seenLedger = new Set();
  const purchaseIds = new Set();
  const purchaseRows = new Map();
  for (const item of ledgerItems || []) {
    const id = String(item?.id || '');
    if (id && seenLedger.has(id)) continue;
    if (id) seenLedger.add(id);
    const kind = classifyLedgerActivity(item);
    const type = String(item?.type || '').toLowerCase();
    const paymentId = String(item?.paymentId || '');
    const row = {
      key: `ledger:${id || rows.length}`,
      kind,
      at: accountOrderWhenMs({ createdAt: item?.createdAt || item?.createdAtMs }),
      source: 'ledger',
      item,
      delta: ledgerActivityDelta(item),
      payOrder: null
    };
    if (kind === 'charge' && type === 'purchase' && paymentId) {
      purchaseIds.add(paymentId);
      purchaseRows.set(paymentId, row);
    }
    rows.push(row);
  }
  for (const order of (orders || []).filter(accountOrderVisible)) {
    const kind = classifyOrderActivity(order);
    const ids = [order?.paymentId, order?.id].map((value) => String(value || '')).filter(Boolean);
    const linked = ids.map((id) => purchaseRows.get(id)).find(Boolean);
    if (linked && !linked.payOrder) linked.payOrder = order;
    if (kind === 'charge' && ids.some((id) => purchaseIds.has(id))) continue;
    rows.push({
      key: `order:${order?.id || paymentId || rows.length}`,
      kind,
      at: accountOrderWhenMs(order),
      source: 'order',
      order,
      delta: null
    });
  }
  rows.sort((a, b) => b.at - a.at);
  return rows;
}

function filterAccountActivity(rows, tab) {
  if (!tab || tab === 'all') return rows || [];
  return (rows || []).filter((row) => row.kind === tab);
}

export {
  accountOrderWhenMs,
  accountOrderVisible,
  accountOrderIsBank,
  accountOrderProductLabel,
  accountOrderAmountLabel,
  accountOrderMethodLabel,
  accountOrderStatusInfo,
  accountOrderReclaimNote,
  accountOrderRefundNote,
  mergeAccountOrders,
  ACCOUNT_ACTIVITY_PAGE,
  orderCreditsWereGranted,
  classifyLedgerActivity,
  classifyOrderActivity,
  ledgerActivityTitle,
  ledgerActivityDelta,
  orderActivityNotes,
  buildAccountActivity,
  filterAccountActivity
};
