/* 전자세금계산서 앱 — 손택스로 넘기기 전 검사
   errors: 고쳐야 발행 준비 완료가 되는 것 / warnings: 확인만 하면 되는 것 */

// 사업자등록번호 10자리 검증(국세청 검증 공식)
function bizNoValid(no) {
  const d = String(no || '').replace(/\D/g, '');
  if (d.length !== 10) return false;
  const w = [1, 3, 7, 1, 3, 7, 1, 3, 5];
  let s = 0;
  for (let i = 0; i < 9; i++) s += +d[i] * w[i];
  s += Math.floor((+d[8] * 5) / 10);
  return (10 - (s % 10)) % 10 === +d[9];
}
const fmtBizNo = (no) => { const d = String(no || '').replace(/\D/g, ''); return d.length === 10 ? `${d.slice(0, 3)}-${d.slice(3, 5)}-${d.slice(5)}` : (no || ''); };

const OK_CHAR = /^[ -~·×‘-”…　-〿ㄱ-ㆎ가-힣一-鿿！-～]$/u;
function badChars(s) { const o = new Set(); for (const c of String(s || '')) if (!OK_CHAR.test(c)) o.add(c); return [...o]; }
function brokenText(s) {
  const t = String(s || '');
  return /\b(undefined|NaN|null|Infinity)\b|\[object/.test(t) || /�/.test(t) || /[À-ÿ][\u0080-¿‘-„€]/.test(t) || /\?{3,}/.test(t);
}

function validDate(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s || '')) return false;
  const [y, m, d] = s.split('-').map(Number), t = new Date(y, m - 1, d);
  return t.getFullYear() === y && t.getMonth() === m - 1 && t.getDate() === d;
}
// 쉬는 날: 토·일, 해마다 같은 날 공휴일, 설·추석·부처님오신날·대체공휴일(연도별 목록 — 해마다 1월에 다음 해 것을 더할 것)
// 출처: 2026·2027년 공휴일 달력(트래블로카·네이버 블로그 두 곳 대조, 2026-12-18 확인). 노동절·제헌절은 2026년부터 공휴일.
const FIXED_HOLIDAYS = ['01-01', '03-01', '05-01', '05-05', '06-06', '07-17', '08-15', '10-03', '10-09', '12-25'];
const YEAR_HOLIDAYS = new Set([
  '2026-02-16', '2026-02-17', '2026-02-18', '2026-03-02', '2026-05-24', '2026-05-25', '2026-06-03', '2026-08-17',
  '2026-09-24', '2026-09-25', '2026-09-26', '2026-10-05',
  '2027-02-06', '2027-02-07', '2027-02-08', '2027-02-09', '2027-05-03', '2027-05-13', '2027-07-19', '2027-08-16',
  '2027-09-14', '2027-09-15', '2027-09-16', '2027-10-04', '2027-10-11', '2027-12-27',
]);
const ymdOf = (t) => `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`;
function isOffDay(t) {
  const w = t.getDay(), s = ymdOf(t);
  return w === 0 || w === 6 || FIXED_HOLIDAYS.includes(s.slice(5)) || YEAR_HOLIDAYS.has(s);
}
// 발급기한: 공급일(작성일자)이 속한 달의 다음 달 10일. 그날이 토·일·공휴일이면 다음 평일(국세기본법 제5조 기한 특례)
function deadlineOf(date) {
  const [y, m] = date.split('-').map(Number);
  const t = new Date(y, m, 10); // m은 다음 달(0부터 세므로)
  while (isOffDay(t)) t.setDate(t.getDate() + 1);
  return ymdOf(t);
}

