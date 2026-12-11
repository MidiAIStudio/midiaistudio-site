/**
 * Admin: AI Assistant thumbs evaluations (local site code).
 * Requires Cloud Functions deploy (submit/list/export) — ops approval separate.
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
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function renderStats(stats) {
  const box = $('assistantEvalStats');
  if (!box) return;
  const s = stats || {};
  box.innerHTML = [
    ['총 평가', s.count ?? 0],
    ['좋아요', s.up ?? 0],
    ['싫어요', s.down ?? 0],
    ['긍정률 %', s.upRate == null ? '—' : s.upRate]
  ].map(([k, v]) => `<div class="card" style="padding:12px;border:1px solid var(--line,#2a3542);border-radius:10px"><div class="muted small">${esc(k)}</div><b style="font-size:20px">${esc(v)}</b></div>`).join('');

  const reasons = s.reasons || {};
  const reasonEl = $('assistantEvalReasonBox');
  if (reasonEl) {
    const keys = Object.keys(reasons);
    reasonEl.textContent = keys.length
      ? ('불만족 사유: ' + keys.map((k) => `${k}=${reasons[k]}`).join(', '))
      : '불만족 사유: —';
  }
  const models = s.byModel || {};
  const modelEl = $('assistantEvalModelBox');
  if (modelEl) {
    const lines = Object.keys(models).slice(0, 12).map((m) => {
      const row = models[m] || {};
      return `${m}: 👍${row.up || 0} 👎${row.down || 0}`;
    });
    modelEl.textContent = lines.length ? ('모델별: ' + lines.join(' · ')) : '모델별: —';
  }
}

function renderRows(rows) {
  const tb = $('assistantEvalTbody');
  if (!tb) return;
  if (!rows || !rows.length) {
    tb.innerHTML = '<tr><td colspan="7" class="muted">평가 없음</td></tr>';
    return;
  }
  tb.innerHTML = rows.map((r) => {
    const vote = r.vote === 'down' ? '👎' : '👍';
    const delta = r.notesDelta || {};
    return `<tr data-eval-id="${esc(r.id)}">
      <td class="muted">${esc(r.createdAt || '')}</td>
      <td>${vote}</td>
      <td>${esc(r.outcome || '')}</td>
      <td>${esc((r.provider || '') + ' / ' + (r.model || ''))}</td>
      <td class="muted">${esc(r.appVersion || '')}</td>
      <td>${esc(r.reason || r.comment || '')}</td>
      <td><button type="button" class="mini-btn secondary" data-eval-detail="${esc(r.id)}">보기</button></td>
    </tr>
    <tr hidden data-eval-json="${esc(r.id)}"><td colspan="7"><pre style="white-space:pre-wrap;margin:0">${esc(JSON.stringify({
      ...r,
      // defensive: never echo secrets if present
      apiKey: undefined,
      idToken: undefined,
      refreshToken: undefined
    }, null, 2))}</pre><div class="muted small">delta +${delta.added || 0} ~${delta.modified || 0} −${delta.removed || 0} · consent=${!!r.detailConsent}</div></td></tr>`;
  }).join('');
}

let cache = [];

async function reload() {
  setMsg('불러오는 중…');
  try {
    const vote = ($('assistantEvalVoteFilter') || {}).value || 'all';
    const data = await callFn('adminListAssistantEvaluations', { limit: 300, vote });
    if (!data || !data.ok) throw new Error((data && data.message) || '목록 실패');
    cache = data.evaluations || [];
    renderStats(data.stats);
    renderRows(cache);
    setMsg(`불러옴 ${cache.length}건`);
  } catch (err) {
    setMsg(err.message || String(err), true);
  }
}

async function exportJson() {
  setMsg('내보내는 중…');
  try {
    const data = await callFn('adminExportAssistantEvaluations', { limit: 2000 });
    if (!data || !data.ok) throw new Error((data && data.message) || '내보내기 실패');
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `assistant-evaluations-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
    setMsg(`내보냄 ${data.count || 0}건`);
  } catch (err) {
    setMsg(err.message || String(err), true);
  }
}

function bind() {
  const section = $('adminAssistantEvalSection');
  if (!section || section.dataset.bound === '1') return;
  section.dataset.bound = '1';
  $('assistantEvalReload')?.addEventListener('click', reload);
  $('assistantEvalExport')?.addEventListener('click', exportJson);
  $('assistantEvalVoteFilter')?.addEventListener('change', reload);
  section.addEventListener('click', (ev) => {
    const btn = ev.target && ev.target.closest ? ev.target.closest('[data-eval-detail]') : null;
    if (!btn) return;
    const id = btn.getAttribute('data-eval-detail');
    const row = section.querySelector(`[data-eval-json="${CSS.escape(id)}"]`);
    if (row) row.hidden = !row.hidden;
    const detail = cache.find((r) => r.id === id);
    const pre = $('assistantEvalDetail');
    if (pre && detail) pre.textContent = JSON.stringify(detail, null, 2);
  });

  const mo = new MutationObserver(() => {
    if (!section.hidden && cache.length === 0) reload().catch(() => {});
  });
  mo.observe(section, { attributes: true, attributeFilter: ['hidden'] });
}

bind();
document.addEventListener('DOMContentLoaded', bind);
