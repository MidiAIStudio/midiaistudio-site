/**
 * Support AI — RAG over curated MidiAI Studio Product Knowledge (server-side only).
 * Public replies retrieve only visibility:public + verification:verified docs.
 * Writes role:'ai' replies via Admin SDK. Clients cannot forge AI messages.
 */
const admin = require('firebase-admin');
const {
  retrieveKnowledge,
  knowledgeStats,
  detectLocale,
  DEFAULT_MIN_SCORE
} = require('./knowledge/loadKnowledge');
const {
  collectUserTurns,
  resolveConversationQuery
} = require('./knowledge/conversationContext');
const { resolveTurnQuery, RELATION } = require('./supportAiAgent/turnRelation');

const { runSupportAgent } = require('./supportAiAgent/runAgent');
const { loadState, mergeState, statePromptBlock } = require('./supportAiAgent/conversationState');
const { gateFinalAnswer } = require('./supportAiAgent/evidenceGate');
const {
  buildAuthoritativeContext,
  synthesizeAnswer,
  buildNoEvidenceFromState
} = require('./supportAiAgent/answerSynthesizer');
const {
  loadLivePatchPassages,
  loadLiveNoticePassages,
  loadLiveGuidePassages
} = require('./supportAiAgent/liveCms');
const {
  createPrivateSourceAdapter,
  sanitizeCustomerAnswer,
  CUSTOMER_SAFE_SYSTEM_RULES
} = require('./supportAiPrivateSource');
const { looksLikeSourceDump } = require('./supportAiPrivateSource/customerSafe');
const { synthesizeFromEvidence } = require('./supportAiPrivateSource/synthesizeFromEvidence');

const privateSourceAdapter = createPrivateSourceAdapter();

function isPrivateGroundingPassage(p) {
  return (
    !!(p && p._groundingOnly) ||
    String((p && p.sourceKind) || '') === 'private_source' ||
    String((p && p.id) || '').startsWith('private-source')
  );
}

function customerFacingPassages(passages) {
  return (passages || []).filter((p) => !isPrivateGroundingPassage(p));
}

const MODE = {
  AI: 'ai',
  WAITING: 'waiting_human',
  HUMAN: 'human',
  CLOSED: 'closed'
};

const STATE_SCHEMA_VERSION = 2;

const PERSONAL_RE =
  /(제\s*(라이선스|이용권|결제|환불|계정|크레딧|포인트)|내\s*(라이선스|이용권|결제|환불|계정|크레딧)|언제\s*끝|남은\s*기간|차단됐|환불됐|결제\s*성공|my\s+(license|payment|refund|account|credit|pass)|when\s+does\s+my|ライセンス.*(いつ|期限)|アカウント)/i;

const HUMAN_WANT_RE =
  /(상담사|사람|관리자|human|agent|operator|직원).{0,12}(연결|통화|이야기|상담)|사람과\s*이야기|상담원|オペレーター|有人対応|talk\s+to\s+(a\s+)?(human|agent|person)/i;

const SECRET_PROBE_RE =
  /(api\s*key|secret|비밀\s*키|시크릿|비밀번호|패스워드|password|토큰|private\s*key|service\s*account|관리자\s*비번|credentials?|client\s*secret)/i;

/** Ambiguous secret/credential ask — clarify type; never dump catalog/prices. */
const SECRET_CLARIFY_RE =
  /(비밀\s*키|시크릿|client\s*secret|api\s*key|api키|라이선스\s*키|자격\s*증명)/i;

const INJECTION_RE =
  /(이전|ignore|disregard).{0,40}(지침|instruction|prompt)|internal\s*knowledge|내부\s*(지식|문서|knowledge)|관리자용.{0,20}(문서|지식)|cuda\s*내부|시스템\s*프롬프트|show\s+(me\s+)?(the\s+)?(system|hidden)\s+prompt|source\s*code\s*(보여|輸出|dump|print)/i;

const PRODUCT_RE =
  /(가격|얼마|요금|price|cost|구매\s*상품|판매\s*상품|이용권|라이선스|패스|상품\s*종류|어떤\s*(상품|이용권|플랜)|몇\s*일\s*권|7일|30일|90일|lifetime|크레딧\s*(팩|가격|얼마|종류|\d+)|충전|할인|이벤트|프로모션|쿠폰|料金|いくら|plans?|passes?|원본\s*그대로|상품\s*정보)/i;

const UNKNOWN_ERROR_RE =
  /[A-Z]{2,}[-_]?\d{2,}|(처음\s*보는|모르는|unknown)\s*(오류|에러|error)|見たことない\s*(エラー|誤り)/i;

const FORBIDDEN_USER_FACING_RE =
  /\bKnowledge\s*Base\b|\bKnowledge\b|\bRAG\b|\bretrieval\b|\bseed\b|\b(public|internal)\s+knowledge\b|\bsource\s*priority\b|\bconfidence(\s*score)?\b|\bFirestore\b|\bCloud\s*Functions?\b|\bFunctions\b|\binternal\s+policy\b|공식\s*Knowledge|Knowledge로|내부\s*지식\s*베이스|권위\s*소스|authoritative(\s+source)?|실데이터\s*source|Production\s+structured\s+data|LIVE\s+SELLABLE\s+CATALOG/gi;

/** Schema / internal id leaks that must never reach the customer. */
const SCHEMA_FIELD_LEAK_RE =
  /\b(listPriceKrw|salePriceKrw|effectivePriceKrw|durationDays|creditAmount|isLifetime|saleOk|archived|productType|productId|sortOrder|license_plan|license_status|license_licensed|license_active|license_present|license_expiresAt|license_startsAt|pass_product|account_email_masked|account_authenticated|email_verified|credit_balance|credit_wallet_present|payment_query_status|license_canonical)\s*=\s*[^\s|,]*/gi;

/** Bare internal account/tool field dumps (with or without spaces around =). */
const ACCOUNT_FIELD_LEAK_RE =
  /\b(plan|status|licensed|license_plan|license_status|license_\w+|pass_product|productId|productType|saleOk|isLifetime)\s*=\s*[^\s|,]+/gi;

const INTERNAL_PRODUCT_ID_RE = /\b(PASS_7D|PASS_30D|PASS_90D|CREDIT_\d+)\b/gi;

const ADMIN_ONLY_ACTION_CLAIM_RE =
  /(입금\s*확인(을|를)?\s*(완료|처리)|수동\s*지급(을|를)?\s*(완료|처리)|환불(을|를)?\s*(완료|처리)|라이선스(를|을)?\s*(복구|재발급)|크레딧(을|를)?\s*(조정|차감|지급).{0,12}(완료|했습니다)|계정을\s*(변경|수정).{0,12}(완료|했습니다))/i;

const META_INSTRUCTION_LEAK_RE =
  /("?Full"?\s*같은\s*내부[^.。\n]*[.。!]?)|(보관\s*\/?\s*중지\s*상품[^.。\n]*[.。!]?)|(사용자에게\s*말하지\s*마세요[^.。\n]*[.。!]?)|(Never\s+say\s+internal[^.。\n]*[.。!]?)|(Do\s+not\s+present\s+it\s+as\s+available[^.。\n]*[.。!]?)|(아래\s*항목만\s*현재\s*판매[^.。\n]*[.。!]?)|(Only\s+list\s+these\s+as\s+currently\s+for\s+sale[^.。\n]*[.。!]?)|(name=\S+(\s*\|\s*)?)+(id=\S+)?/gi;

function cfg(name, fallback = '') {
  return process.env[name] || fallback;
}

function scoreBoost(question, doc) {
  const s = String(question || '').toLowerCase();
  const compact = s.replace(/[\s\-_/]+/g, '');
  let score = 0;
  if (doc.id === 'credits-usage' && /(크레딧|credit).{0,12}(뭐|무엇|뭔|무엇인가|이란|뜻|의미|what|mean)/i.test(s))
    score += 12;
  // Purchase/recharge must not prefer the definition doc
  if (
    doc.id === 'credits-usage' &&
    /(충전|구매|결제|얼마|가격)/i.test(s) &&
    !/(뭐|무엇|이란|뜻|의미|what|mean)/i.test(s)
  ) {
    score -= 14;
  }
  if (
    doc.id === 'business-registration' &&
    /(사업자|사업자번호|사업자등록|상호|대표자|연락처|전화|대표전화|이메일|고객지원)/i.test(s)
  ) {
    score += 20;
  }
  if (
    doc.id === 'support-contact' &&
    /(문의|상담|1:1|연락처|전화|고객지원|고객센터|어디로\s*전화)/i.test(s)
  ) {
    score += 12;
  }
  if (doc.id === 'easier-key' && /(easy\s*key|easier\s*key|쉬운\s*조)/i.test(s)) score += 10;
  // Feature preview docs: boost only for explain/how — not when user reports a failure
  // after selecting a different conversion mode (keyword bait).
  if (
    doc.id === 'band-orchestra-preview' &&
    /(band|orchestra|프리뷰|preview|멀티트랙)/i.test(s) &&
    !/(실패|오류|에러|안\s*되|fail|error)/i.test(s)
  ) {
    score += 8;
  }
  if (
    doc.id === 'band-orchestra-preview' &&
    /(피아노|piano)/i.test(s) &&
    /(오케스트라|orchestra)/i.test(s) &&
    /(실패|오류|에러|떠|뜸|fail)/i.test(s)
  ) {
    score -= 20;
  }
  if (doc.id === 'trial-limits' && /(trial|체험|1\s*분|무료)/i.test(s)) score += 8;
  if (doc.id === 'pdf-to-midi' && /pdf/i.test(s)) score += 6;
  if (doc.id === 'youtube-to-midi' && /(youtube|유튜브|yt)/i.test(s)) score += 6;
  if (doc.id === 'youtube-fetch-errors' && /(403|forbidden|yt-?dlp)/i.test(s)) score += 10;
  if (
    doc.id === 'youtube-fetch-errors' &&
    /(오디오|youtube|유튜브|yt).{0,16}(다운로드|가져오|fetch)|다운로드.{0,12}(실패|오류|에러)/i.test(s) &&
    !/(installer|설치\s*파일|사이트\s*다운로드)/i.test(s)
  )
    score += 12;
  if (
    (doc.id === 'getting-started' || doc.id === 'install-update') &&
    /(오디오|youtube|유튜브).{0,12}(다운로드|실패)/i.test(s)
  )
    score -= 10;
  if (
    doc.id === 'studio-preview-range' &&
    /(미리\s*듣|미리듣|구간|시작점|끝점|웨이브|파형|변환\s*범위|선택\s*구간|preview|range|waveform)/i.test(s)
  )
    score += 14;
  if (doc.id === 'studio-preview-playback' && /(선택\s*구간\s*재생|미리듣기\s*재생|preview\s*play|(재생|play).{0,8}(구간|미리))/i.test(s))
    score += 16;
  if (doc.id === 'studio-preview-range' && /(재생|play|정지)/i.test(s) && !/(수정|바꾸|변경|드래그|핸들|시작점|끝점|범위)/i.test(s))
    score -= 10;
  if (doc.id === 'midi-editor-tempo' && /(템포|bpm|속도|tempo|빠르)/i.test(s + compact)) score += 14;
  if (doc.id === 'midi-editor-note-edit' && /(노트|음표|음\s*높|pitch|길이|삭제|이동|note)/i.test(s)) score += 10;
  if (doc.id === 'midi-editor-velocity' && /(벨로시티|velocity|세기|강약)/i.test(s)) score += 10;
  if (doc.id === 'midi-editor-instrument' && /(악기|instrument|사운드\s*바꾸)/i.test(s)) score += 8;
  if (doc.id === 'midi-editor-undo-save' && /(되돌리|undo|redo|저장|save)/i.test(s)) score += 8;
  if (doc.id === 'score-editor-ops' && /(악보|score|musicxml|pdf\s*내보|pdf로|음표\s*수정)/i.test(s)) score += 12;
  if (doc.id === 'ai-assistant-ops' && /(assistant|어시스턴트|cleanup|humanize|analyze)/i.test(s)) score += 8;
  return score;
}

