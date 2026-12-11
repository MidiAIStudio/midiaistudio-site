'use strict';

/**
 * AI Assistant user evaluations (thumbs up/down).
 * Writes go through Cloud Functions only (Admin SDK).
 * Ops deploy requires separate approval — code lands here first.
 *
 * Collection: assistantEvaluations/{uid}_{clientTurnId}
 * Never stores API keys or auth tokens.
 */

const TURN_ID_RE = /^[A-Za-z0-9_-]{8,80}$/;
const VOTE_SET = new Set(['up', 'down']);
const OUTCOME_SET = new Set([
  'ok', 'error', 'cancelled', 'preview', 'applied', 'discarded',
  'edit_skip', 'analysis', 'unknown'
]);
const REASON_SET = new Set([
  '', 'wrong_edit', 'incomplete', 'slow', 'crash', 'unclear', 'other'
]);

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
      let reason = String(body.reason || '').trim().toLowerCase();
      if (!REASON_SET.has(reason)) reason = 'other';
      if (vote === 'up') reason = '';
      const comment = clip(body.comment || '', 2000);
      const detailConsent = !!body.detailConsent;
      const editor = clip(body.editor || '', 64);
      const provider = clip(body.provider || '', 64);
      const model = clip(body.model || '', 120);
      const appVersion = clip(body.appVersion || '', 80);
      const channel = clip(body.channel || 'studio', 32);
      const notesDelta = {
        added: Number(body.added) || 0,
        modified: Number(body.modified) || 0,
        removed: Number(body.removed) || 0
      };
      // Ops/verify traffic: channel ops_verify or opsTest=true → excluded from user stats.
      const opsTest = !!body.opsTest || channel === 'ops_verify' || /^\[OPS_TEST\]/i.test(comment);
      const excludeFromStats = opsTest || !!body.excludeFromStats;
      const docId = `${user.uid}_${clientTurnId}`.slice(0, 700);
      const ref = db.collection('assistantEvaluations').doc(docId);

      const detail = detailConsent
        ? stripSecrets({
            userRequest: clip(body.userRequest || '', 2000),
            stages: Array.isArray(body.stages) ? body.stages.slice(0, 40).map((s) => clip(s, 120)) : [],
            toolsSummary: clip(body.toolsSummary || '', 1000),
            error: clip(body.error || '', 1000),
            errorDetail: clip(body.errorDetail || '', 2000),
            diagnostics: clip(body.diagnostics || '', 1000),
            changeSummary: clip(body.changeSummary || '', 2000)
          })
        : null;

      const result = await db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        const nowMs = Date.now();
        const patch = {
          vote,
          reason,
          comment,
          detailConsent,
          outcome,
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
          // One doc per turn (no second evaluation). Same turn may change vote/reason/comment.
          tx.set(ref, patch, { merge: true });
          return { updated: true, id: docId };
        }
        const row = {
          id: docId,
          uid: user.uid,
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

  function buildStats(rows) {
    const hist = { up: 0, down: 0 };
    const reasons = {};
    const byModel = {};
    const byVersion = {};
    let excluded = 0;
    rows.forEach((r) => {
      if (r.excludeFromStats || r.opsTest) {
        excluded += 1;
        return;
      }
      const v = r.vote === 'down' ? 'down' : 'up';
      hist[v] += 1;
      if (v === 'down') {
        const key = r.reason || 'other';
        reasons[key] = (reasons[key] || 0) + 1;
      }
      const m = r.model || '(unknown)';
      byModel[m] = byModel[m] || { up: 0, down: 0 };
      byModel[m][v] += 1;
      const ver = r.appVersion || '(unknown)';
      byVersion[ver] = byVersion[ver] || { up: 0, down: 0 };
      byVersion[ver][v] += 1;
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
      byVersion
    };
  }

  async function adminListAssistantEvaluations(req, res) {
    if (cors(req, res)) return;
    if (req.method !== 'POST' && req.method !== 'GET') {
      return res.status(405).json({ ok: false, message: 'GET or POST' });
    }
    try {
      await requireAdmin(req);
      const body = req.method === 'GET' ? (req.query || {}) : parseBody(req);
      const limit = Math.min(Math.max(parseInt(body.limit || '200', 10) || 200, 1), 1000);
      const vote = String(body.vote || 'all').toLowerCase();
      const fetchLimit = vote === 'up' || vote === 'down' ? Math.min(limit * 3, 1000) : limit;
      const snap = await db.collection('assistantEvaluations').orderBy('createdAtMs', 'desc').limit(fetchLimit).get();
      let evaluations = snap.docs.map((d) => {
        const data = d.data() || {};
        return {
          id: d.id,
          ...data,
          createdAt: data.createdAt && data.createdAt.toDate
            ? data.createdAt.toDate().toISOString()
            : (data.createdAtMs ? new Date(data.createdAtMs).toISOString() : null)
        };
      });
      if (vote === 'up' || vote === 'down') {
        evaluations = evaluations.filter((r) => r.vote === vote).slice(0, limit);
      }
      return res.json({ ok: true, stats: buildStats(evaluations), evaluations });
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
      const evaluations = snap.docs.map((d) => {
        const data = d.data() || {};
        const row = { id: d.id, ...data };
        if (row.createdAt && row.createdAt.toDate) row.createdAt = row.createdAt.toDate().toISOString();
        return row;
      });
      return res.json({ ok: true, exportedAt: new Date().toISOString(), count: evaluations.length, evaluations });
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

  return {
    submitAssistantEvaluation,
    adminListAssistantEvaluations,
    adminExportAssistantEvaluations
  };
}

module.exports = { createHandlers };
