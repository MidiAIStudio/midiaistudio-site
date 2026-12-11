/**
 * User/admin support chat close.
 * - Normal tickets: full transcript purge (ticket + replies). Does NOT touch payments/licenses.
 * - Bank deposit tickets: soft-close only — preserve ticket + bankTransferFields + counsel
 *   history so payment/admin visibility is never wiped by "close". Close alone never
 *   cancels purchase or grants product unless explicitly requested for unpaid pending.
 */
'use strict';

const admin = require('firebase-admin');

const BANK_TICKET_TYPES = new Set(['bank_transfer_deposit']);
const BANK_CATEGORIES = new Set(['bank_transfer']);

function isBankTransferTicket(ticket) {
  if (!ticket || typeof ticket !== 'object') return false;
  if (ticket.bankTransferFields) return true;
  if (BANK_CATEGORIES.has(String(ticket.category || ''))) return true;
  if (BANK_TICKET_TYPES.has(String(ticket.ticketType || ''))) return true;
  if (ticket.linkedBankTransferRequestId || ticket.bankTransferRequestId) return true;
  return false;
}

function linkedBankOrderId(ticket) {
  const bf = ticket && ticket.bankTransferFields;
  return String(
    (bf && bf.requestId) ||
      ticket.bankTransferRequestId ||
      ticket.linkedBankTransferRequestId ||
      ''
  ).trim();
}

async function isAdminUid(db, uid) {
  if (!uid) return false;
  try {
    const snap = await db.collection('users').doc(uid).get();
    const data = snap.exists ? snap.data() || {} : {};
    const role = String(data.role || '').toLowerCase();
    return role === 'admin' || role === 'developer' || role === 'staff';
  } catch (_) {
    return false;
  }
}

/**
 * Atomically remove supportTickets/{id} and all replies (Firestore subcollections
 * are NOT deleted by parent delete alone — use recursiveDelete).
 * Normal support only — never call for bank payment tickets.
 */
async function purgeSupportTicket(db, ticketRef, { uid, ticketId } = {}) {
  if (uid && ticketId) {
    try {
      const bucket = admin.storage().bucket();
      await bucket.deleteFiles({ prefix: `support/${uid}/${ticketId}/`, force: true });
    } catch (err) {
      console.warn('supportCloseTicket storage cleanup', err && err.message);
    }
  }

  await db.recursiveDelete(ticketRef);
}

function closeGuidanceForPaymentStatus(paymentStatus, { isAdmin } = {}) {
  const st = String(paymentStatus || '').toLowerCase();
  if (st === 'deposit_pending') {
    return {
      code: 'BANK_CLOSE_PENDING',
      message:
        '아직 입금 확인 대기 중인 구매 신청이 있습니다. 상담만 종료(신청 유지)하거나, 미입금이라면 구매 신청을 취소한 뒤 종료할 수 있습니다.',
      choices: ['keep_and_close', 'cancel_and_close']
    };
  }
  if (st === 'unverifiable') {
    return {
      code: 'BANK_CLOSE_UNVERIFIABLE',
      message: '입금 확인이 필요한 상태입니다. 추가 정보를 확인한 뒤 처리하거나, 관리자 확인 후 종료해 주세요.',
      choices: isAdmin ? ['acknowledge_and_close'] : ['wait']
    };
  }
  if (st === 'deposit_confirmed') {
    return {
      code: 'BANK_CLOSE_NEEDS_GRANT',
      message: '입금이 확인된 상태입니다. 지급(grant)을 먼저 진행해 주세요. 상담만 종료하려면 확인이 필요합니다.',
      choices: isAdmin ? ['acknowledge_and_close'] : ['wait']
    };
  }
  if (st === 'grant_failed') {
    return {
      code: 'BANK_CLOSE_GRANT_FAILED',
      message: '지급 처리 오류 상태입니다. 관리자 재지급(reprocess) 후 종료해 주세요.',
      choices: isAdmin ? ['acknowledge_and_close'] : ['wait']
    };
  }
  return null;
}

/**
 * Soft-close bank payment ticket: mark closed, keep doc + fields + replies.
 * Never purges. Never grants. Cancels purchase only when cancelPurchase=true and unpaid pending.
 */