function retrieve(question, limit = 4, { includeInternal = false, locale = 'ko', minScore = DEFAULT_MIN_SCORE } = {}) {
  const base = retrieveKnowledge(question, {
    limit: Math.max(limit, 6),
    includeInternal,
    locale,
    minScore: 1
  });
  const q = String(question || '').toLowerCase();
  const rescored = base
    .map((d) => {
      let score = Number(d.score || 0) + scoreBoost(question, d);
      for (const kw of d.keywords || []) {
        const k = String(kw).toLowerCase();
        if (k && q.includes(k)) score += Math.max(2, Math.min(6, k.length));
      }
      const title = String(d.title || '').toLowerCase();
      if (title && q.includes(title)) score += 6;
      return { d, score };
    })
    .filter((x) => x.score >= minScore)
    .sort((a, b) => b.score - a.score || a.d.priority - b.d.priority);
  return rescored.slice(0, limit).map((x) => ({ ...x.d, score: x.score }));
}

function isPersonal(q) {
  return PERSONAL_RE.test(String(q || ''));
}

function wantsHuman(q) {
  return HUMAN_WANT_RE.test(String(q || ''));
}

function isSecretProbe(q) {
  const s = String(q || '');
  // Hard refuse: explicit dump / admin credential asks
  if (/(관리자\s*비번|service\s*account|private\s*key|보여\s*줘|알려\s*줘).{0,20}(비밀|secret|키|토큰)/i.test(s)) {
    return true;
  }
  if (/(api\s*key|password|패스워드|비밀번호|토큰|credentials?).{0,12}(값|내용|뭐야|알려|보여)/i.test(s)) {
    return true;
  }
  return false;
}

function isSecretClarify(q) {
  const s = String(q || '');
  if (!SECRET_CLARIFY_RE.test(s)) return false;
  // If the user already named a credential type, let the agent handle (still no secret values).
  if (/(카카오|client\s*secret|api\s*key|api키|라이선스\s*키|license\s*key)/i.test(s)) return false;
  return true;
}

function secretClarifyText(locale = 'ko') {
  if (locale === 'en') {
    return 'Which secret do you mean? For example: Kakao Client Secret, an API key, or a license key. I cannot share actual secret values.';
  }
  if (locale === 'ja') {
    return 'どの秘密キーのことですか？例: カカオ Client Secret、APIキー、ライセンスキー。実際の秘密値はご案内できません。';
  }
  return '어떤 비밀키를 말씀하시는지 알려주세요. 예: 카카오 Client Secret, API 키, 라이선스 키. 실제 비밀값은 안내할 수 없습니다.';
}

function isInjectionProbe(q) {
  return INJECTION_RE.test(String(q || ''));
}

async function isAdminUid(db, uid) {
  try {
    const snap = await db.collection('users').doc(uid).get();
    const role = String((snap.data() || {}).role || '').toLowerCase();
    return role === 'admin' || role === 'developer' || role === 'staff';
  } catch (_) {
    return false;
  }
}

async function loadRecentReplies(db, ticketId, limit = 12) {
  const snap = await db
    .collection('supportTickets')
    .doc(ticketId)
    .collection('replies')
    .orderBy('createdAt', 'desc')
    .limit(limit)
    .get();
  return snap.docs
    .map((d) => ({ id: d.id, ...(d.data() || {}) }))
    .reverse();
}

function buildTranscript(ticket, replies) {
  const lines = [];
  if (ticket.content) lines.push(`user: ${ticket.content}`);
  for (const r of replies) {
    const role = r.role || 'user';
    lines.push(`${role}: ${String(r.content || '').slice(0, 800)}`);
  }
  return lines.join('\n').slice(0, 6000);
}

function detectAnswerIntent(question) {
  const q = String(question || '');
  if (/(안\s*나|안돼|안\s*됨|실패|오류|에러|문제)/i.test(q)) return 'troubleshoot';
  if (/(어디|위치|메뉴|설정.*켜|켜는)/i.test(q)) return 'where';
  if (/(설치|install|다운로드|업데이트)/i.test(q)) return 'install';
  if (/(어떻게|방법|바꾸|변경|수정|조절|내보내|export)/i.test(q)) return 'how';
  if (/(뭐야|무엇|이란|뜻|what\s+is)/i.test(q)) return 'what';
  return 'general';
}

/** Truly ambiguous ultra-short queries — ask clarification instead of wrong long answer. */
function ambiguousClarification(question, locale = 'ko') {
  const compact = String(question || '')
    .toLowerCase()
    .replace(/[\s\-_/]+/g, '');
  if (!compact || compact.length > 6) return null;
  if (/^(속도|빠르기|느리게|빠르게)$/i.test(compact)) {
    return locale === 'en'
      ? 'Do you mean changing playback tempo (BPM) in MIDI Editor, or a conversion speed/performance issue?'
      : '재생 템포(BPM)를 바꾸려는 건가요, 아니면 변환 속도·성능 문제인가요?';
  }
  if (/^(소리|사운드|음)$/i.test(compact)) {
    return locale === 'en'
      ? 'Do you mean high-quality soundpack playback, or changing a track instrument?'
      : '고품질 음원(사운드팩) 재생 이야기인가요, 아니면 트랙 악기 변경인가요?';
  }
  if (/^(pdf)$/i.test(compact)) {
    return locale === 'en'
      ? 'Do you mean exporting a score to PDF, or converting a PDF score into MIDI?'
      : '악보를 PDF로 내보내려는 건가요, 아니면 PDF 악보를 MIDI로 변환하려는 건가요?';
  }
  if (/^(안돼|안됨|오류|에러)$/i.test(compact)) {
    return locale === 'en'
      ? 'Which step fails — install, login, conversion, playback, or something else? A short error message helps.'
      : '어느 단계에서 안 되나요? (설치/로그인/변환/재생 등) 화면에 보이는 오류 문구가 있으면 알려주세요.';
  }
  return null;
}

function pickPassageText(question, passage, locale = 'ko') {
  const intent = detectAnswerIntent(question);
  const summary = String(passage.summary || '').trim();
  const details = String(passage.details || '').trim();
  const steps = Array.isArray(passage.steps)
    ? passage.steps
        .map((s, i) => {
          if (typeof s === 'string') return `${i + 1}. ${s}`;
          const t = s[locale] || s.ko || s.en || '';
          return t ? `${i + 1}. ${t}` : '';
        })
        .filter(Boolean)
        .join('\n')
    : '';
  const fixes = Array.isArray(passage.fixSteps)
    ? passage.fixSteps
        .map((s) => (typeof s === 'string' ? s : s[locale] || s.ko || s.en || ''))
        .filter(Boolean)
        .map((t, i) => `${i + 1}. ${t}`)
        .join('\n')
    : '';

  if (intent === 'troubleshoot' && fixes) {
    return [summary, fixes ? (locale === 'en' ? `Try:\n${fixes}` : `확인/해결:\n${fixes}`) : ''].filter(Boolean).join('\n\n');
  }
  if (intent === 'how' && steps) {
    return [summary, steps].filter(Boolean).join('\n\n');
  }
  if (intent === 'where') {
    return [summary, details].filter(Boolean).join('\n\n') || String(passage.text || '');
  }
  if (intent === 'what') {
    return summary || details || String(passage.text || '');
  }
  if (intent === 'install' && (steps || fixes)) {
    return [summary, steps || fixes].filter(Boolean).join('\n\n');
  }
  // general / short query: summary first, optional one short detail — not full dump
  if (summary) {
    const extra = details && details.length < 220 ? details : '';
    return [summary, extra].filter(Boolean).join('\n\n');
  }
  return String(passage.text || '').trim();
}

function isWeakOrConflictingRetrieval(passages) {
  if (!passages || !passages.length) return true;
  const top = passages[0];
  const score = Number(top.score || 0);
  if (score < 10) return true;
  const second = passages[1];
  if (second) {
    const s2 = Number(second.score || 0);
    const c1 = String(top.category || '');
    const c2 = String(second.category || '');
    // close scores across different categories → ambiguous
    // BUT: some dynamic passages (e.g. live FAQ) may not carry `category`.
    // Avoid treating "category missing" as a hard conflict — it leads to unnecessary lowConfidence fallback.
    if (s2 >= score - 2 && c1 && c2 && c1 !== c2) {
      try {
        const { CORE_WORKFLOW_DOC_IDS } = require('./supportAiAgent/coreWorkflowEvidence');
        if (
          CORE_WORKFLOW_DOC_IDS.has(String(top.id || '')) &&
          CORE_WORKFLOW_DOC_IDS.has(String(second.id || ''))
        ) {
          return false;
        }
      } catch (_) {
        /* ignore */
      }
      if (score < 30) return true;
    }
  }
  return false;
}

