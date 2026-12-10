/**
 * Official support ticket create from AI session (independent ticket).
 * AI transcript stays on the AI session; ticket gets intake summary + reference only.
 */
'use strict';

const admin = require('firebase-admin');

const CHANNEL = {
  AI: 'ai',
  OFFICIAL: 'official'
};

function httpError(status, message, code) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

function isAiChannel(ticket) {
  if (!ticket || typeof ticket !== 'object') return false;
  if (ticket.channel === CHANNEL.AI) return true;
  if (ticket.channel === CHANNEL.OFFICIAL) return false;
  // Legacy unclassified: treat pure AI-mode (never handed to human) as AI channel.
  const mode = String(ticket.conversationMode || 'ai');
  return mode === 'ai' || mode === 'closed';
}

async function loadRecentReplies(db, ticketId, limit = 40) {
  const snap = await db
    .collection('supportTickets')
    .doc(ticketId)
    .collection('replies')
    .orderBy('createdAt', 'asc')
    .limit(limit)
    .get();
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}

function buildIntakeSummary(ticket, replies) {
  const lines = [];
  const title = String((ticket && ticket.title) || '').trim();
  const content = String((ticket && ticket.content) || '').trim();
  if (title) lines.push(`제목: ${title.slice(0, 120)}`);
  if (content && content !== title) lines.push(`최초 문의: ${content.slice(0, 400)}`);
  const recent = (replies || []).slice(-10);
  for (const r of recent) {
    const role = String(r.role || 'user');
    if (role === 'ai') {
      lines.push(`AI: ${String(r.content || '').slice(0, 220)}`);
    } else if (role === 'user' && r.messageType !== 'system') {
      lines.push(`사용자: ${String(r.content || '').slice(0, 220)}`);
    }
  }
  return lines.join('\n').slice(0, 3500);
}

/**
 * Create an independent official ticket from an AI chat session.
 * Idempotent via clientRequestId and existing handedOffToTicketId.
 */
