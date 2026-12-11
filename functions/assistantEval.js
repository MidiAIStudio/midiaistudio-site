'use strict';

/**
 * AI Assistant user evaluations (thumbs up/down).
 * Writes go through Cloud Functions only (Admin SDK).
 *
 * Collection: assistantEvaluations/{uid}_{clientTurnId}
 * Never stores API keys or auth tokens.
 * Backward compatible with single `reason` string payloads.
 */

const TURN_ID_RE = /^[A-Za-z0-9_-]{8,80}$/;
const VOTE_SET = new Set(['up', 'down']);
const OUTCOME_SET = new Set([
  'ok', 'error', 'cancelled', 'preview', 'applied', 'discarded',
  'edit_skip', 'analysis', 'unknown'
]);
const REASON_SET = new Set([
  '', 'wrong_edit', 'incomplete', 'quality', 'damaged_original', 'misunderstood',
  'slow', 'crash', 'unclear', 'other'
]);
const TRIAGE_SET = new Set(['open', 'analyzing', 'planned', 'done']);
const MODE_SET = new Set(['ask', 'edit', 'agent', '']);

function httpError(status, code, message) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

function clip(s, n) {
  const t = String(s == null ? '' : s);
  return t.length > n ? t.slice(0, n) : t;
}

function stripSecrets(obj) {
  if (!obj || typeof obj !== 'object') return {};
  const ban = /api[_-]?key|authorization|bearer|refresh[_-]?token|id[_-]?token|password|secret/i;
  const out = {};
  Object.keys(obj).forEach((k) => {
    if (ban.test(k)) return;
    const v = obj[k];
    if (typeof v === 'string') out[k] = clip(v, 4000);
    else if (typeof v === 'number' || typeof v === 'boolean') out[k] = v;
    else if (Array.isArray(v)) out[k] = v.slice(0, 40).map((x) => (typeof x === 'string' ? clip(x, 200) : x));
    else if (v && typeof v === 'object') out[k] = stripSecrets(v);
  });
  return out;
}

function parseBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.rawBody === 'string') {
    try { return JSON.parse(req.rawBody || '{}'); } catch (_) { return {}; }
  }
  return {};
}

function normalizeReasons(body, vote) {
  const out = [];
  const seen = new Set();
  const push = (raw) => {
    let r = String(raw || '').trim().toLowerCase();
    if (r === 'unclear') r = 'misunderstood';
    if (!REASON_SET.has(r) || !r) return;
    if (seen.has(r)) return;
    seen.add(r);
    out.push(r);
  };
  if (Array.isArray(body.reasons)) body.reasons.forEach(push);
  push(body.reason);
  if (vote === 'up') return [];
  return out.slice(0, 8);
}