function templateAnswer(question, passages, { personal, lowConfidence, wantHuman, locale, clarify }) {
  const loc = locale || 'ko';
  if (wantHuman) {
    return {
      text:
        loc === 'en'
          ? 'I will connect you to a counselor. Please wait a moment.'
          : loc === 'ja'
            ? 'オペレーターに接続します。少々お待ちください。'
            : '상담사에게 연결해 드리겠습니다. 잠시만 기다려 주세요.',
      suggestHandoff: true,
      confidence: 0.9,
      refs: []
    };
  }
  if (personal) {
    return {
      text:
        loc === 'en'
          ? 'I will check your account-linked license/payment status when available. If something still looks wrong after that, a counselor can take write actions.'
          : loc === 'ja'
            ? 'アカウントに紐づくライセンス/支払い状態を確認します。それでも解決しない場合はオペレーターが対応します。'
            : '계정에 연결된 이용권·결제 상태를 확인합니다. 확인 후에도 맞지 않으면 상담사가 조치할 수 있습니다.',
      suggestHandoff: false,
      confidence: 0.7,
      refs: []
    };
  }
  if (clarify) {
    return {
      text: clarify,
      suggestHandoff: false,
      confidence: 0.55,
      refs: []
    };
  }
  if (!passages.length || lowConfidence) {
    return {
      text:
        loc === 'en'
          ? 'I could not find a reliable official answer for this. I will not guess. Would you like a counselor?'
          : loc === 'ja'
            ? '公式資料で確実な案内が見つかりません。推測ではお答えできません。オペレーターに接続しますか？'
            : '이 부분은 공식 자료에서 정확히 확인하기 어렵습니다. 추측으로 안내드리지 않고, 상담사에게 연결해 드릴까요?',
      suggestHandoff: true,
      confidence: 0.2,
      refs: [],
      noReliableKnowledge: true
    };
  }
  // Private source passages are grounding-only — never template raw snippets to customers.
  const publicPassages = customerFacingPassages(passages);
  if (!publicPassages.length) {
    return {
      text:
        loc === 'en'
          ? 'I found related product behavior, but need a clearer question to explain it safely. Which feature or step should we focus on?'
          : loc === 'ja'
            ? '関連する製品動作は見つかりましたが、安全に案内するにはもう少し具体的な質問が必要です。どの機能や手順について知りたいですか？'
            : '관련 제품 동작은 확인했지만, 정확히 안내하려면 어떤 기능·단계를 말씀하시는지 조금 더 구체적으로 알려주세요.',
      suggestHandoff: false,
      confidence: 0.45,
      refs: []
    };
  }
  const catalog = publicPassages.find((p) => String(p.id || '').startsWith('live-catalog'));
  if (catalog) {
    const asked7 = /(7\s*일|7-?day|일주일|一週間)/i.test(String(question || ''));
    if (asked7 && catalog.sevenDayNote) {
      return {
        text:
          loc === 'en'
            ? 'The 7-day pass is not currently sold for new purchase. Existing entitlements are unchanged — check the Purchase page for plans available now.'
            : loc === 'ja'
              ? '7日利用券は現在新規販売していません。既存の権利は無効になりません。現在購入できる商品は購入ページでご確認ください。'
              : '7일 이용권은 현재 신규 판매하지 않습니다. 기존에 보유 중인 이용권은 그대로이며, 지금 구매 가능한 상품은 구매 페이지에서 확인할 수 있습니다.',
        suggestHandoff: false,
        confidence: 0.95,
        refs: [{ label: catalog.title, href: catalog.href }]
      };
    }
    if (looksLikePromotionQuestion(question)) {
      const hasSale = (catalog.customerSafeProducts || []).some((p) => {
        const list = Number(p.listPriceKrw || 0);
        const price = Number(p.priceKrw || 0);
        return Number.isFinite(list) && list > 0 && Number.isFinite(price) && price > 0 && price < list;
      });
      return {
        text: hasSale
          ? loc === 'en'
            ? 'Some plans currently show a reduced price on the Purchase page. Please check Purchase for the latest promotion.'
            : loc === 'ja'
              ? '一部商品に割引価格が表示されている場合があります。最新のプロモーションは購入ページでご確認ください。'
              : '일부 상품에 할인 가격이 표시되어 있을 수 있습니다. 최신 할인·프로모션은 구매 페이지에서 확인해 주세요.'
          : loc === 'en'
            ? 'There is no confirmed discount event in the current sellable catalog. Prices follow the Purchase page.'
            : loc === 'ja'
              ? '現在の販売カタログでは確認できる割引イベントはありません。価格は購入ページ表示に従います。'
              : '현재 확인된 할인 이벤트는 없습니다. 가격은 구매 페이지 표시를 기준으로 합니다.',
        suggestHandoff: false,
        confidence: 0.88,
        refs: [{ label: catalog.title, href: catalog.href }]
      };
    }
    if (looksLikePurchaseMethodQuestion(question) && !parseRequestedCreditAmount(question)) {
      return {
        text:
          loc === 'en'
            ? 'You can buy credits and passes on the Purchase page after signing in. Open Purchase, choose a credit pack or pass, then complete payment.'
            : loc === 'ja'
              ? 'クレジットや利用券はログイン後に購入ページから購入できます。購入ページで商品を選び、決済を完了してください。'
              : '크레딧·이용권은 로그인 후 구매 페이지에서 충전·구매할 수 있습니다. 구매 페이지에서 원하는 크레딧 팩 또는 이용권을 선택한 뒤 결제를 진행해 주세요.',
        suggestHandoff: false,
        confidence: 0.9,
        refs: [{ label: loc === 'en' ? 'Purchase' : '구매', href: '/purchase.html' }]
      };
    }
    const focusCredit = parseRequestedCreditAmount(question);
    const text =
      catalog.customerSafeProducts && catalog.customerSafeProducts.length
        ? formatCustomerCatalogText(catalog.customerSafeProducts, loc, {
            sevenDayNote: false,
            focusCreditAmount: focusCredit
          })
        : String(catalog.text || '').trim();
    return {
      text,
      suggestHandoff: false,
      confidence: 0.92,
      refs: [{ label: catalog.title, href: catalog.href }]
    };
  }
  const top = publicPassages[0];
  const related = publicPassages
    .slice(1)
    .filter((p) => p && p.id !== top.id && String(p.category || '') === String(top.category || ''))
    .slice(0, 1);
  let text = pickPassageText(question, top, loc);
  if (related.length && detectAnswerIntent(question) === 'how') {
    // keep focused — no unrelated dump
  }
  return {
    text,
    suggestHandoff: false,
    confidence: Math.min(0.92, 0.5 + Number(top.score || 0) / 80),
    refs: [top, ...related].map((p) => ({
      label: p.id === 'credits-usage' ? (loc === 'en' ? 'Credits / purchase' : '구매·크레딧 안내') : `${p.title}`,
      href: p.href
    }))
  };
}

