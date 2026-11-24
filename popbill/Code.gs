/**
 * 전자세금계산서 앱 ↔ 팝빌(Popbill) 중계 — Google Apps Script 웹 앱
 *
 * 왜 필요한가: 팝빌 API 키(SecretKey)를 폰 앱(공개 웹)에 넣으면 누구나 볼 수 있다.
 * 그래서 키는 이 스크립트의 '스크립트 속성'에만 두고, 앱은 이 웹 앱에만 요청한다.
 *
 * ── 스크립트 속성(프로젝트 설정 → 스크립트 속성)에 직접 넣을 값 ──
 *   POPBILL_LINK_ID     팝빌 연동신청 후 받은 LinkID
 *   POPBILL_SECRET_KEY  팝빌 연동신청 후 받은 SecretKey
 *   CORP_NUM            내 사업자등록번호 10자리('-' 없이)
 *   POPBILL_USER_ID     팝빌 회원 아이디(인증서 등록·포인트 충전 화면 열 때 사용, 선택)
 *   MODE                TEST(테스트 환경, 실제 발행 안 됨) 또는 REAL(실제 국세청 발행)
 *   APP_KEY             앱과 이 스크립트만 아는 암호(아무 긴 문자열). 앱 설정에도 같은 값을 넣음
 *
 * 앱에서 오는 요청(JSON, text/plain): { key, action, ... }
 *   action 'ping'     → 연결·설정 확인(모드, 인증서, 잔여 포인트, 발행 단가)
 *   action 'issue'    → 세금계산서 즉시 발행(RegistIssue). 같은 문서번호는 두 번 발행되지 않음
 *   action 'certUrl'  → 공동인증서 등록 화면 주소(30초 동안만 유효)
 *   action 'chargeUrl'→ 포인트 충전 화면 주소(30초 동안만 유효)
 */

const VERSION = 1;

function doPost(e) {
  try {
    const d = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    const P = props_();
    if (!P.APP_KEY || d.key !== P.APP_KEY) return json_({ ok: false, error: 'denied' });
    if (d.action === 'ping') return json_(ping_(P));
    if (d.action === 'issue') return json_(withLock_(() => issue_(P, d.invoice)));
    if (d.action === 'certUrl') return json_({ ok: true, url: popupUrl_(P, 'CERT') });
    if (d.action === 'chargeUrl') return json_({ ok: true, url: popupUrl_(P, 'CHRG') });
    return json_({ ok: false, error: '알 수 없는 요청' });
  } catch (err) {
    return json_({ ok: false, error: String(err && err.message || err) });
  }
}
function doGet() { return ContentService.createTextOutput('tax-invoice popbill relay v' + VERSION); }

/* ───────── 설정 ───────── */
function props_() {
  const p = PropertiesService.getScriptProperties().getProperties();
  const mode = String(p.MODE || 'TEST').toUpperCase() === 'REAL' ? 'REAL' : 'TEST';
  return {
    LINK_ID: (p.POPBILL_LINK_ID || '').trim(),
    SECRET: (p.POPBILL_SECRET_KEY || '').trim(),
    CORP: String(p.CORP_NUM || '').replace(/\D/g, ''),
    USER_ID: (p.POPBILL_USER_ID || '').trim(),
    APP_KEY: (p.APP_KEY || '').trim(),
    MODE: mode,
    SID: mode === 'REAL' ? 'POPBILL' : 'POPBILL_TEST',
    API: mode === 'REAL' ? 'https://popbill.linkhub.co.kr' : 'https://popbill-test.linkhub.co.kr',
  };
}
function need_(P) {
  const miss = [];
  if (!P.LINK_ID) miss.push('POPBILL_LINK_ID');
  if (!P.SECRET) miss.push('POPBILL_SECRET_KEY');
  if (P.CORP.length !== 10) miss.push('CORP_NUM(10자리)');
  if (miss.length) throw new Error('스크립트 속성에 값이 없습니다: ' + miss.join(', '));
}