async function softCloseBankTicket(db, ticketRef, ticket, ticketId, {
  actorUid,
  byAdmin,
  cancelPurchase,
  acknowledgeOpenPayment
} = {}) {
  const orderId = linkedBankOrderId(ticket);
  let paymentStatus = String(
    (ticket.bankTransferFields && ticket.bankTransferFields.status) || ''
  ).toLowerCase();
  let orderExists = false;
  let orderData = null;

  if (orderId) {
    const orderSnap = await db.collection('orders').doc(orderId).get();
    if (orderSnap.exists) {
      orderExists = true;
      orderData = orderSnap.data() || {};
      paymentStatus = String(orderData.status || paymentStatus || '').toLowerCase();
    }
  }

  const terminal =
    paymentStatus === 'completed' ||
    paymentStatus === 'cancelled' ||
    !paymentStatus ||
    !orderExists;

  const guidance = terminal ? null : closeGuidanceForPaymentStatus(paymentStatus, { isAdmin: byAdmin });

  if (guidance && !acknowledgeOpenPayment && !(cancelPurchase && paymentStatus === 'deposit_pending')) {
    const err = Object.assign(new Error(guidance.message), {
      status: 409,
      code: guidance.code,
      paymentStatus,
      orderId,
      ticketId,
      choices: guidance.choices,
      ticketExists: true
    });
    throw err;
  }

  let purchaseCancelled = false;
  if (cancelPurchase) {
    if (paymentStatus !== 'deposit_pending') {
      throw Object.assign(
        new Error('입금 확인 대기 상태가 아니면 구매 신청을 취소할 수 없습니다. 이미 확인·지급된 건은 고객지원에 문의해 주세요.'),
        { status: 409, code: 'CANCEL_NOT_ALLOWED', paymentStatus, orderId, ticketId }
      );
    }
    if (orderExists && orderId) {
      const bankTransfer = require('./bankTransfer');
      await bankTransfer.cancelBankTransferOrder(db, orderId, {
        actorUid,
        role: byAdmin ? 'admin' : 'user',
        memo: byAdmin ? 'ticket_close_cancel' : 'user_ticket_close_cancel',
        source: 'support_ticket_close'
      });
      purchaseCancelled = true;
      paymentStatus = 'cancelled';
    }
  }

  const now = admin.firestore.FieldValue.serverTimestamp();
  const patch = {
    status: 'closed',
    conversationMode: 'closed',
    closedAt: now,
    closedBy: actorUid || '',
    closedByAdmin: !!byAdmin,
    chatClosed: true,
    // Preserve payment linkage + fields; never wipe bankTransferFields.
    updatedAt: now
  };
  if (purchaseCancelled) {
    patch['bankTransferFields.status'] = 'cancelled';
  }
  await ticketRef.set(patch, { merge: true });

  console.info(
    'SUPPORT_BANK_TICKET_SOFT_CLOSED',
    JSON.stringify({
      event: 'support_bank_ticket_soft_closed',
      ticketId,
      orderId: orderId || null,
      paymentStatus: paymentStatus || null,
      purchaseCancelled,
      byAdmin: !!byAdmin
    })
  );

  return {
    ok: true,
    purged: false,
    softClosed: true,
    ticketId,
    orderId: orderId || '',
    paymentStatus: paymentStatus || '',
    purchaseCancelled,
    preservedPaymentRecord: true
  };
}

async function handleSupportCloseTicket(db, user, ticketId, options = {}) {
  const id = String(ticketId || '').trim();
  if (!id) throw Object.assign(new Error('ticketId required'), { status: 400 });

  const ticketRef = db.collection('supportTickets').doc(id);
  const snap = await ticketRef.get();
  if (!snap.exists) {
    return { ok: true, alreadyDeleted: true };
  }

  const ticket = snap.data() || {};
  const ownerUid = String(ticket.uid || '');
  const isOwner = ownerUid && ownerUid === user.uid;
  const adminOk = !isOwner && (await isAdminUid(db, user.uid));
  if (!isOwner && !adminOk) {
    throw Object.assign(new Error('Forbidden'), { status: 403 });
  }

  const cancelPurchase = options.cancelPurchase === true;
  const acknowledgeOpenPayment = options.acknowledgeOpenPayment === true;

  if (isBankTransferTicket(ticket)) {
    return softCloseBankTicket(db, ticketRef, ticket, id, {
      actorUid: user.uid,
      byAdmin: !!adminOk,
      cancelPurchase,
      acknowledgeOpenPayment
    });
  }

  await purgeSupportTicket(db, ticketRef, { uid: ownerUid || user.uid, ticketId: id });

  console.info(
    'SUPPORT_CHAT_CLOSED',
    JSON.stringify({
      event: 'support_chat_closed',
      count: 1,
      byAdmin: !!adminOk,
      reason: 'user_end_purge'
    })
  );

  return { ok: true, purged: true, ticketId: id };
}

function createSupportCloseHandlers({ db, cors, requireUser }) {
  async function supportCloseTicket(req, res) {
    if (cors(req, res)) return;
    if (req.method !== 'POST') return res.status(405).json({ ok: false, message: 'POST only' });
    try {
      const user = await requireUser(req);
      const ticketId = String(req.body?.ticketId || '').trim();
      const result = await handleSupportCloseTicket(db, user, ticketId, {
        cancelPurchase: req.body?.cancelPurchase === true,
        acknowledgeOpenPayment: req.body?.acknowledgeOpenPayment === true
      });
      return res.json(result);
    } catch (err) {
      const status = err.status || 500;
      console.error('supportCloseTicket', err && err.message);
      return res.status(status).json({
        ok: false,
        code: err.code || '',
        message: err.message || 'supportCloseTicket failed',
        paymentStatus: err.paymentStatus || '',
        orderId: err.orderId || '',
        ticketId: err.ticketId || '',
        choices: err.choices || undefined,
        ticketExists: err.ticketExists
      });
    }
  }

  return { supportCloseTicket };
}

module.exports = {
  createSupportCloseHandlers,
  handleSupportCloseTicket,
  purgeSupportTicket,
  softCloseBankTicket,
  isBankTransferTicket,
  linkedBankOrderId,
  closeGuidanceForPaymentStatus
};