async function createOfficialFromAi(db, user, body, { callLlm } = {}) {
  const aiSessionId = String((body && (body.aiSessionId || body.ticketId)) || '').trim();
  const clientRequestId = String((body && body.clientRequestId) || '').trim().slice(0, 80);
  const title = String((body && body.title) || '').trim().slice(0, 120);
  const content = String((body && body.content) || '').trim().slice(0, 8000);
  const category = String((body && body.category) || 'other').trim().slice(0, 40) || 'other';
  const includeSummary = body && body.includeAiSummary !== false;

  if (!aiSessionId) throw httpError(400, 'AI 세션이 필요합니다.', 'AI_SESSION_REQUIRED');
  if (!title || !content) throw httpError(400, '제목과 내용을 입력해 주세요.', 'FIELDS_REQUIRED');

  const aiRef = db.collection('supportTickets').doc(aiSessionId);
  const aiSnap = await aiRef.get();
  if (!aiSnap.exists) throw httpError(404, 'AI 상담을 찾을 수 없습니다.', 'NOT_FOUND');
  const ai = aiSnap.data() || {};
  if (ai.uid !== user.uid) throw httpError(403, 'Forbidden', 'FORBIDDEN');
  if (ai.channel === CHANNEL.OFFICIAL) {
    throw httpError(400, '이미 공식 문의입니다.', 'NOT_AI_SESSION');
  }

  // Idempotent: already handed off
  if (ai.handedOffToTicketId) {
    return {
      ok: true,
      alreadyExists: true,
      ticketId: ai.handedOffToTicketId,
      aiSessionId
    };
  }

  if (clientRequestId) {
    const dedupRef = db.collection('supportHandoffDedup').doc(`${user.uid}_${clientRequestId}`.slice(0, 700));
    const dedupSnap = await dedupRef.get();
    if (dedupSnap.exists) {
      const prev = dedupSnap.data() || {};
      return {
        ok: true,
        alreadyExists: true,
        ticketId: prev.ticketId || '',
        aiSessionId
      };
    }
  }

  const replies = await loadRecentReplies(db, aiSessionId, 40);
  let intakeSummary = includeSummary ? buildIntakeSummary(ai, replies) : '';
  if (includeSummary && typeof callLlm === 'function') {
    try {
      const llm = await callLlm(
        'Summarize this MidiAI Studio AI chat for a human support agent in Korean. Short bullets: 문제, 사용자가 확인한 내용, AI가 안내한 내용, 미해결 사항. Do not invent facts. Do not include internal field names.',
        intakeSummary.slice(0, 5000)
      );
      if (llm) intakeSummary = String(llm).slice(0, 2500);
    } catch (_) { /* keep heuristic summary */ }
  }

  const now = admin.firestore.FieldValue.serverTimestamp();
  const ticketRef = db.collection('supportTickets').doc();

  const batch = db.batch();
  batch.set(ticketRef, {
    uid: user.uid,
    email: user.email || '',
    displayName: user.displayName || user.name || '',
    category,
    appVersion: String((body && body.appVersion) || '').trim().slice(0, 40),
    os: String((body && body.os) || '').trim().slice(0, 40),
    title,
    content,
    status: 'open',
    private: true,
    attachments: Array.isArray(body && body.attachments) ? body.attachments.slice(0, 5) : [],
    channel: CHANNEL.OFFICIAL,
    conversationMode: 'waiting_human',
    linkedAiSessionId: aiSessionId,
    aiIntakeSummary: intakeSummary || null,
    aiSummary: intakeSummary || null,
    aiSummaryUpdatedAt: intakeSummary ? now : null,
    handoffClientRequestId: clientRequestId || null,
    humanRequestedAt: now,
    lastMessage: content.slice(0, 120),
    lastMessageAt: now,
    lastSender: 'user',
    adminRead: false,
    adminNotified: false,
    adminNotifyKind: 'ticket',
    adminNotifyAt: now,
    createdAt: now,
    updatedAt: now
  });

  // Keep AI session separate — mark handoff link only; do not convert to waiting_human.
  batch.set(
    aiRef,
    {
      channel: CHANNEL.AI,
      handedOffToTicketId: ticketRef.id,
      handedOffAt: now,
      updatedAt: now,
      lastMessage: '공식 문의로 연결됨',
      lastMessageAt: now,
      lastSender: 'system'
    },
    { merge: true }
  );

  // System note on AI session only (not duplicated into official thread as AI answer)
  batch.set(aiRef.collection('replies').doc(), {
    uid: user.uid,
    role: 'user',
    displayName: user.displayName || '',
    content: `공식 1:1 문의가 생성되었습니다. (문의 ID: ${ticketRef.id})`,
    messageType: 'system',
    createdAt: now
  });

  if (clientRequestId) {
    batch.set(
      db.collection('supportHandoffDedup').doc(`${user.uid}_${clientRequestId}`.slice(0, 700)),
      {
        uid: user.uid,
        clientRequestId,
        ticketId: ticketRef.id,
        aiSessionId,
        createdAt: now
      }
    );
  }

  await batch.commit();

  return {
    ok: true,
    ticketId: ticketRef.id,
    aiSessionId,
    intakeSummary: intakeSummary || ''
  };
}

function createHandlers({ cors, requireUser, callLlm }) {
  async function supportCreateOfficialFromAi(req, res) {
    if (cors(req, res)) return;
    if (req.method !== 'POST') return res.status(405).json({ ok: false, message: 'POST only' });
    try {
      const user = await requireUser(req);
      const db = admin.firestore();
      const out = await createOfficialFromAi(db, user, req.body || {}, { callLlm });
      return res.json(out);
    } catch (err) {
      return res.status(err.status || 500).json({
        ok: false,
        code: err.code || '',
        message: err.message || '공식 문의 생성에 실패했습니다.'
      });
    }
  }

  return { supportCreateOfficialFromAi, CHANNEL, isAiChannel, createOfficialFromAi };
}

module.exports = {
  CHANNEL,
  isAiChannel,
  createOfficialFromAi,
  createHandlers
};