/* ───────── 팝빌 인증 토큰(30분 유효, 25분 캐시) ───────── */
function token_(P) {
  need_(P);
  const cache = CacheService.getScriptCache();
  const ck = 'pb_tok_' + P.SID + '_' + P.CORP;
  const hit = cache.get(ck);
  if (hit) return hit;
  const body = JSON.stringify({ access_id: P.CORP, scope: ['110', 'member'] });
  const digest = Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, body, Utilities.Charset.UTF_8));
  const dt = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const uri = '/' + P.SID + '/Token';
  const sts = ['POST', digest, dt, '*', '2.0', uri].join('\n');
  const sig = Utilities.base64Encode(Utilities.computeHmacSignature(Utilities.MacAlgorithm.HMAC_SHA_256, Utilities.newBlob(sts).getBytes(), Utilities.base64Decode(P.SECRET)));
  const r = UrlFetchApp.fetch('https://auth.linkhub.co.kr' + uri, {
    method: 'post', contentType: 'application/json', payload: body, muteHttpExceptions: true,
    headers: { Authorization: 'LINKHUB ' + P.LINK_ID + ' ' + sig, 'x-lh-date': dt, 'x-lh-version': '2.0', 'x-lh-forwarded': '*' },
  });
  const j = parse_(r);
  if (!j.session_token) throw new Error('팝빌 인증 실패: ' + (j.message || r.getResponseCode()) + (j.code ? ' (' + j.code + ')' : ''));
  cache.put(ck, j.session_token, 25 * 60);
  return j.session_token;
}
function call_(P, method, url, payload, extraHeaders) {
  const opt = { method: method, muteHttpExceptions: true, headers: Object.assign({ Authorization: 'Bearer ' + token_(P), 'Accept-Language': 'ko-KR' }, extraHeaders || {}) };
  if (P.USER_ID) opt.headers['X-PB-UserID'] = P.USER_ID;
  if (payload !== undefined) { opt.contentType = 'application/json'; opt.payload = JSON.stringify(payload); }
  const r = UrlFetchApp.fetch(url, opt);
  return { status: r.getResponseCode(), body: parse_(r) };
}
function parse_(r) { try { return JSON.parse(r.getContentText('UTF-8')); } catch (e) { return { message: r.getContentText().slice(0, 200) }; } }

/* ───────── ping: 설정·인증서·포인트 확인 ───────── */
function ping_(P) {
  const out = { ok: true, version: VERSION, mode: P.MODE, corp: P.CORP ? P.CORP.slice(0, 3) + '-' + P.CORP.slice(3, 5) + '-' + P.CORP.slice(5) : '' };
  try { need_(P); token_(P); out.auth = true; } catch (e) { out.auth = false; out.authError = e.message; return out; }
  const cert = call_(P, 'get', P.API + '/Taxinvoice/CertCheck');
  out.cert = cert.body.code === 1;
  out.certMsg = cert.body.message || '';
  if (out.cert) { const ex = call_(P, 'get', P.API + '/Taxinvoice?cfg=CERT'); out.certExpire = ex.body.certificateExpiration || ''; }
  const bal = call_(P, 'get', 'https://auth.linkhub.co.kr/' + P.SID + '/Point');
  out.point = bal.body.remainPoint != null ? Number(bal.body.remainPoint) : null;
  const uc = call_(P, 'get', P.API + '/Taxinvoice?cfg=UNITCOST');
  out.unitCost = uc.body.unitCost != null ? Number(uc.body.unitCost) : null;
  return out;
}

