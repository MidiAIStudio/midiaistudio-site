/**
 * Admin: AI Assistant thumbs evaluations.
 * Stats exclude ops/test by default. Admin memo never shown to end users.
 */

function $(id) {
  return document.getElementById(id);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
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

async function callFn(name, payload) {
  const fn = await waitForCallFn();
  return fn(name, payload);
}

function setMsg(text, isErr) {
  const el = $('assistantEvalMsg');
  if (!el) return;
  el.textContent = text || '';
  el.style.color = isErr ? '#c62828' : '';
}

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function fmtLocal(iso) {
  if (!iso) return '—';
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return esc(iso);
    return d.toLocaleString();
  } catch (_) {
    return esc(iso);
  }
}

function n0(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function reasonLabel(k) {
  const map = {
    wrong_edit: '잘못된 편집',
    incomplete: '불완전한 작업',
    quality: '음악적 품질 부족',
    damaged_original: '원본 음악 훼손',
    misunderstood: '요청 이해 부족',
    unclear: '요청 이해 부족',
    slow: '느린 응답',
    crash: '오류 및 작업 중단',
    other: '기타'
  };
  return map[k] || k || '기타';
}

function triageLabel(t) {
  const map = { open: '미처리', analyzing: '분석 중', planned: '수정 예정', done: '개선 완료' };
  return map[t] || '미처리';
}

function kvCard(title, value) {
  return `<div class="card" style="padding:12px;border:1px solid var(--line,#2a3542);border-radius:10px"><div class="muted small">${esc(title)}</div><b style="font-size:20px">${esc(value)}</b></div>`;
}

function renderBreakdown(el, title, obj, fmt) {
  if (!el) return;
  const keys = Object.keys(obj || {});
  if (!keys.length) {
    el.textContent = `${title}: 0`;
    return;
  }
  el.innerHTML = `<div class="muted small" style="margin-bottom:4px">${esc(title)}</div>` +
    keys.map((k) => {
      const row = obj[k];
      return `<div>${esc(fmt ? fmt(k, row) : `${k}: ${JSON.stringify(row)}`)}</div>`;
    }).join('');
}

function renderStats(stats) {
  const box = $('assistantEvalStats');
  if (!box) return;
  const s = stats || {};
  const upRate = s.upRate == null ? '미집계' : s.upRate;
  box.innerHTML = [
    kvCard('전체 평가', n0(s.count)),
    kvCard('긍정', n0(s.up)),
    kvCard('부정', n0(s.down)),
    kvCard('긍정률 %', upRate),
    kvCard('테스트 제외', n0(s.excludedFromStats))
  ].join('');

  const reasons = s.reasons || {};
  const reasonEl = $('assistantEvalReasonBox');
  if (reasonEl) {
    const keys = Object.keys(reasons);
    reasonEl.innerHTML = keys.length
      ? ('불만족 사유: ' + keys.map((k) => `${reasonLabel(k)}=${n0(reasons[k])}`).join(', '))
      : '불만족 사유: 0';
  }
  renderBreakdown($('assistantEvalModelBox'), '모델별', s.byModel, (k, row) => `${k}: 👍${n0(row.up)} 👎${n0(row.down)}`);
  renderBreakdown($('assistantEvalVersionBox'), '버전별', s.byVersion, (k, row) => `${k}: 👍${n0(row.up)} 👎${n0(row.down)}`);
  renderBreakdown($('assistantEvalEditorBox'), '편집기별', s.byEditor, (k, row) => `${k}: 👍${n0(row.up)} 👎${n0(row.down)}`);
  renderBreakdown($('assistantEvalOutcomeBox'), '작업 유형별', s.byOutcome, (k, row) => `${k}: 👍${n0(row.up)} 👎${n0(row.down)}`);
  const triage = s.byTriage || {};
  const triageEl = $('assistantEvalTriageBox');
  if (triageEl) {
    triageEl.textContent = `처리: 미처리=${n0(triage.open)} · 분석 중=${n0(triage.analyzing)} · 수정 예정=${n0(triage.planned)} · 개선 완료=${n0(triage.done)}`;
  }
}

function filterPayload() {
  return {
    limit: 500,
    vote: ($('assistantEvalVoteFilter') || {}).value || 'all',
    editor: ($('assistantEvalEditorFilter') || {}).value || '',
    model: ($('assistantEvalModelFilter') || {}).value || '',
    version: ($('assistantEvalVersionFilter') || {}).value || '',
    reason: ($('assistantEvalReasonFilter') || {}).value || '',
    triageStatus: ($('assistantEvalTriageFilter') || {}).value || '',
    q: ($('assistantEvalQuery') || {}).value || '',
    includeOps: !!(($('assistantEvalIncludeOps') || {}).checked),
    fromMs: ($('assistantEvalFrom') || {}).value ? new Date(($('assistantEvalFrom') || {}).value).getTime() : 0,
    toMs: ($('assistantEvalTo') || {}).value ? (new Date(($('assistantEvalTo') || {}).value).getTime() + 86400000 - 1) : 0
  };
}

function selectedIds() {
  return Array.from(document.querySelectorAll('#assistantEvalTbody input[data-eval-check]:checked'))
    .map((el) => el.getAttribute('data-eval-check'))
    .filter(Boolean);
}

function renderRows(rows) {
  const tb = $('assistantEvalTbody');
  if (!tb) return;
  if (!rows || !rows.length) {
    tb.innerHTML = '<tr><td colspan="11" class="muted">평가 없음</td></tr>';
    return;
  }
  tb.innerHTML = rows.map((r) => {
    const vote = r.vote === 'down' ? '👎' : '👍';
    const reasons = (Array.isArray(r.reasons) && r.reasons.length ? r.reasons : (r.reason ? [r.reason] : []))
      .map(reasonLabel).join(', ') || '—';
    const comment = r.comment ? String(r.comment).slice(0, 80) : '—';
    return `<tr data-eval-id="${esc(r.id)}">
      <td><input type="checkbox" data-eval-check="${esc(r.id)}"></td>
      <td class="muted">${fmtLocal(r.createdAt)}</td>
      <td>${vote}</td>
      <td>${esc(r.editor || '')}</td>
      <td>${esc(r.workType || r.outcome || '')}</td>
      <td>${esc(r.outcome || '')}</td>
      <td>${esc((r.provider || '') + ' / ' + (r.model || ''))}</td>
      <td class="muted">${esc(r.appVersion || '')}</td>
      <td>${esc(reasons)}</td>
      <td title="${esc(r.comment || '')}">${esc(comment)}</td>
      <td>${esc(triageLabel(r.triageStatus || 'open'))}</td>
      <td><button type="button" class="mini-btn secondary" data-eval-detail="${esc(r.id)}">상세</button></td>
    </tr>`;
  }).join('');
}

let cache = [];
let activeId = '';

function showDetail(id) {
  activeId = id;
  const detail = cache.find((r) => r.id === id);
  const pre = $('assistantEvalDetail');
  const panel = $('assistantEvalDetailPanel');
  if (!detail) {
    if (pre) pre.textContent = '';
    return;
  }
  if (panel) panel.hidden = false;
  const reasons = (Array.isArray(detail.reasons) && detail.reasons.length ? detail.reasons : (detail.reason ? [detail.reason] : []))
    .map(reasonLabel).join(', ');
  const consent = !!detail.detailConsent;
  const d = detail.detail || {};
  const blocks = [
    `평가 ID: ${detail.id}`,
    `작업 ID: ${detail.clientTurnId || ''}`,
    `시각(로컬): ${fmtLocal(detail.createdAt)}`,
    `평가: ${detail.vote === 'down' ? '싫어요' : '좋아요'}`,
    `불만족 사유: ${reasons || '—'}`,
    `사용자 의견:\n${detail.comment || '(없음)'}`,
    `편집기: ${detail.editor || ''}`,
    `모드: ${detail.mode || ''}`,
    `작업 유형/결과: ${detail.workType || detail.outcome || ''}`,
    `적용 여부: ${detail.applied ? 'yes' : 'no'}`,
    `소요(ms): ${n0(detail.durationMs)}`,
    `모델: ${(detail.provider || '')} / ${(detail.model || '')}`,
    `Studio 버전: ${detail.appVersion || ''}`,
    `처리 상태: ${triageLabel(detail.triageStatus || 'open')}`,
    `관리자 메모(내부): ${detail.adminMemo || ''}`,
    `개선 반영 버전: ${detail.fixedInVersion || ''}`,
    '',
    consent
      ? [
          '[동의된 재현 데이터]',
          `요청: ${d.userRequest || ''}`,
          `계획: ${d.assistantPlan || ''}`,
          `범위: ${d.editScope || ''}`,
          `도구: ${d.toolsSummary || ''}`,
          `도구 결과: ${d.toolResults || ''}`,
          `변경: ${d.changeSummary || ''}`,
          `음표 diff: ${d.noteDiff || ''}`,
          `오류: ${d.error || ''} ${d.errorDetail || ''}`,
          `진단: ${d.diagnostics || ''}`,
          `stages: ${JSON.stringify(d.stages || [])}`
        ].join('\n')
      : '[편집 데이터 공유 비동의] 요청·변경·도구·오류 상세는 수집되지 않았습니다.'
  ];
  if (pre) pre.textContent = blocks.join('\n');
  if ($('assistantEvalTriageEdit')) $('assistantEvalTriageEdit').value = detail.triageStatus || 'open';
  if ($('assistantEvalMemoEdit')) $('assistantEvalMemoEdit').value = detail.adminMemo || '';
  if ($('assistantEvalFixedEdit')) $('assistantEvalFixedEdit').value = detail.fixedInVersion || '';
}

async function reload() {
  setMsg('불러오는 중…');
  try {
    const payload = filterPayload();
    const data = await callFn('adminListAssistantEvaluations', payload);
    if (!data || !data.ok) throw new Error((data && data.message) || '목록 실패');
    cache = data.evaluations || [];
    renderStats(data.stats);
    renderRows(cache);
    setMsg(`불러옴 ${cache.length}건 (통계는 테스트 제외 기준)`);
  } catch (err) {
    setMsg(err.message || String(err), true);
  }
}

async function exportJson(mode) {
  setMsg('내보내는 중…');
  try {
    const payload = filterPayload();
    payload.limit = 2000;
    if (mode === 'down') payload.vote = 'down';
    if (mode === 'open') payload.triageStatus = 'open';
    if (mode === 'selected') {
      const ids = selectedIds();
      if (!ids.length) throw new Error('선택된 평가가 없습니다.');
      payload.ids = ids;
      payload.includeOps = true;
    }
    if (mode === 'all') {
      payload.vote = 'all';
      payload.triageStatus = '';
      payload.editor = '';
      payload.model = '';
      payload.version = '';
      payload.reason = '';
      payload.q = '';
      payload.fromMs = 0;
      payload.toMs = 0;
    }
    const data = await callFn('adminExportAssistantEvaluations', payload);
    if (!data || !data.ok) throw new Error((data && data.message) || '내보내기 실패');
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `assistant-evaluations-${mode || 'filter'}-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
    setMsg(`내보냄 ${data.count || 0}건 (${mode || 'filter'})`);
  } catch (err) {
    setMsg(err.message || String(err), true);
  }
}

async function saveTriage() {
  if (!activeId) {
    setMsg('상세에서 평가를 먼저 선택하세요.', true);
    return;
  }
  try {
    const data = await callFn('adminUpdateAssistantEvaluation', {
      id: activeId,
      triageStatus: ($('assistantEvalTriageEdit') || {}).value || 'open',
      adminMemo: ($('assistantEvalMemoEdit') || {}).value || '',
      fixedInVersion: ($('assistantEvalFixedEdit') || {}).value || ''
    });
    if (!data || !data.ok) throw new Error((data && data.message) || '저장 실패');
    const idx = cache.findIndex((r) => r.id === activeId);
    if (idx >= 0) cache[idx] = data.evaluation;
    renderRows(cache);
    showDetail(activeId);
    setMsg('처리 상태 저장됨');
  } catch (err) {
    setMsg(err.message || String(err), true);
  }
}

function bind() {
  const section = $('adminAssistantEvalSection');
  if (!section || section.dataset.bound === '1') return;
  section.dataset.bound = '1';
  $('assistantEvalReload')?.addEventListener('click', reload);
  $('assistantEvalExport')?.addEventListener('click', () => exportJson('filter'));
  $('assistantEvalExportAll')?.addEventListener('click', () => exportJson('all'));
  $('assistantEvalExportDown')?.addEventListener('click', () => exportJson('down'));
  $('assistantEvalExportOpen')?.addEventListener('click', () => exportJson('open'));
  $('assistantEvalExportSelected')?.addEventListener('click', () => exportJson('selected'));
  $('assistantEvalSaveTriage')?.addEventListener('click', saveTriage);
  ['assistantEvalVoteFilter', 'assistantEvalEditorFilter', 'assistantEvalReasonFilter', 'assistantEvalTriageFilter', 'assistantEvalIncludeOps']
    .forEach((id) => $(id)?.addEventListener('change', reload));
  ['assistantEvalModelFilter', 'assistantEvalVersionFilter', 'assistantEvalQuery', 'assistantEvalFrom', 'assistantEvalTo']
    .forEach((id) => $(id)?.addEventListener('change', reload));
  section.addEventListener('click', (ev) => {
    const btn = ev.target && ev.target.closest ? ev.target.closest('[data-eval-detail]') : null;
    if (!btn) return;
    showDetail(btn.getAttribute('data-eval-detail'));
  });

  const mo = new MutationObserver(() => {
    if (!section.hidden && cache.length === 0) reload().catch(() => {});
  });
  mo.observe(section, { attributes: true, attributeFilter: ['hidden'] });
}

bind();
document.addEventListener('DOMContentLoaded', bind);