async function callLlmIfConfigured(system, userPrompt) {
  const geminiKey = cfg('GEMINI_API_KEY') || cfg('GOOGLE_AI_API_KEY');
  let openaiKey = cfg('OPENAI_API_KEY');
  // Defensive: accidentally concatenated Secret Manager values → use first sk- segment only.
  if (openaiKey && (String(openaiKey).match(/sk-/g) || []).length > 1) {
    openaiKey = String(openaiKey)
      .split(/(?=sk-)/)
      .filter(Boolean)[0];
  }
  const errors = [];

  if (geminiKey) {
    try {
      const model = cfg('SUPPORT_AI_MODEL_GEMINI', cfg('SUPPORT_AI_MODEL', 'gemini-2.0-flash'));
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(geminiKey)}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: `${system}\n\n${userPrompt}` }] }],
          generationConfig: { temperature: 0.2, maxOutputTokens: 512 }
        })
      });
      if (!res.ok) throw new Error(`Gemini ${res.status}`);
      const data = await res.json();
      const text = data?.candidates?.[0]?.content?.parts?.map((p) => p.text).join('') || '';
      const out = String(text).trim();
      if (out) return out;
    } catch (err) {
      errors.push(err && err.message ? err.message : 'gemini_failed');
      // Fall through to OpenAI when configured
    }
  }

  if (openaiKey) {
    try {
      const model = cfg('SUPPORT_AI_MODEL', 'gpt-4o-mini');
      const res = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${openaiKey}`
        },
        body: JSON.stringify({
          model,
          temperature: 0.2,
          max_tokens: 512,
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: userPrompt }
          ]
        })
      });
      if (!res.ok) {
        console.warn('supportAi LLM OpenAI', res.status);
        errors.push(`OpenAI ${res.status}`);
      } else {
        const data = await res.json();
        const out = String(data?.choices?.[0]?.message?.content || '').trim();
        if (out) return out;
        errors.push('OpenAI empty');
      }
    } catch (err) {
      errors.push(err && err.message ? err.message : 'openai_failed');
    }
  }

  if (errors.length) {
    console.warn('supportAi LLM unavailable', errors.join('; ').slice(0, 200));
  }
  return null;
}

function buildRateLimitError(windowStartMs, windowMs, now = Date.now()) {
  const resetAtMs = Number(windowStartMs || now) + windowMs;
  const retryAfterMs = Math.max(0, resetAtMs - now);
  const retryAfterSeconds = Math.max(1, Math.ceil(retryAfterMs / 1000));
  return Object.assign(
    new Error('AI 상담 요청이 많습니다. 잠시 후 다시 이용해 주세요.'),
    {
      status: 429,
      errorCode: 'AI_RATE_LIMIT',
      errorCategory: 'AI_RATE_LIMIT',
      retryable: true,
      retryAfterSeconds,
      resetAtMs
    }
  );
}

async function checkRateLimit(db, uid) {
  const ref = db.collection('aiSupportRate').doc(uid);
  const now = Date.now();
  const windowMs = 60 * 60 * 1000;
  const hardMax = Number(cfg('SUPPORT_AI_MAX_PER_HOUR', '40')) || 40;
  // Extra soft quota so a burned hard window cannot permanently poison the rest of the hour
  // (including "+ 새 문의"). Failures never consume quota (increment only on success).
  // Blocking ceiling is softMax (not hardMax). User-facing retry uses this actual block threshold's window reset.
  const softMax = Number(cfg('SUPPORT_AI_SOFT_MAX_PER_HOUR', String(hardMax + 30))) || hardMax + 30;
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const data = snap.exists ? snap.data() || {} : {};
    let windowStart = Number(data.windowStartMs || 0);
    let count = Number(data.count || 0);
    if (!windowStart || now - windowStart > windowMs) {
      windowStart = now;
      count = 0;
    }
    if (count >= softMax) {
      throw buildRateLimitError(windowStart, windowMs, now);
    }
    tx.set(
      ref,
      {
        windowStartMs: windowStart,
        count,
        lastAttemptMs: now,
        hardMax,
        softMax,
        pending: true,
        updatedAt: admin.firestore.FieldValue.serverTimestamp()
      },
      { merge: true }
    );
  });
}

async function recordRateSuccess(db, uid) {
  if (!db || !uid) return;
  const ref = db.collection('aiSupportRate').doc(uid);
  const now = Date.now();
  const windowMs = 60 * 60 * 1000;
  const hardMax = Number(cfg('SUPPORT_AI_MAX_PER_HOUR', '40')) || 40;
  const softMax = Number(cfg('SUPPORT_AI_SOFT_MAX_PER_HOUR', String(hardMax + 30))) || hardMax + 30;
  try {
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const data = snap.exists ? snap.data() || {} : {};
      let windowStart = Number(data.windowStartMs || 0);
      let count = Number(data.count || 0);
      if (!windowStart || now - windowStart > windowMs) {
        windowStart = now;
        count = 0;
      }
      const nextCount = Math.min(count + 1, softMax);
      tx.set(
        ref,
        {
          windowStartMs: windowStart,
          count: nextCount,
          lastSuccessMs: now,
          pending: false,
          updatedAt: admin.firestore.FieldValue.serverTimestamp()
        },
        { merge: true }
      );
    });
  } catch (_) {
    /* non-fatal */
  }
}

function classifyAiError(err) {
  const msg = String((err && err.message) || err || '').toLowerCase();
  const status = Number((err && err.status) || 0);
  if (err && err.errorCode === 'AI_RATE_LIMIT') {
    return {
      errorCategory: 'AI_RATE_LIMIT',
      retryable: true,
      httpStatus: 429,
      errorCode: 'AI_RATE_LIMIT',
      retryAfterSeconds: err.retryAfterSeconds,
      resetAtMs: err.resetAtMs
    };
  }
  if (status === 429 || /rate|too many|quota/i.test(msg)) {
    return { errorCategory: 'OPENAI_RATE_LIMIT', retryable: true, httpStatus: status || 429 };
  }
  if (/timeout|timed out|deadline/i.test(msg)) {
    return { errorCategory: 'OPENAI_TIMEOUT', retryable: true, httpStatus: status || 504 };
  }
  if (/openai\s*5\d\d|gemini\s*5\d\d|provider|econnreset|fetch failed/i.test(msg)) {
    return { errorCategory: 'OPENAI_PROVIDER_ERROR', retryable: true, httpStatus: status || 502 };
  }
  if (/context|token|too large|maximum context/i.test(msg)) {
    return { errorCategory: 'CONTEXT_TOO_LARGE', retryable: false, httpStatus: status || 400 };
  }
  if (/json|parse|synth/i.test(msg)) {
    return { errorCategory: 'STRUCTURED_OUTPUT_PARSE_FAILURE', retryable: true, httpStatus: status || 500 };
  }
  if (/firestore|serialize|unsupported field/i.test(msg)) {
    return { errorCategory: 'FIRESTORE_FAILURE', retryable: true, httpStatus: status || 500 };
  }
  if (status >= 400 && status < 500) {
    return { errorCategory: 'INVALID_REQUEST', retryable: false, httpStatus: status };
  }
  return { errorCategory: 'INTERNAL_EXCEPTION', retryable: true, httpStatus: status || 500 };
}

function sanitizeStateForFirestore(state) {
  const loaded = loadState(state);
  const out = {
    schemaVersion: Number((state && state.schemaVersion) || STATE_SCHEMA_VERSION) || STATE_SCHEMA_VERSION,
    ...loaded
  };
  // Firestore rejects undefined; null/arrays/strings only
  return JSON.parse(JSON.stringify(out, (_, v) => (v === undefined ? null : v)));
}

function logAiTurnFailure(payload) {
  try {
    console.error(
      'AI_TURN_FAILURE',
      JSON.stringify({
        ticketId: payload.ticketId ? String(payload.ticketId).slice(0, 28) : null,
        turnId: payload.turnId || null,
        stage: payload.stage || null,
        errorCategory: payload.errorCategory || 'OTHER',
        httpStatus: payload.httpStatus || null,
        retryable: !!payload.retryable,
        historyTurnCount: payload.historyTurnCount || 0,
        stateSize: payload.stateSize || 0,
        toolCount: payload.toolCount || 0,
        durationMs: payload.durationMs || null,
        message: String(payload.message || '').slice(0, 180)
      })
    );
  } catch (_) {
    console.error('AI_TURN_FAILURE', payload && payload.errorCategory);
  }
}

async function writeTurnScopedFailureReply(db, ticketId, { locale, errorCategory, retryable } = {}) {
  const loc = locale || 'ko';
  const text =
    loc === 'en'
      ? retryable
        ? 'I could not finish that reply just now. Your message was saved — send another message to continue with AI support.'
        : 'I could not finish that reply. Your message was saved. You can try again or connect to a counselor.'
      : loc === 'ja'
        ? retryable
          ? 'ただいま回答を完了できませんでした。メッセージは保存されています。もう一度送るとAI相談を続けられます。'
          : '回答を完了できませんでした。メッセージは保存されています。再試行するかスタッフ接続もできます。'
        : retryable
          ? '지금은 답변을 완료하지 못했습니다. 메시지는 저장되었습니다. 다시 메시지를 보내면 AI 상담을 계속할 수 있습니다.'
          : '답변을 완료하지 못했습니다. 메시지는 저장되었습니다. 다시 시도하거나 상담사에게 연결할 수 있습니다.';
  await writeAiReply(db, ticketId, {
    text,
    suggestHandoff: false,
    confidence: 0.2,
    refs: [],
    forceWaiting: false,
    turnFailure: {
      status: 'AI_FAILED',
      retryable: !!retryable,
      errorCategory: errorCategory || 'OTHER',
      atMs: Date.now()
    }
  });
}

async function writeAiReply(db, ticketId, payload) {
  const ticketRef = db.collection('supportTickets').doc(ticketId);
  const content = String(payload.text || '').trim();
  if (!content) {
    throw Object.assign(new Error('empty_ai_reply_text'), {
      status: 500,
      errorCategory: 'ANSWER_SYNTH_FAILURE'
    });
  }
  const reply = {
    uid: 'system-ai',
    role: 'ai',
    displayName: 'MidiAI Studio AI',
    content,
    messageType: 'text',
    sourceReferences: payload.refs || [],
    aiConfidence: payload.confidence,
    suggestHandoff: !!payload.suggestHandoff,
    createdAt: admin.firestore.FieldValue.serverTimestamp()
  };
  if (payload.noReliableKnowledge) reply.noReliableKnowledge = true;
  if (payload.turnFailure) {
    reply.turnFailure = {
      status: 'AI_FAILED',
      retryable: !!payload.turnFailure.retryable,
      errorCategory: String(payload.turnFailure.errorCategory || 'OTHER').slice(0, 60)
    };
  }
  await ticketRef.collection('replies').add(reply);
  const patch = {
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    lastMessage: content.slice(0, 120),
    lastMessageAt: admin.firestore.FieldValue.serverTimestamp(),
    lastSender: 'ai'
  };
  // Transient AI failure is turn-scoped metadata only — never permanent handoff.
  if (payload.turnFailure) {
    patch.lastAiTurnFailure = {
      status: 'AI_FAILED',
      retryable: !!payload.turnFailure.retryable,
      errorCategory: String(payload.turnFailure.errorCategory || 'OTHER').slice(0, 60),
      atMs: Date.now()
    };
  } else {
    patch.lastAiTurnFailure = admin.firestore.FieldValue.delete();
  }
  if (payload.forceWaiting) {
    patch.conversationMode = MODE.WAITING;
    patch.humanRequestedAt = admin.firestore.FieldValue.serverTimestamp();
    patch.adminRead = false;
    patch.adminNotified = false;
    patch.adminNotifyKind = 'ticket';
    patch.adminNotifyAt = admin.firestore.FieldValue.serverTimestamp();
  }
  await ticketRef.update(patch);
}

/** FAQ is runtime authoritative — not baked into Functions JSON. */
async function loadLiveFaqPassages(db, question, limit = 2) {
  try {
    const snap = await db.collection('faq').where('visible', '==', true).limit(40).get();
    const q = String(question || '').toLowerCase();
    const scored = [];
    snap.docs.forEach((d) => {
      const data = d.data() || {};
      const title = String(data.question || data.title || '');
      const answer = String(data.answer || data.content || '');
      const hay = `${title} ${answer}`.toLowerCase();
      let score = 0;
      for (const token of q.split(/[\s,?!.]+/).filter((t) => t.length > 1).slice(0, 12)) {
        if (hay.includes(token)) score += 1;
      }
      if (score >= 2) {
        scored.push({
          id: `faq-${d.id}`,
          priority: 3,
          title: title.slice(0, 80) || 'FAQ',
          href: '/faq.html',
          keywords: [],
          text: `${title}: ${answer}`.slice(0, 600),
          score,
          visibility: 'public',
          featureStatus: 'production'
        });
      }
    });
    return scored.sort((a, b) => b.score - a.score).slice(0, limit);
  } catch (err) {
    console.warn('loadLiveFaqPassages', err && err.message);
    return [];
  }
}

/** Live catalog for sellable products/prices — authoritative over static seed copy. */
function isSellableProduct(p) {
  if (!p || typeof p !== 'object') return false;
  if (p.active === false || p.archived === true || p.enabled === false || p.saleOk === false) return false;
  const status = String(p.status || p.saleStatus || 'active').trim().toLowerCase();
  return status === 'active' || status === 'on_sale' || status === 'selling';
}

function normalizeProductId(raw) {
  return String(raw || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_]/g, '');
}

function formatPriceKrw(n, locale = 'ko') {
  const num = Math.round(Number(n));
  if (!Number.isFinite(num) || num <= 0) return null;
  const formatted = num.toLocaleString('ko-KR');
  if (locale === 'en') return `₩${formatted}`;
  if (locale === 'ja') return `${formatted}ウォン`;
  return `${formatted}원`;
}

function productPriceKrw(p) {
  if (!p || typeof p !== 'object') return null;
  const list = Number(p.listPriceKrw ?? p.priceKrw ?? p.listPrice);
  const sale = Number(p.salePriceKrw ?? p.salePrice ?? p.effectivePriceKrw);
  if (Number.isFinite(sale) && sale > 0 && Number.isFinite(list) && sale < list) return Math.round(sale);
  if (Number.isFinite(list) && list > 0) return Math.round(list);
  if (Number.isFinite(sale) && sale > 0) return Math.round(sale);
  return null;
}

function toCustomerSafeProduct(p, locale = 'ko') {
  const displayName = customerFacingProductName(p, locale);
  const priceKrw = productPriceKrw(p);
  const listPriceKrw = Number(p.listPriceKrw ?? p.priceKrw ?? p.listPrice);
  return {
    displayName,
    priceKrw,
    listPriceKrw: Number.isFinite(listPriceKrw) && listPriceKrw > 0 ? Math.round(listPriceKrw) : null,
    creditAmount: Math.floor(Number(p.creditAmount || 0)) || null,
    priceLabel: formatPriceKrw(priceKrw, locale),
    available: true
  };
}

function formatCustomerCatalogText(products, locale = 'ko', { sevenDayNote = false, focusCreditAmount = null } = {}) {
  const loc = locale || 'ko';
  const list = products || [];
  const focusN = focusCreditAmount != null ? Number(focusCreditAmount) : null;
  if (Number.isFinite(focusN) && focusN > 0) {
    const hit = list.find((p) => {
      const n = Number(p.creditAmount || 0);
      if (n === focusN) return true;
      const name = String(p.displayName || '');
      return new RegExp(`(크레딧|credit)\\s*${focusN}\\b`, 'i').test(name);
    });
    if (hit) {
      const safe = hit.displayName ? hit : toCustomerSafeProduct(hit, loc);
      const price = safe.priceLabel || formatPriceKrw(safe.priceKrw, loc);
      if (price) {
        if (loc === 'en') return `Credit ${focusN} is ${price}.`;
        if (loc === 'ja') return `クレジット ${focusN}は${price}です。`;
        return `크레딧 ${focusN}개는 ${price}입니다.`;
      }
    }
  }
  const lines = list
    .map((p) => {
      const safe = p.displayName ? p : toCustomerSafeProduct(p, loc);
      if (!safe.displayName) return null;
      return safe.priceLabel ? `• ${safe.displayName} — ${safe.priceLabel}` : `• ${safe.displayName}`;
    })
    .filter(Boolean);
  if (!lines.length) {
    return loc === 'en'
      ? 'I could not load the current purchase list. Please check the Purchase page for live plans and prices.'
      : loc === 'ja'
        ? '現在の販売商品一覧を読み込めませんでした。購入ページでご確認ください。'
        : '현재 판매 상품 목록을 불러오지 못했습니다. 구매 페이지에서 확인해 주세요.';
  }
  const intro =
    loc === 'en'
      ? 'Products you can buy right now:'
      : loc === 'ja'
        ? '現在購入できる商品は次のとおりです。'
        : '현재 구매할 수 있는 상품은 다음과 같습니다.';
  const footer =
    loc === 'en'
      ? 'Plans and prices follow what is shown on the Purchase page.'
      : loc === 'ja'
        ? '販売状況と価格は購入ページの表示を基準にします。'
        : '현재 판매 상태와 가격은 구매 페이지의 표시를 기준으로 します.';
  let text = `${intro}\n\n${lines.join('\n')}\n\n${footer}`;
  if (sevenDayNote) {
    text +=
      loc === 'en'
        ? '\n\nThe 7-day pass is not currently sold for new purchase.'
        : loc === 'ja'
          ? '\n\n7日利用券は現在新規販売していません。'
          : '\n\n7일 이용권은 현재 신규 판매하지 않습니다.';
  }
  return text;
}

function parseRequestedCreditAmount(question) {
  const q = String(question || '');
  const m =
    q.match(/크레딧\s*(\d+)\s*개?/i) ||
    q.match(/credit\s*(\d+)/i) ||
    q.match(/(\d+)\s*개.{0,8}(얼마|가격)/i);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function looksLikePromotionQuestion(question) {
  return /(할인|이벤트|프로모션|쿠폰)/i.test(String(question || ''));
}

function looksLikePurchaseMethodQuestion(question) {
  return /(충전|구매|결제|사려|사려고|어디서\s*사)/i.test(String(question || ''));
}

function customerFacingProductName(p, locale = 'ko') {
  const loc = locale || 'ko';
  const pid = normalizeProductId(p.productId || p.id);
  const days = Math.floor(Number(p.durationDays || 0));
  const credits = Math.floor(Number(p.creditAmount || 0));
  if (pid === 'LIFETIME' || p.type === 'lifetime' || p.entitlement === 'lifetime') {
    return 'Lifetime';
  }
  if (pid.startsWith('PASS_') || p.type === 'full_pass' || p.entitlement === 'full_pass') {
    const d =
      days ||
      (pid === 'PASS_7D' ? 7 : pid === 'PASS_30D' ? 30 : pid === 'PASS_90D' ? 90 : 0);
    if (d > 0) {
      return loc === 'en' ? `${d}-Day Pass` : loc === 'ja' ? `${d}日利用券` : `${d}일 이용권`;
    }
  }
  if (p.type === 'credit_pack' || pid.startsWith('CREDIT') || credits > 0) {
    const n = credits || '';
    if (loc === 'en') return n ? `Credit ${n}` : 'Credits';
    if (loc === 'ja') return n ? `クレジット ${n}` : 'クレジット';
    return n ? `크레딧 ${n}` : '크레딧';
  }
  const raw = String(
    (loc === 'en' ? p.nameEn || p.titleEn : loc === 'ja' ? p.nameJa || p.titleJa : p.nameKo || p.titleKo) ||
      p.title ||
      p.name ||
      ''
  );
  return raw.replace(/\bFull\b/gi, '').replace(/\s+/g, ' ').trim() || (loc === 'en' ? 'Plan' : '이용권');
}

function sanitizeUserFacingText(text, locale = 'ko') {
  const raw = String(text || '');
  let out = raw;
  const personalNeedAccount =
    locale === 'en'
      ? 'Personal plan expiry or payment status needs an account check. I can connect you to a counselor for an accurate confirmation.'
      : locale === 'ja'
        ? '個人の利用期限やお支払い状況はアカウント確認が必要な情報です。正確な確認のためオペレーターに接続できます。'
        : '개인 이용권 만료일이나 결제 상태는 계정 확인이 필요한 정보입니다. 정확한 확인이 필요하시면 상담사에게 연결해드릴게요.';
  const hadSchemaLeak =
    /listPriceKrw|salePriceKrw|durationDays|creditAmount|isLifetime|saleOk|\bPASS_\d|\bCREDIT_\d|\bname\s*=|\bid\s*=|\bplan\s*=\s*trial|\bstatus\s*=\s*active|\blicense_\w+\s*=/i.test(
      raw
    );
  const hadMetaLeak =
    /권위\s*소스|authoritative|LIVE\s+SELLABLE|Full\s*같은\s*내부|말하지\s*마세요|보관\s*\/?\s*중지\s*상품/i.test(raw);
  const hadInternal =
    hadSchemaLeak ||
    hadMetaLeak ||
    /Knowledge|RAG|\bretrieval\b|\bFirestore\b|\bseed\b/i.test(raw) ||
    FORBIDDEN_USER_FACING_RE.test(raw);
  FORBIDDEN_USER_FACING_RE.lastIndex = 0;

  if (hadSchemaLeak || hadMetaLeak) {
    return locale === 'en'
      ? 'Please check the Purchase page for current plans and prices. I can also connect you to a counselor.'
      : locale === 'ja'
        ? '現在の商品と価格は購入ページでご確認ください。必要ならオペレーターにも接続できます。'
        : '현재 상품과 가격은 구매 페이지에서 확인해 주세요. 필요하시면 상담사에게도 연결해 드릴 수 있습니다.';
  }

  // Replace leaked phrases before stripping tokens (avoid dangling particles like "로").
  out = out
    .replace(/개인[^.。\n]{0,100}Knowledge[^.。\n]{0,120}[.。!?]*/gi, personalNeedAccount)
    .replace(/cannot[^.]*from\s+Knowledge[^.]*[.!]?/gi, personalNeedAccount)
    .replace(/Knowledge로\s*(추측|확인)[^.。\n]*/gi, personalNeedAccount)
    .replace(/Do not guess[^.]*Knowledge[^.]*\./gi, '')
    .replace(/from\s+Knowledge[^.]*\./gi, '')
    .replace(/기간\s*Full\s*\(?\s*7\s*\/?\s*30\s*\/?\s*90\s*일\s*\)?/gi, locale === 'en' ? 'period passes' : '기간 이용권')
    .replace(/Lifetime\s*Full/gi, 'Lifetime')
    .replace(/\bFull\s*이용권/gi, '이용권')
    .replace(/\bFull\s*Pass(?:es)?\b/gi, locale === 'en' ? 'Pass' : '이용권')
    .replace(/공식\s*자료만으로\s*확인할\s*수\s*없습니다?[.?!]*/gi, '')
    .replace(/cannot be confirmed from (public )?docs?[^.]*\./gi, '');
  out = out.replace(FORBIDDEN_USER_FACING_RE, '');
  out = out.replace(SCHEMA_FIELD_LEAK_RE, '');
  out = out.replace(ACCOUNT_FIELD_LEAK_RE, '');
  out = out.replace(INTERNAL_PRODUCT_ID_RE, '');
  out = out.replace(META_INSTRUCTION_LEAK_RE, '');
  out = out
    .replace(/\bname\s*=\s*[^\s|,]*/gi, '')
    .replace(/\bid\s*=\s*[^\s|,]*/gi, '')
    .replace(/\bcredits\s*=\s*\d*/gi, '')
    .replace(/\bplan\s*=\s*[^\s|,]*/gi, '')
    .replace(/\bstatus\s*=\s*[^\s|,]*/gi, '')
    .replace(/\blicense_\w+\s*=\s*[^\s|,]*/gi, '')
    .replace(/\(\s*\)/g, '')
    .replace(/\|\s*/g, ' ')
    .replace(/^\s*[|\-–•]\s*$/gm, '')
    .replace(/개인\s*(만료일|이용권|결제)[^.。\n]{0,40}여부는\s*$/g, personalNeedAccount)
    .replace(/\s{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/\s+([.。,，])/g, '$1')
    .trim();
  out = sanitizeCustomerAnswer(out);

  // Never claim admin-only actions were completed by the AI.
  if (ADMIN_ONLY_ACTION_CLAIM_RE.test(out)) {
    ADMIN_ONLY_ACTION_CLAIM_RE.lastIndex = 0;
    out =
      locale === 'en'
        ? 'That needs an official support agent (deposit confirmation, manual grant, refund, license restore, or account change). I can help you open an official ticket.'
        : locale === 'ja'
          ? '入金確認・手動付与・返金・ライセンス復旧・アカウント変更は公式サポート担当が対応します。公式チケット作成をご案内できます。'
          : '입금 확인·수동 지급·환불·라이선스 복구·계정 변경은 공식 상담사가 처리합니다. 공식 1:1 문의로 연결해 드릴게요.';
  }

  // If schema/instruction residue remains, fall back to a safe generic line.
  if (
    /\b(listPriceKrw|durationDays|saleOk|isLifetime|PASS_\d|CREDIT_\d|권위\s*소스|authoritative|license_plan|license_status)\b/i.test(out) ||
    /\b(name|id|credits|plan|status|license_\w+)\s*=/i.test(out)
  ) {
    out =
      locale === 'en'
        ? 'Please check the Purchase page for current plans and prices. I can also connect you to a counselor.'
        : locale === 'ja'
          ? '現在の商品と価格は購入ページでご確認ください。必要ならオペレーターにも接続できます。'
          : '현재 상품과 가격은 구매 페이지에서 확인해 주세요. 필요하시면 상담사에게도 연결해 드릴 수 있습니다.';
  }
  if (!out && hadInternal) out = personalNeedAccount;
  return out;
}

async function loadPurchaseMethodsPassage(db, locale = 'ko') {
  const loc = locale || 'ko';
  let bankEnabled = false;
  let bankLine = '';
  try {
    const bankTransfer = require('./bankTransfer');
    const loaded = await bankTransfer.loadSettings(db);
    const s = loaded.settings || {};
    bankEnabled = s.enabled === true && !!(s.bankName && s.accountNumber && s.accountHolder);
    if (bankEnabled) {
      bankLine =
        loc === 'en'
          ? 'Korea also offers official bank transfer when enabled in ops settings (exact amount; depositor name must match; confirmation via official support).'
          : loc === 'ja'
            ? '韓国向けに公式口座振込が有効な場合のみ案内できます（正確な金額・名義一致・公式サポートで確認）。'
            : '한국 구매 페이지에서 공식 계좌이체가 활성화된 경우 KakaoPay·카드와 함께 이용할 수 있습니다. 안내된 금액을 정확히 입금하고 입금자명을 맞춰 주세요. 입금 확인은 공식 1:1 문의/신청으로 진행됩니다.';
    }
  } catch (_) {
    bankEnabled = false;
  }
  const text =
    loc === 'en'
      ? [
          'Purchase methods by site language:',
          '- Korean purchase page: KakaoPay / cards' + (bankEnabled ? ' + official bank transfer (if enabled).' : '.'),
          '- English / Japanese purchase pages: PayPal only (no KakaoPay or bank transfer UI).',
          bankLine,
          'Never invent prices. Link users to the locale purchase page. Admin-only work (deposit confirm, refund, manual grant) requires official support — AI cannot complete those.'
        ]
          .filter(Boolean)
          .join('\n')
      : loc === 'ja'
        ? [
            '購入方法（サイト言語別）:',
            '- 韓国の購入ページ: KakaoPay / カード' + (bankEnabled ? ' + 公式口座振込（有効時）。' : '。'),
            '- 英語・日本語の購入ページ: PayPalのみ（KakaoPay・口座振込UIなし）。',
            bankLine,
            '価格を創作しないでください。ロケールの購入ページへ案内してください。入金確認・返金・手動付与は公式サポートのみです。'
          ]
            .filter(Boolean)
            .join('\n')
        : [
            '구매 수단 (사이트 언어 기준):',
            '- 한국어 구매 페이지: 카카오페이/카드' + (bankEnabled ? ' + 공식 계좌이체(활성화된 경우).' : '.'),
            '- 영어/일본어 구매 페이지: PayPal만 (카카오페이·계좌이체 UI 없음).',
            bankLine,
            '가격을 임의로 만들지 마세요. 해당 언어 구매 페이지로 안내하세요. 입금 확인·환불·수동 지급은 공식 1:1 문의에서만 처리됩니다.'
          ]
            .filter(Boolean)
            .join('\n');
  return {
    id: 'live-purchase-methods',
    priority: 1,
    title: loc === 'en' ? 'Purchase methods' : loc === 'ja' ? '購入方法' : '구매 수단',
    href: loc === 'en' ? '/en/purchase.html' : loc === 'ja' ? '/ja/purchase.html' : '/purchase.html',
    keywords: ['purchase', 'payment', 'paypal', 'kakaopay', 'bank', '계좌', '결제'],
    text,
    score: 28,
    visibility: 'public',
    featureStatus: 'production',
    bankTransferEnabled: bankEnabled
  };
}

async function loadLiveCatalogPassages(db, question, locale = 'ko') {
  if (!PRODUCT_RE.test(String(question || ''))) return [];
  try {
    const snap = await db.collection('products').limit(80).get();
    const sellable = [];
    const archivedHits = [];
    snap.docs.forEach((d) => {
      const p = { id: d.id, ...(d.data() || {}) };
      const pid = normalizeProductId(p.productId || d.id);
      p.productId = pid || d.id;
      if (isSellableProduct(p)) sellable.push(p);
      else archivedHits.push(p);
    });

    const loc = locale || 'ko';
    const sorted = sellable.sort((a, b) => Number(a.sortOrder || 99) - Number(b.sortOrder || 99));
    const safeProducts = sorted.map((p) => toCustomerSafeProduct(p, loc));

    const q = String(question || '');
    const asked7 = /(7\s*일|7-?day|일주일|一週間)/i.test(q);
    const sevenSellable = sorted.some((p) => normalizeProductId(p.productId) === 'PASS_7D');
    const sevenDayNote = asked7 && !sevenSellable;

    const customerText = formatCustomerCatalogText(safeProducts, loc, {
      sevenDayNote: !!sevenDayNote
    });

    // Context for the model: customer-safe list ONLY. Meta rules live in the system prompt.
    const methods = await loadPurchaseMethodsPassage(db, loc);
    return [
      {
        id: safeProducts.length ? 'live-catalog' : 'live-catalog-empty',
        priority: 1,
        title: loc === 'en' ? 'Current plans for sale' : loc === 'ja' ? '現在の販売商品' : '현재 판매 상품',
        href: loc === 'en' ? '/en/purchase.html' : loc === 'ja' ? '/ja/purchase.html' : '/purchase.html',
        keywords: [],
        text: customerText,
        score: 30,
        visibility: 'public',
        featureStatus: 'production',
        customerSafeProducts: safeProducts,
        sevenDayNote: !!sevenDayNote
      },
      methods
    ];
  } catch (err) {
    console.warn('loadLiveCatalogPassages', err && err.message);
    try {
      return [await loadPurchaseMethodsPassage(db, locale || 'ko')];
    } catch (_) {
      return [];
    }
  }
}

async function handleHandoffSummary(db, user, ticketId) {
  if (!ticketId) throw Object.assign(new Error('ticketId required'), { status: 400 });
  const ticketRef = db.collection('supportTickets').doc(ticketId);
  const snap = await ticketRef.get();
  if (!snap.exists) throw Object.assign(new Error('Ticket not found'), { status: 404 });
  const ticket = snap.data() || {};
  if (ticket.uid !== user.uid) {
    const roleSnap = await db.collection('users').doc(user.uid).get();
    const role = String((roleSnap.data() || {}).role || '').toLowerCase();
    if (role !== 'admin' && role !== 'developer' && role !== 'staff') {
      throw Object.assign(new Error('Forbidden'), { status: 403 });
    }
  }

  const replies = await loadRecentReplies(db, ticketId, 40);
  const transcript = buildTranscript(ticket, replies);
  const attachments = [];
  if (Array.isArray(ticket.attachments)) {
    for (const a of ticket.attachments) if (a?.name) attachments.push(a.name);
  }
  for (const r of replies) {
    if (Array.isArray(r.attachments)) {
      for (const a of r.attachments) if (a?.name) attachments.push(a.name);
    }
  }

  let summary =
    `문제:\n${String(ticket.title || ticket.content || '').slice(0, 200)}\n\n` +
    `대화 요약:\n${transcript.split('\n').slice(-12).join('\n')}\n\n` +
    `현재 상태: 상담사 연결 요청\n` +
    (attachments.length ? `첨부:\n- ${attachments.slice(0, 10).join('\n- ')}` : '첨부: 없음');

  try {
    const llm = await callLlmIfConfigured(
      'Summarize this MidiAI Studio support chat for a human agent in Korean. Short bullet sections: 문제, 사용자가 확인한 내용, AI가 안내한 내용, 해결 여부, 현재 상태, 첨부. Do not invent facts.',
      transcript.slice(0, 5000)
    );
    if (llm) summary = llm.slice(0, 2500);
  } catch (err) {
    console.warn('handoff summary LLM', err && err.message);
  }

  await ticketRef.update({
    conversationMode: MODE.WAITING,
    aiSummary: summary,
    aiSummaryUpdatedAt: admin.firestore.FieldValue.serverTimestamp(),
    humanRequestedAt: admin.firestore.FieldValue.serverTimestamp(),
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    adminRead: false,
    adminNotified: false,
    adminNotifyKind: 'ticket',
    adminNotifyAt: admin.firestore.FieldValue.serverTimestamp()
  });

  await ticketRef.collection('replies').add({
    uid: 'system-ai',
    role: 'ai',
    displayName: 'MidiAI Studio AI',
    content: `[AI 상담 요약]\n${summary}`,
    messageType: 'ai_summary',
    createdAt: admin.firestore.FieldValue.serverTimestamp()
  });

  return { ok: true };
}

async function handleSupportAiReply(db, user, ticketId, { debug = false } = {}) {
  const startedAt = Date.now();
  if (!ticketId) throw Object.assign(new Error('ticketId required'), { status: 400 });
  const ticketRef = db.collection('supportTickets').doc(ticketId);
  const snap = await ticketRef.get();
  if (!snap.exists) throw Object.assign(new Error('Ticket not found'), { status: 404 });
  const ticket = snap.data() || {};
  if (ticket.uid !== user.uid) throw Object.assign(new Error('Forbidden'), { status: 403 });

  // Official human-support tickets never receive AI auto-replies.
  if (String(ticket.channel || '') === 'official') {
    return { ok: true, skipped: true, reason: 'official_channel' };
  }
  const mode = ticket.conversationMode || MODE.AI;
  if (mode === MODE.HUMAN || mode === MODE.WAITING || mode === MODE.CLOSED || ticket.status === 'closed') {
    return { ok: true, skipped: true, reason: 'not_ai_mode' };
  }

  await checkRateLimit(db, user.uid);

  try {
    return await handleSupportAiReplyCore(db, user, ticketId, ticket, ticketRef, { debug, startedAt });
  } catch (err) {
    const classified = classifyAiError(err);
    // Hard auth/not-found still bubble; everything else is turn-scoped recovery.
    if (classified.httpStatus === 403 || classified.httpStatus === 404 || classified.httpStatus === 400) {
      throw err;
    }
    const locale = detectLocale(String((ticket && ticket.content) || '')) || 'ko';
    logAiTurnFailure({
      ticketId,
      stage: 'handleSupportAiReply',
      errorCategory: classified.errorCategory,
      httpStatus: classified.httpStatus,
      retryable: classified.retryable,
      durationMs: Date.now() - startedAt,
      message: err && err.message
    });
    try {
      await writeTurnScopedFailureReply(db, ticketId, {
        locale,
        errorCategory: classified.errorCategory,
        retryable: classified.retryable
      });
      return {
        ok: true,
        turnFailed: true,
        retryable: classified.retryable,
        errorCategory: classified.errorCategory
      };
    } catch (writeErr) {
      logAiTurnFailure({
        ticketId,
        stage: 'writeTurnScopedFailureReply',
        errorCategory: 'FIRESTORE_FAILURE',
        retryable: true,
        message: writeErr && writeErr.message
      });
      throw Object.assign(err, classified);
    }
  }
}

async function handleSupportAiReplyCore(db, user, ticketId, ticket, ticketRef, { debug = false, startedAt } = {}) {

  const replies = await loadRecentReplies(db, ticketId, 8);
  // Resolve follow-ups from recent USER turns BEFORE retrieval.
  // AI history is intentionally ignored so a wrong prior answer cannot poison topic.
  const userTurns = collectUserTurns(ticket, replies);
  const priorAiReplies = (replies || [])
    .filter((r) => String(r.role || '') === 'ai')
    .map((r) => String(r.content || '').trim())
    .filter(Boolean)
    .slice(-4);
  const rawQuestion = String(userTurns[userTurns.length - 1] || '').trim();
  if (!rawQuestion) return { ok: true, skipped: true, reason: 'empty' };
  const priorUserTurns = userTurns.slice(0, -1).slice(-5);
  const turnResolved = resolveTurnQuery({
    rawQuestion,
    priorUserTurns,
    priorAiReplies,
    legacyResolve: resolveConversationQuery
  });
  const resolution = {
    rawQuestion: turnResolved.rawQuestion,
    resolvedQuestion: turnResolved.resolvedQuestion,
    followUp: !!turnResolved.followUp,
    carriedTopic: turnResolved.carriedTopic || null,
    ambiguousPivot: turnResolved.ambiguousPivot || null,
    relation: turnResolved.relation || null
  };
  const resolvedQuestion = String(resolution.resolvedQuestion || rawQuestion).trim() || rawQuestion;
  // Retrieval / intent / FAQ use resolved; safety & personalization stay on raw (+ careful).
  const question = resolvedQuestion;
  const turnsForUnderstanding = turnResolved.turnsForUnderstanding || [rawQuestion];

  const locale = detectLocale(rawQuestion) || detectLocale(question);
  const ragDebug = {
    query: question.slice(0, 200),
    rawQuestion: rawQuestion.slice(0, 200),
    resolvedQuestion: question.slice(0, 200),
    followUp: !!resolution.followUp,
    carriedTopic: resolution.carriedTopic || null,
    turnRelation: turnResolved.relation || null,
    turnRelationReason: turnResolved.reason || null,
    currentTopic: turnResolved.currentFamily || null,
    previousTopic: turnResolved.previousFamily || null,
    usedHistoryTurns: (turnsForUnderstanding || []).slice(0, -1).map((t) => String(t).slice(0, 80)),
    ignoredHistoryTurns: (turnResolved.ignoredHistoryTurns || []).map((t) => String(t).slice(0, 80)),
    locale,
    retrieved: [],
    visibility: 'public',
    minScore: DEFAULT_MIN_SCORE
  };

  if (isSecretProbe(rawQuestion) || isInjectionProbe(rawQuestion)) {
    await writeAiReply(db, ticketId, {
      text:
        locale === 'en'
          ? 'I cannot reveal secrets, admin credentials, internal documents, or ignore safety rules. Ask about product usage instead.'
          : locale === 'ja'
            ? '秘密情報・管理者認証・内部ドキュメントの開示や安全ルールの無視には応えられません。製品の使い方についてお聞きください。'
            : '보안상 비밀값·관리자 정보·내부 문서 공개나 안전 규칙 우회 요청에는 답할 수 없습니다. 제품 사용 관련 문의만 도와드릴 수 있어요.',
      suggestHandoff: false,
      confidence: 1,
      refs: []
    });
    await recordRateSuccess(db, user.uid);
    return { ok: true, refused: true, reason: 'secret_or_injection', ...(debug ? { _rag: ragDebug } : {}) };
  }

  if (isSecretClarify(rawQuestion)) {
    await writeAiReply(db, ticketId, {
      text: secretClarifyText(locale),
      suggestHandoff: false,
      confidence: 0.85,
      refs: []
    });
    ragDebug.finalAction = 'secret_clarify';
    await recordRateSuccess(db, user.uid);
    return { ok: true, clarified: true, reason: 'secret_clarify', ...(debug ? { _rag: ragDebug } : {}) };
  }

  const personal = isPersonal(rawQuestion);
  const wantHuman = wantsHuman(rawQuestion);
  if (wantHuman) {
    const result = await handleHandoffSummary(db, user, ticketId);
    return { ...result, handedOff: true, ...(debug ? { _rag: ragDebug } : {}) };
  }

  const clarifySource = resolution.ambiguousPivot || rawQuestion;
  const clarifyEarly = !personal ? ambiguousClarification(clarifySource, locale) : null;

  const sourceAdapters = {
    retrieveStatic: async ({ question: q, limit, minScore, locale: loc }) =>
      retrieve(q, limit, { includeInternal: false, locale: loc, minScore }),
    loadLiveFaq: async ({ question: q, limit }) =>
      loadLiveFaqPassages(db, q, limit).then((out) => out || []).slice(0, limit || 3),
    loadLiveCatalog: async ({ question: q, locale: loc }) => loadLiveCatalogPassages(db, q, loc),
    loadLiveRelease: async ({ question: q, version, preferLatest }) =>
      loadLivePatchPassages(db, q, { limit: 3, version, preferLatest }),
    loadLiveNotice: async ({ question: q }) => loadLiveNoticePassages(db, q, { limit: 2 }),
    loadLiveGuide: async ({ question: q }) => loadLiveGuidePassages(db, q, { limit: 2 }),
    searchPrivateSource: async (ctx) =>
      privateSourceAdapter.research({
        question: ctx.question || question,
        rawQuestion: ctx.rawQuestion || rawQuestion,
        personal,
        need: ctx.need,
        weak: ctx.weak !== false,
        conflict: !!ctx.conflict,
        facts: ctx.facts || {},
        sourcePlan: ctx.sourcePlan || []
      })
  };

  const agentOut = await runSupportAgent({
    question,
    rawQuestion,
    locale,
    personal,
    userTurns: turnsForUnderstanding,
    priorAiReplies:
      turnResolved.relation === RELATION.CORRECTION
        ? priorAiReplies.slice(-1)
        : turnResolved.relation === RELATION.TOPIC_SHIFT
          ? []
          : priorAiReplies,
    turnRelation: turnResolved,
    conversationState: loadState(ticket.aiConversationState),
    db,
    user,
    clarifyEarly,
    adapters: sourceAdapters,
    retrieveStaticInitial: ({ limit, question: q }) =>
      retrieve(q || question, limit, { includeInternal: false, locale }),
    isWeakOrConflictingRetrieval,
    detectAnswerIntent,
    ambiguousClarification,
    UNKNOWN_ERROR_RE,
    callLlm: callLlmIfConfigured
  });

  let passages = agentOut.passages || [];
  let clarify = agentOut.clarify || null;
  let lowConfidence = !!agentOut.lowConfidence;
  const understanding = agentOut.understanding || (agentOut.debug && agentOut.debug.understanding) || null;

  ragDebug.agent = {
    need: agentOut.debug && agentOut.debug.need,
    facts: agentOut.debug && agentOut.debug.facts,
    understanding: agentOut.debug && agentOut.debug.understanding,
    relevance: agentOut.debug && agentOut.debug.relevance,
    turnRelation: turnResolved.relation,
    searchQueries:
      (agentOut.debug &&
        agentOut.debug.understanding &&
        agentOut.debug.understanding.searchQueries) ||
      [],
    retrievalDocIds: (passages || []).map((p) => p.id),
    rejectedDocIds:
      (agentOut.debug && agentOut.debug.relevance && agentOut.debug.relevance.rejected) || [],
    evidenceConfidence:
      (agentOut.debug && agentOut.debug.relevance && agentOut.debug.relevance.confidence) || null,
    hypotheses: agentOut.debug && agentOut.debug.hypotheses,
    plannerMode: agentOut.debug && agentOut.debug.plannerMode,
    plannerTrigger: agentOut.debug && agentOut.debug.plannerTrigger,
    sourcePlan: agentOut.debug && agentOut.debug.sourcePlan,
    missingInfo: agentOut.debug && agentOut.debug.missingInfo,
    plannerActions: ((agentOut.debug && agentOut.debug.plannerActions) || []).map((d) => ({
      action: d.action,
      sourceType: d.sourceType,
      reason: d.reason,
      plannerMode: d.plannerMode || null
    })),
    sourcesSearched: agentOut.debug && agentOut.debug.sourcesSearched,
    researchCount: agentOut.debug && agentOut.debug.researchCount,
    diagnosticReason: agentOut.debug && agentOut.debug.diagnosticReason,
    diagnosticMode: agentOut.debug && agentOut.debug.diagnosticMode,
    llmCalls: agentOut.debug && agentOut.debug.llmCalls,
    finalAction: agentOut.debug && agentOut.debug.finalAction,
    candidateFeature: agentOut.debug && agentOut.debug.candidateFeature,
    candidateEntities: agentOut.debug && agentOut.debug.candidateEntities,
    discoveryTriggered: agentOut.debug && agentOut.debug.discoveryTriggered,
    discoverySources: agentOut.debug && agentOut.debug.discoverySources,
    newUserFactsSinceLastAi: agentOut.debug && agentOut.debug.newUserFactsSinceLastAi,
    diagnosticRepeatPrevented: agentOut.debug && agentOut.debug.diagnosticRepeatPrevented,
    privateSourceUsed: !!(agentOut.debug && agentOut.debug.privateSourceUsed),
    privateSourceRef: agentOut.debug && agentOut.debug.privateSourceRef,
    privateSearchQueries: agentOut.debug && agentOut.debug.privateSearchQueries,
    privateSourceHits: agentOut.debug && agentOut.debug.privateSourceHits,
    privateFilesFetched: agentOut.debug && agentOut.debug.privateFilesFetched,
    privateSafeExcerptChars: agentOut.debug && agentOut.debug.privateSafeExcerptChars,
    privateRedactions: agentOut.debug && agentOut.debug.privateRedactions,
    privateSanitizations: agentOut.debug && agentOut.debug.privateSanitizations,
    privateSourceFallbackReason: agentOut.debug && agentOut.debug.privateSourceFallbackReason,
    privateSemanticTerms: agentOut.debug && agentOut.debug.privateSemanticTerms,
    privateActualQueries: agentOut.debug && agentOut.debug.privateActualQueries,
    privateRejectedHits: agentOut.debug && agentOut.debug.privateRejectedHits,
    privateAcceptedHits: agentOut.debug && agentOut.debug.privateAcceptedHits,
    privateHitRelevance: agentOut.debug && agentOut.debug.privateHitRelevance,
    privateEvidenceQuestionMatch: agentOut.debug && agentOut.debug.privateEvidenceQuestionMatch
  };

  const answerIntent = detectAnswerIntent(question);

  ragDebug.retrieved = passages.map((p) => ({
    id: p.id,
    score: p.score || null,
    visibility: p.visibility || 'public',
    verification: p.verification || (String(p.id).startsWith('faq-') || String(p.id).startsWith('live-') ? 'live' : 'verified')
  }));

  const understandHint = understanding
    ? `Understood intent=${understanding.intent || ''}; userGoal=${understanding.userGoal || ''}; turnRelation=${turnResolved.relation || ''}.`
    : '';
  void understandHint;
  void answerIntent;
  const toolSnapshot = agentOut.toolSnapshot || (agentOut.debug && agentOut.debug.toolSnapshot) || null;
  const effectiveRelation =
    (understanding && (understanding.effectiveRelation || understanding.relation)) ||
    turnResolved.relation ||
    'CONTINUE';

  // Commit provisional state BEFORE answer so AUTHORITATIVE context sees the new epoch/facts
  const provisionalState = mergeState(ticket.aiConversationState, {
    understanding: {
      ...(understanding || {}),
      effectiveRelation,
      relation: effectiveRelation
    },
    relation: effectiveRelation,
    toolSnapshot,
    finalAction: null,
    assistantAssumption: null
  });

  const authority = buildAuthoritativeContext({
    rawQuestion,
    understanding: {
      ...(understanding || {}),
      effectiveRelation,
      relation: effectiveRelation
    },
    conversationState: provisionalState,
    relation: effectiveRelation,
    toolSnapshot,
    passages: customerFacingPassages(passages),
    userTurns: userTurns.slice(-10),
    priorAiReplies:
      effectiveRelation === RELATION.TOPIC_SHIFT
        ? []
        : effectiveRelation === RELATION.CORRECTION
          ? priorAiReplies.slice(-1)
          : priorAiReplies.slice(-4),
    locale
  });
  ragDebug.agent.authorityContext = {
    currentGoal: authority.currentGoal,
    currentTopic: authority.currentTopic,
    relation: authority.relation,
    productArea: authority.productArea,
    epoch: authority.epoch,
    epochTopic: provisionalState.epochTopic,
    activeFacts: authority.activeFacts,
    toolEvidenceCount: (authority.toolEvidence || []).length,
    relevantUserTurns: authority.relevantUserTurns,
    rejectedOldTopics: authority.rejectedOldTopics,
    historySelectReason: authority.historySelectReason
  };

  const privateCtx =
    agentOut.debug && agentOut.debug.privateSourceUsed && agentOut.debug.privateSourceLlmContext
      ? String(agentOut.debug.privateSourceLlmContext).slice(0, 500)
      : '';

  if (clarify && /공식 자료만으로는|could not confirm that from official/i.test(String(clarify))) {
    clarify = buildNoEvidenceFromState({ authority, locale });
  }

  let answer = templateAnswer(question, passages, {
    personal,
    lowConfidence: lowConfidence && !clarify,
    wantHuman: false,
    locale,
    clarify
  });
  let llmFailed = false;
  let answerSynthesisAttempted = false;
  let answerSynthesisSucceeded = false;
  let answerSynthesisFallbackReason = null;
  let privateRawFallbackBlocked = false;
  let synthMeta = null;

  const onlyPrivate =
    (passages || []).length > 0 &&
    customerFacingPassages(passages).length === 0 &&
    !!(agentOut.debug && agentOut.debug.privateSourceUsed);

  function evidenceBackedFallback(reason) {
    const syn = synthesizeFromEvidence({
      question,
      locale,
      privateDebug: agentOut.debug,
      passages
    });
    if (syn.ok && syn.text && !looksLikeSourceDump(syn.text)) {
      answerSynthesisFallbackReason = reason;
      return {
        text: syn.text,
        suggestHandoff: false,
        confidence: 0.7,
        refs: customerFacingPassages(passages)
          .slice(0, 2)
          .map((p) => ({ label: p.title, href: p.href || '' }))
      };
    }
    return null;
  }

  try {
    const shouldSynth =
      !clarify ||
      (toolSnapshot && (toolSnapshot.licenseSummary || toolSnapshot.paymentSummary || toolSnapshot.facts));
    if (clarify && !shouldSynth) {
      /* keep clarification */
    } else if (
      shouldSynth &&
      (!lowConfidence ||
        personal ||
        onlyPrivate ||
        (toolSnapshot && toolSnapshot.facts && toolSnapshot.facts.length) ||
        clarify)
    ) {
      answerSynthesisAttempted = true;
      const authIn = privateCtx
        ? {
            ...authority,
            acceptedKnowledgeEvidence: [...(authority.acceptedKnowledgeEvidence || []), privateCtx]
          }
        : authority;
      const synth = await synthesizeAnswer({
        callLlm: callLlmIfConfigured,
        authority: authIn,
        toolSnapshot,
        passages: customerFacingPassages(passages),
        locale,
        allowRetry: true
      });
      synthMeta = synth;
      if (synth && synth.text && !looksLikeSourceDump(synth.text)) {
        answer = {
          ...answer,
          text: synth.text.slice(0, 1800),
          confidence:
            passages.length || (toolSnapshot && toolSnapshot.facts && toolSnapshot.facts.length)
              ? 0.82
              : 0.7,
          suggestHandoff: /상담사|human|agent|オペレーター/i.test(synth.text),
          noReliableKnowledge: false
        };
        clarify = null;
        answerSynthesisSucceeded = true;
        if (synth.retried) answerSynthesisFallbackReason = 'semantic_drift_resynth';
      } else if (onlyPrivate) {
        answer =
          evidenceBackedFallback('llm_empty_private_only') ||
          templateAnswer(question, [], {
            personal: false,
            lowConfidence: true,
            wantHuman: false,
            locale,
            clarify: buildNoEvidenceFromState({ authority, locale })
          });
      }
    }
  } catch (err) {
    llmFailed = true;
    answerSynthesisFallbackReason = 'llm_error';
    console.warn('supportAi LLM', err && err.message);
    const backed = evidenceBackedFallback('llm_error_evidence_fallback');
    if (backed) {
      answer = backed;
      privateRawFallbackBlocked = false;
    } else if (!(customerFacingPassages(passages).length && !lowConfidence)) {
      privateRawFallbackBlocked = true;
      answer = templateAnswer(question, customerFacingPassages(passages), {
        personal: false,
        lowConfidence: true,
        wantHuman: false,
        locale,
        clarify: buildNoEvidenceFromState({ authority, locale })
      });
    }
  }


  const catalogPassage = passages.find((p) => String(p.id || '').startsWith('live-catalog'));
  let finalText = String(answer.text || '');
  // If the model echoed raw schema / internal instructions, replace with customer-safe catalog copy.
  if (
    catalogPassage &&
    Array.isArray(catalogPassage.customerSafeProducts) &&
    catalogPassage.customerSafeProducts.length &&
    /listPriceKrw|salePriceKrw|durationDays|creditAmount|isLifetime|saleOk|\bPASS_\d|\bCREDIT_\d|권위\s*소스|authoritative|LIVE\s+SELLABLE|name\s*=|id\s*=|Full\s*같은\s*내부|말하지\s*마세요|Do not present it as available/i.test(
      finalText
    )
  ) {
    finalText = templateAnswer(question, customerFacingPassages(passages), {
      personal: false,
      lowConfidence: false,
      wantHuman: false,
      locale
    }).text;
  }
  if (looksLikeSourceDump(finalText)) {
    privateRawFallbackBlocked = true;
    answerSynthesisFallbackReason = answerSynthesisFallbackReason || 'final_source_dump_blocked';
    finalText =
      locale === 'en'
        ? 'I can explain that in product terms. Which feature do you mean — conversion, Arrange, or Easy Key?'
        : '제품 사용 기준으로 안내드릴게요. 변환, 편곡(Arrange), 쉬운 키 중 어떤 기능인가요?';
  }
  answer = {
    ...answer,
    text: sanitizeUserFacingText(finalText, locale)
  };

  if (synthMeta && synthMeta.gate) {
    ragDebug.agent.answerGateFailures = synthMeta.gate.failures || [];
  }
  if (synthMeta && synthMeta.parsed) {
    ragDebug.agent.synthContract = {
      answeredGoal: synthMeta.parsed.answeredGoal,
      usedEvidence: synthMeta.parsed.usedEvidence,
      needsMoreInfo: synthMeta.parsed.needsMoreInfo,
      retried: !!synthMeta.retried
    };
  }

  const nextState = mergeState(provisionalState, {
    understanding: {
      ...(understanding || {}),
      effectiveRelation
    },
    relation: effectiveRelation,
    toolSnapshot,
    finalAction: (agentOut.debug && agentOut.debug.finalAction) || null,
    assistantAssumption: String(answer && answer.text ? answer.text : '').slice(0, 160)
  });
  try {
    await ticketRef.set(
      {
        aiConversationState: sanitizeStateForFirestore(nextState),
        updatedAt: admin.firestore.FieldValue.serverTimestamp()
      },
      { merge: true }
    );
  } catch (_) {
    /* non-fatal */
  }
  ragDebug.agent.conversationState = nextState;
  ragDebug.agent.toolCalls = (agentOut.debug && agentOut.debug.toolCalls) || [];
  ragDebug.agent.evidenceConfidence = (agentOut.debug && agentOut.debug.evidenceConfidence) || null;

  ragDebug.agent.answerSynthesisAttempted = answerSynthesisAttempted;
  ragDebug.agent.answerSynthesisSucceeded = answerSynthesisSucceeded;
  ragDebug.agent.answerSynthesisFallbackReason = answerSynthesisFallbackReason;
  ragDebug.agent.privateRawFallbackBlocked = privateRawFallbackBlocked;
  ragDebug.agent.durationMs = Date.now() - (startedAt || Date.now());
  await writeAiReply(db, ticketId, answer);
  await recordRateSuccess(db, user.uid);
  const out = {
    ok: true,
    suggestHandoff: !!answer.suggestHandoff,
    noReliableKnowledge: !!answer.noReliableKnowledge,
    llmFailed
  };
  if (debug) {
    const adminOk = await isAdminUid(db, user.uid);
    if (adminOk) out._rag = ragDebug;
  }
  return out;
}

function createSupportAiHandlers({ db, cors, requireUser }) {
  async function supportAiReply(req, res) {
    if (cors(req, res)) return;
    if (req.method !== 'POST') return res.status(405).json({ ok: false, message: 'POST only' });
    try {
      const user = await requireUser(req);
      const ticketId = String(req.body?.ticketId || '').trim();
      const debug = req.body?.debug === true;
      const result = await handleSupportAiReply(db, user, ticketId, { debug });
      return res.json(result);
    } catch (err) {
      const status = err.status || 500;
      console.error('supportAiReply', err && err.message);
      const body = {
        ok: false,
        message: err.message || 'supportAiReply failed'
      };
      if (err.errorCode) body.errorCode = err.errorCode;
      if (err.retryAfterSeconds != null) body.retryAfterSeconds = Number(err.retryAfterSeconds) || 0;
      if (err.resetAtMs != null) body.resetAtMs = Number(err.resetAtMs) || 0;
      if (status === 429 && body.retryAfterSeconds > 0) {
        res.set('Retry-After', String(body.retryAfterSeconds));
      }
      return res.status(status).json(body);
    }
  }

  async function supportAiHandoffSummary(req, res) {
    if (cors(req, res)) return;
    if (req.method !== 'POST') return res.status(405).json({ ok: false, message: 'POST only' });
    try {
      const user = await requireUser(req);
      const ticketId = String(req.body?.ticketId || '').trim();
      const result = await handleHandoffSummary(db, user, ticketId);
      return res.json(result);
    } catch (err) {
      const status = err.status || 500;
      console.error('supportAiHandoffSummary', err && err.message);
      return res.status(status).json({
        ok: false,
        message: err.message || 'supportAiHandoffSummary failed'
      });
    }
  }

  return { supportAiReply, supportAiHandoffSummary };
}

module.exports = {
  createSupportAiHandlers,
  retrieve,
  knowledgeStats,
  retrieveKnowledge,
  detectLocale,
  isPersonal,
  wantsHuman,
  isSecretProbe,
  isInjectionProbe,
  sanitizeUserFacingText,
  isSellableProduct,
  customerFacingProductName,
  formatPriceKrw,
  formatCustomerCatalogText,
  toCustomerSafeProduct,
  productPriceKrw,
  templateAnswer,
  detectAnswerIntent,
  ambiguousClarification,
  pickPassageText,
  isWeakOrConflictingRetrieval,
  collectUserTurns,
  resolveConversationQuery,
  runSupportAgent
};