function checkInvoice(v, b) {
  const E = [], W = [];
  // 공급자(설정)
  if (!bizNoValid(b.bizNo)) E.push('내 사업자등록번호가 비었거나 맞지 않는 번호입니다 (⚙️ 설정)');
  if (!b.name) E.push('내 상호가 비어 있습니다 (⚙️ 설정)');
  if (!b.ceo) E.push('내 대표자 성명이 비어 있습니다 (⚙️ 설정)');
  // 공급받는자
  const p = v.partner || {};
  const pd = String(p.bizNo || '').replace(/\D/g, '');
  if (!pd) E.push('공급받는자 사업자등록번호가 비어 있습니다');
  else if (pd.length === 13) W.push('공급받는자 칸에 13자리(주민등록번호)를 넣었습니다. 사업자가 아닌 개인에게 발급할 때만 쓰세요');
  else if (!bizNoValid(pd)) E.push(`공급받는자 사업자등록번호(${p.bizNo})가 맞지 않는 번호입니다. 다시 확인해 주세요`);
  if (pd && pd === String(b.bizNo || '').replace(/\D/g, '')) E.push('공급받는자 번호가 내 사업자등록번호와 같습니다');
  if (!p.name) E.push('공급받는자 상호가 비어 있습니다');
  if (!p.ceo) W.push('공급받는자 대표자 성명이 비어 있습니다(손택스에서 번호 조회 때 채워질 수 있음)');
  if (!p.email) W.push('공급받는자 이메일이 없습니다. 이메일이 있어야 거래처가 계산서를 메일로 받습니다');
  else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(p.email)) E.push('공급받는자 이메일 형식이 맞지 않습니다');
  // 날짜·기한
  const today = todayStr();
  if (!validDate(v.date)) E.push('작성일자가 올바른 날짜가 아닙니다');
  else {
    if (v.date > today) E.push(`작성일자(${v.date})가 오늘보다 뒤입니다`);
    const dl = deadlineOf(v.date);
    if (v.status !== '발행완료' && today > dl) W.push(`발급기한(${dl})이 지났습니다. 늦게 발급하면 가산세 대상이 될 수 있으니 세무 담당자에게 확인하세요`);
  }
  // 품목
  const L = v.lines || [];
  if (!L.length) E.push('품목이 없습니다');
  L.forEach((l, i) => {
    const nm = l.name || `${i + 1}번째 품목`;
    if (!String(l.name || '').trim()) E.push(`${i + 1}번째 품목 이름이 비어 있습니다`);
    if (!Number.isInteger(+l.supply) || +l.supply <= 0) E.push(`'${nm}' 공급가액이 0원이거나 잘못됐습니다`);
    if (!Number.isInteger(+l.tax) || +l.tax < 0) E.push(`'${nm}' 세액이 잘못됐습니다`);
    if (v.kind === '영세율' && +l.tax !== 0) E.push(`영세율인데 '${nm}' 세액이 0원이 아닙니다`);
    if (v.kind === '과세' && Math.abs(+l.tax - Math.floor(+l.supply * 0.1)) > 1) W.push(`'${nm}' 세액(${(+l.tax).toLocaleString('ko-KR')}원)이 공급가액의 10%와 다릅니다`);
    if (l.qty !== '' && l.qty != null && l.price !== '' && l.price != null && Math.abs(+l.qty * +l.price - +l.supply) > 1) W.push(`'${nm}' 수량×단가가 공급가액과 다릅니다`);
    if (l.md && validDate(v.date)) {
      const mm = +String(l.md).split('/')[0];
      if (mm && mm !== +v.date.slice(5, 7)) E.push(`'${nm}' 월일(${l.md})이 작성일자와 다른 달입니다. 세금계산서는 같은 달 거래만 묶을 수 있습니다`);
    }
  });
  if (L.length > 16) E.push('품목이 16줄보다 많습니다. 나눠서 발행해 주세요');
  // 깨진 글자·쓸 수 없는 글자
  const fields = [['내 상호', b.name], ['내 대표자', b.ceo], ['공급받는자 상호', p.name], ['공급받는자 대표자', p.ceo], ['공급받는자 주소', p.addr], ['비고', v.note], ...L.flatMap((l, i) => [[`품목 ${i + 1}`, l.name], [`품목 ${i + 1} 규격`, l.spec]])];
  for (const [k, s] of fields) {
    if (!s) continue;
    if (brokenText(s)) E.push(`${k}에 깨진 글자나 잘못된 값(undefined 등)이 있습니다`);
    const bc = badChars(s);
    if (bc.length) E.push(`${k}에 쓸 수 없는 글자(이모지·특수문자)가 있습니다: ${bc.slice(0, 5).map((c) => `'${c}'`).join(', ')}`);
  }
  return { errors: [...new Set(E)], warnings: [...new Set(W)] };
}