/* ───────── 즉시 발행 ───────── */
function issue_(P, v) {
  if (!v) throw new Error('계산서 내용이 없습니다');
  // 앱이 보낸 공급자 번호와 이 스크립트의 사업자번호가 다르면 막는다(다른 사업자로 발행 방지)
  if (String(v.supplier && v.supplier.bizNo || '').replace(/\D/g, '') !== P.CORP) throw new Error('앱의 내 사업자등록번호가 스크립트 속성 CORP_NUM과 다릅니다');
  const ymd = (s) => String(s || '').replace(/\D/g, '').slice(0, 8);
  const S = v.supplier, B = v.partner;
  const lines = (v.lines || []).map((l, i) => ({
    serialNum: i + 1,
    purchaseDT: ymd(l.date),
    itemName: String(l.name || '').slice(0, 100),
    spec: String(l.spec || '').slice(0, 60),
    qty: l.qty === '' || l.qty == null ? '' : String(l.qty),
    unitCost: l.price === '' || l.price == null ? '' : String(l.price),
    supplyCost: String(Math.trunc(Number(l.supply) || 0)),
    tax: String(Math.trunc(Number(l.tax) || 0)),
  }));
  const supply = lines.reduce((a, l) => a + Number(l.supplyCost), 0);
  const tax = lines.reduce((a, l) => a + Number(l.tax), 0);
  if (!lines.length || supply <= 0) throw new Error('품목·공급가액이 없습니다');
  if (Number(v.totals && v.totals.total) !== supply + tax) throw new Error('합계가 맞지 않습니다(앱 ' + (v.totals && v.totals.total) + ' / 계산 ' + (supply + tax) + ')');
  const mgtKey = String(v.mgtKey || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24);
  if (mgtKey.length < 6) throw new Error('문서번호가 잘못됐습니다');
  const bNo = String(B.bizNo || '').replace(/\D/g, '');
  const body = {
    issueType: '정발행', taxType: v.kind === '영세율' ? '영세' : '과세', chargeDirection: '정과금',
    writeDate: ymd(v.date), purposeType: v.purpose === '영수' ? '영수' : '청구',
    supplyCostTotal: String(supply), taxTotal: String(tax), totalAmount: String(supply + tax),
    remark1: String(v.note || '').slice(0, 150),
    invoicerMgtKey: mgtKey, invoicerCorpNum: P.CORP,
    invoicerCorpName: S.name, invoicerCEOName: S.ceo, invoicerAddr: S.addr || '', invoicerBizType: S.type || '', invoicerBizClass: S.item || '',
    invoiceeType: bNo.length === 13 ? '개인' : '사업자', invoiceeCorpNum: bNo,
    invoiceeCorpName: B.name, invoiceeCEOName: B.ceo, invoiceeAddr: B.addr || '', invoiceeBizType: B.type || '', invoiceeBizClass: B.item || '',
    invoiceeEmail1: B.email || '',
    detailList: lines,
  };
  const r = call_(P, 'post', P.API + '/Taxinvoice', body, { 'X-HTTP-Method-Override': 'ISSUE' });
  if (r.body.code !== 1) return { ok: false, mode: P.MODE, error: (r.body.message || '발행 실패') + (r.body.code ? ' (오류코드 ' + r.body.code + ')' : ''), code: r.body.code };
  return { ok: true, mode: P.MODE, ntsConfirmNum: r.body.ntsConfirmNum || '', issueDT: r.body.issueDT || '', mgtKey: mgtKey, message: r.body.message || '발행 완료' };
}

/* ───────── 팝빌 화면 주소(인증서 등록 CERT / 포인트 충전 CHRG) ───────── */
function popupUrl_(P, tg) {
  const r = call_(P, 'get', P.API + '/Member?TG=' + tg);
  if (!r.body.url) throw new Error((r.body.message || '주소를 받지 못했습니다') + (P.USER_ID ? '' : ' (스크립트 속성 POPBILL_USER_ID 필요할 수 있음)'));
  return r.body.url;
}

/* ───────── 도우미 ───────── */
function withLock_(fn) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) throw new Error('다른 발행이 처리 중입니다. 잠시 뒤 다시 시도하세요');
  try { return fn(); } finally { lock.releaseLock(); }
}
function json_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }

/** 편집기에서 실행해 설정을 확인한다(키 값은 로그에 찍지 않음). */
function 설정확인() {
  const P = props_();
  Logger.log('모드: ' + P.MODE + ' / LinkID: ' + (P.LINK_ID ? '있음' : '없음') + ' / SecretKey: ' + (P.SECRET ? '있음' : '없음') + ' / 사업자번호: ' + (P.CORP.length === 10 ? '있음' : '없음') + ' / APP_KEY: ' + (P.APP_KEY ? '있음' : '없음'));
  Logger.log(JSON.stringify(ping_(P)));
}