function createHandlers({ db, admin, cors, requireUser, requireAdmin }) {
  async function submitAssistantEvaluation(req, res) {
    if (cors(req, res)) return;
    if (req.method !== 'POST') return res.status(405).json({ ok: false, code: 'METHOD', message: 'POST only' });
    try {
      const user = await requireUser(req);
      const body = parseBody(req);
      const clientTurnId = String(body.clientTurnId || '').trim();
      if (!TURN_ID_RE.test(clientTurnId)) {
        throw httpError(400, 'TURN_ID_INVALID', 'clientTurnId 형식이 올바르지 않습니다.');
      }
      const vote = String(body.vote || '').trim().toLowerCase();
      if (!VOTE_SET.has(vote)) throw httpError(400, 'VOTE_INVALID', 'vote는 up 또는 down 이어야 합니다.');
      let outcome = String(body.outcome || 'unknown').trim().toLowerCase();
      if (!OUTCOME_SET.has(outcome)) outcome = 'unknown';
      const reasons = normalizeReasons(body, vote);
      const reason = reasons[0] || '';
      const comment = clip(body.comment || '', 2000);
      if (vote === 'down' && reasons.length === 0 && !comment) {
        // Allow empty reasons only when comment present OR caller sends explicit empty (legacy).
        // Keep permissive for change-eval flows that clear then resubmit.
      }
      const detailConsent = !!body.detailConsent;
      const editor = clip(body.editor || '', 64);
      const provider = clip(body.provider || '', 64);
      const model = clip(body.model || '', 120);
      const appVersion = clip(body.appVersion || '', 80);
      const channel = clip(body.channel || 'studio', 32);
      let mode = String(body.mode || '').trim().toLowerCase();
      if (!MODE_SET.has(mode)) mode = '';
      const workType = clip(body.workType || outcome || '', 64);
      const applied = body.applied === true || body.applied === false
        ? !!body.applied
        : (outcome === 'applied');
      const durationMs = Math.max(0, Math.min(Number(body.durationMs) || 0, 3600000));
      const notesDelta = {
        added: Number(body.added) || 0,
        modified: Number(body.modified) || 0,
        removed: Number(body.removed) || 0
      };
      const opsTest = !!body.opsTest || channel === 'ops_verify' || /^\[OPS_TEST\]/i.test(comment);
      const excludeFromStats = opsTest || !!body.excludeFromStats;
      const docId = `${user.uid}_${clientTurnId}`.slice(0, 700);
      const ref = db.collection('assistantEvaluations').doc(docId);

      const detail = detailConsent
        ? stripSecrets({
            userRequest: clip(body.userRequest || '', 2000),
            assistantPlan: clip(body.assistantPlan || body.plan || '', 4000),
            editScope: clip(body.editScope || '', 1000),
            stages: Array.isArray(body.stages) ? body.stages.slice(0, 40).map((s) => clip(s, 120)) : [],
            toolsSummary: clip(body.toolsSummary || '', 1000),
            toolResults: clip(body.toolResults || '', 4000),
            error: clip(body.error || '', 1000),
            errorDetail: clip(body.errorDetail || '', 2000),
            diagnostics: clip(body.diagnostics || '', 1000),
            changeSummary: clip(body.changeSummary || '', 2000),
            noteDiff: clip(body.noteDiff || '', 4000)
          })
        : null;

      const result = await db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        const nowMs = Date.now();
        const patch = {
          vote,
          reason,
          reasons,
          comment,
          detailConsent,
          outcome,
          workType,
          mode,
          applied,
          durationMs,
          editor,
          provider,
          model,
          appVersion,
          channel,
          assistantBeta: true,
          client: 'MidiAIStudio',
          clientTurnId,
          notesDelta,
          detail,
          excludeFromStats,
          opsTest,
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          updatedAtMs: nowMs
        };
        if (snap.exists) {
          tx.set(ref, patch, { merge: true });
          return { updated: true, id: docId };
        }
        const row = {
          id: docId,
          uid: user.uid,
          triageStatus: 'open',
          adminMemo: '',
          fixedInVersion: '',
          createdAt: admin.firestore.FieldValue.serverTimestamp(),
          createdAtMs: nowMs,
          ...patch
        };
        tx.set(ref, row);
        return { updated: false, id: docId };
      });

      return res.status(result.updated ? 200 : 201).json({
        ok: true,
        evaluationId: result.id,
        updated: !!result.updated
      });
    } catch (err) {
      const status = err.status || 500;
      console.error('submitAssistantEvaluation', err && err.message ? err.message : err);
      return res.status(status).json({
        ok: false,
        code: err.code || 'ERROR',
        message: err.message || 'submitAssistantEvaluation failed'
      });
    }
  }

  function bumpReasonMap(map, reasons, legacyReason) {
    const list = Array.isArray(reasons) && reasons.length ? reasons : (legacyReason ? [legacyReason] : []);
    list.forEach((raw) => {
      let key = String(raw || 'other');
      if (key === 'unclear') key = 'misunderstood';
      if (!key) key = 'other';
      map[key] = (map[key] || 0) + 1;
    });
  }

  function buildStats(rows) {
    const hist = { up: 0, down: 0 };
    const reasons = {};
    const byModel = {};
    const byVersion = {};
    const byEditor = {};
    const byOutcome = {};
    const byTriage = { open: 0, analyzing: 0, planned: 0, done: 0 };
    let excluded = 0;
    rows.forEach((r) => {
      if (r.excludeFromStats || r.opsTest) {
        excluded += 1;
        return;
      }
      const v = r.vote === 'down' ? 'down' : 'up';
      hist[v] += 1;
      if (v === 'down') bumpReasonMap(reasons, r.reasons, r.reason);
      const m = r.model || '(unknown)';
      byModel[m] = byModel[m] || { up: 0, down: 0 };
      byModel[m][v] += 1;
      const ver = r.appVersion || '(unknown)';
      byVersion[ver] = byVersion[ver] || { up: 0, down: 0 };
      byVersion[ver][v] += 1;
      const ed = r.editor || '(unknown)';
      byEditor[ed] = byEditor[ed] || { up: 0, down: 0 };
      byEditor[ed][v] += 1;
      const oc = r.outcome || r.workType || 'unknown';
      byOutcome[oc] = byOutcome[oc] || { up: 0, down: 0 };
      byOutcome[oc][v] += 1;
      const tr = TRIAGE_SET.has(r.triageStatus) ? r.triageStatus : 'open';
      byTriage[tr] = (byTriage[tr] || 0) + 1;
    });
    const total = hist.up + hist.down;
    return {
      count: total,
      up: hist.up,
      down: hist.down,
      upRate: total ? Math.round((hist.up / total) * 1000) / 10 : null,
      excludedFromStats: excluded,
      reasons,
      byModel,
      byVersion,
      byEditor,
      byOutcome,
      byTriage
    };
  }

  function rowFromDoc(d) {
    const data = d.data() || {};
    const createdAt = data.createdAt && data.createdAt.toDate
      ? data.createdAt.toDate().toISOString()
      : (data.createdAtMs ? new Date(data.createdAtMs).toISOString() : null);
    const updatedAt = data.updatedAt && data.updatedAt.toDate
      ? data.updatedAt.toDate().toISOString()
      : (data.updatedAtMs ? new Date(data.updatedAtMs).toISOString() : null);
    return {
      id: d.id,
      ...data,
      reasons: Array.isArray(data.reasons) ? data.reasons : (data.reason ? [data.reason] : []),
      triageStatus: TRIAGE_SET.has(data.triageStatus) ? data.triageStatus : 'open',
      createdAt,
      updatedAt
    };
  }

  function applyClientFilters(rows, body) {
    let out = rows.slice();
    const vote = String(body.vote || 'all').toLowerCase();
    if (vote === 'up' || vote === 'down') out = out.filter((r) => r.vote === vote);
    const includeOps = body.includeOps === true || body.includeOps === '1' || body.includeOps === 'true';
    if (!includeOps) out = out.filter((r) => !(r.excludeFromStats || r.opsTest));
    const editor = String(body.editor || '').trim();
    if (editor) out = out.filter((r) => String(r.editor || '') === editor);
    const model = String(body.model || '').trim();
    if (model) out = out.filter((r) => String(r.model || '').includes(model));
    const version = String(body.version || body.appVersion || '').trim();
    if (version) out = out.filter((r) => String(r.appVersion || '').includes(version));
    const reason = String(body.reason || '').trim().toLowerCase();
    if (reason) {
      out = out.filter((r) => {
        const list = Array.isArray(r.reasons) ? r.reasons : [];
        return list.includes(reason) || r.reason === reason;
      });
    }
    const triage = String(body.triageStatus || body.triage || '').trim().toLowerCase();
    if (triage && TRIAGE_SET.has(triage)) out = out.filter((r) => (r.triageStatus || 'open') === triage);
    const q = String(body.q || body.query || '').trim().toLowerCase();
    if (q) {
      out = out.filter((r) => String(r.comment || '').toLowerCase().includes(q)
        || String((r.detail && r.detail.userRequest) || '').toLowerCase().includes(q));
    }
    const fromMs = Number(body.fromMs) || 0;
    const toMs = Number(body.toMs) || 0;
    if (fromMs > 0) out = out.filter((r) => Number(r.createdAtMs || 0) >= fromMs);
    if (toMs > 0) out = out.filter((r) => Number(r.createdAtMs || 0) <= toMs);
    return out;
  }

  async function adminListAssistantEvaluations(req, res) {
    if (cors(req, res)) return;
    if (req.method !== 'POST' && req.method !== 'GET') {
      return res.status(405).json({ ok: false, message: 'GET or POST' });
    }
    try {
      await requireAdmin(req);
      const body = req.method === 'GET' ? (req.query || {}) : parseBody(req);
      const limit = Math.min(Math.max(parseInt(body.limit || '300', 10) || 300, 1), 1000);
      const snap = await db.collection('assistantEvaluations').orderBy('createdAtMs', 'desc').limit(1000).get();
      let evaluations = snap.docs.map(rowFromDoc);
      const stats = buildStats(evaluations);
      evaluations = applyClientFilters(evaluations, body).slice(0, limit);
      return res.json({ ok: true, stats, evaluations });
    } catch (err) {
      const status = err.status || 500;
      console.error('adminListAssistantEvaluations', err && err.message ? err.message : err);
      return res.status(status).json({
        ok: false,
        code: err.code || 'ERROR',
        message: err.message || 'adminListAssistantEvaluations failed'
      });
    }
  }

  async function adminExportAssistantEvaluations(req, res) {
    if (cors(req, res)) return;
    if (req.method !== 'POST') return res.status(405).json({ ok: false, message: 'POST only' });
    try {
      await requireAdmin(req);
      const body = parseBody(req);
      const limit = Math.min(Math.max(parseInt(body.limit || '2000', 10) || 2000, 1), 5000);
      const snap = await db.collection('assistantEvaluations').orderBy('createdAtMs', 'desc').limit(limit).get();
      let evaluations = snap.docs.map(rowFromDoc);
      evaluations = applyClientFilters(evaluations, body);
      if (Array.isArray(body.ids) && body.ids.length) {
        const want = new Set(body.ids.map((x) => String(x)));
        evaluations = evaluations.filter((r) => want.has(r.id));
      }
      const cursorPack = {
        schema: 'midiai.assistantEvaluation.v2',
        purpose: 'cursor_dev_analysis',
        note: 'Use for reproduction and regression checks. Do not auto-train models or auto-patch production.',
        exportedAt: new Date().toISOString(),
        count: evaluations.length,
        filters: {
          vote: body.vote || 'all',
          includeOps: !!(body.includeOps === true || body.includeOps === '1' || body.includeOps === 'true'),
          triageStatus: body.triageStatus || body.triage || '',
          editor: body.editor || '',
          model: body.model || '',
          version: body.version || body.appVersion || '',
          reason: body.reason || '',
          q: body.q || body.query || ''
        },
        evaluations: evaluations.map((r) => ({
          id: r.id,
          clientTurnId: r.clientTurnId,
          vote: r.vote,
          reasons: r.reasons || [],
          reason: r.reason || '',
          comment: r.comment || '',
          outcome: r.outcome,
          workType: r.workType || r.outcome,
          mode: r.mode || '',
          applied: !!r.applied,
          durationMs: r.durationMs || 0,
          editor: r.editor,
          provider: r.provider,
          model: r.model,
          appVersion: r.appVersion,
          notesDelta: r.notesDelta || {},
          detailConsent: !!r.detailConsent,
          detail: r.detailConsent ? (r.detail || null) : null,
          detailUnavailable: !r.detailConsent,
          triageStatus: r.triageStatus || 'open',
          adminMemo: r.adminMemo || '',
          fixedInVersion: r.fixedInVersion || '',
          createdAt: r.createdAt,
          updatedAt: r.updatedAt,
          opsTest: !!r.opsTest,
          excludeFromStats: !!r.excludeFromStats
        }))
      };
      return res.json({ ok: true, ...cursorPack });
    } catch (err) {
      const status = err.status || 500;
      console.error('adminExportAssistantEvaluations', err && err.message ? err.message : err);
      return res.status(status).json({
        ok: false,
        code: err.code || 'ERROR',
        message: err.message || 'adminExportAssistantEvaluations failed'
      });
    }
  }

  async function adminUpdateAssistantEvaluation(req, res) {
    if (cors(req, res)) return;
    if (req.method !== 'POST') return res.status(405).json({ ok: false, message: 'POST only' });
    try {
      await requireAdmin(req);
      const body = parseBody(req);
      const id = String(body.id || body.evaluationId || '').trim();
      if (!id) throw httpError(400, 'ID_REQUIRED', 'evaluation id required');
      const ref = db.collection('assistantEvaluations').doc(id);
      const snap = await ref.get();
      if (!snap.exists) throw httpError(404, 'NOT_FOUND', 'evaluation not found');
      const patch = {
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        updatedAtMs: Date.now()
      };
      if (body.triageStatus != null) {
        const t = String(body.triageStatus).trim().toLowerCase();
        if (!TRIAGE_SET.has(t)) throw httpError(400, 'TRIAGE_INVALID', 'invalid triageStatus');
        patch.triageStatus = t;
      }
      if (body.adminMemo != null) patch.adminMemo = clip(body.adminMemo, 4000);
      if (body.fixedInVersion != null) patch.fixedInVersion = clip(body.fixedInVersion, 80);
      await ref.set(patch, { merge: true });
      const next = rowFromDoc(await ref.get());
      return res.json({ ok: true, evaluation: next });
    } catch (err) {
      const status = err.status || 500;
      console.error('adminUpdateAssistantEvaluation', err && err.message ? err.message : err);
      return res.status(status).json({
        ok: false,
        code: err.code || 'ERROR',
        message: err.message || 'adminUpdateAssistantEvaluation failed'
      });
    }
  }

  return {
    submitAssistantEvaluation,
    adminListAssistantEvaluations,
    adminExportAssistantEvaluations,
    adminUpdateAssistantEvaluation
  };
}

module.exports = { createHandlers };
