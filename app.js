/* 전자세금계산서 — 앱에서 작성·검사하고 손택스(국세청 앱)에서 전자서명·발행한다.
 * 홈택스는 개인이 쓸 수 있는 발행 API가 없어서, 이 앱은 발행 직전까지(작성·세액 계산·검사·항목 복사)와
 * 발행 뒤 기록(승인번호·월별 합계)을 맡는다. 실제 발행·국세청 전송은 손택스/홈택스가 한다.
 * 모든 데이터는 이 폰(브라우저)의 IndexedDB('taxinv')에만 저장된다. 서버로 보내지 않는다.
 */
'use strict';

const APP_VERSION = '1.2.5';
const BACKUP_STORES = ['invoices', 'partners', 'settings'];
const SONTAX_PKG = 'kr.go.nts.android';

/* ───────── 저장소(IndexedDB) ───────── */
const DB = (() => {
  let dbp = null;
  function open() {
    if (!dbp) dbp = new Promise((res, rej) => {
      const r = indexedDB.open('taxinv', 1);
      r.onupgradeneeded = () => {
        const d = r.result;
        for (const [n, k] of [['invoices', 'id'], ['partners', 'id'], ['settings', 'key']]) if (!d.objectStoreNames.contains(n)) d.createObjectStore(n, { keyPath: k });
      };
      r.onblocked = () => alert('앱이 다른 탭에서도 열려 있습니다. 다른 탭을 닫고 다시 열어 주세요.');
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    return dbp;
  }
  async function run(store, mode, fn) {
    const d = await open();
    return new Promise((res, rej) => {
      const t = d.transaction(store, mode);
      let out;
      const req = fn(t.objectStore(store));
      if (req) req.onsuccess = () => { out = req.result; };
      t.oncomplete = () => res(out);
      t.onerror = () => rej(t.error);
      t.onabort = () => rej(t.error || new Error('저장 취소됨'));
    });
  }
  return {
    all: (s) => run(s, 'readonly', (st) => st.getAll()),
    get: (s, id) => run(s, 'readonly', (st) => st.get(id)),
    put: (s, v) => run(s, 'readwrite', (st) => st.put(v)),
    del: (s, id) => run(s, 'readwrite', (st) => st.delete(id)),
    clear: (s) => run(s, 'readwrite', (st) => st.clear()),
  };
})();
async function getSetting(key, def) { const r = await DB.get('settings', key); return r ? r.value : def; }
const setSetting = (key, value) => DB.put('settings', { key, value });
async function bizInfo() { return { bizNo: '', name: '', ceo: '', ...(await getSetting('biz', {})) }; }

/* ───────── 도우미 ───────── */
const $ = (s, el = document) => el.querySelector(s);
const view = () => $('#view');
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const won = (n) => (Number(n) || 0).toLocaleString('ko-KR') + '원';
const num = (n) => (Number(n) || 0).toLocaleString('ko-KR');
const digits = (s) => String(s || '').replace(/\D/g, '');
const pad = (n) => String(n).padStart(2, '0');
function nowISO(d = new Date()) {
  const o = -d.getTimezoneOffset(), a = Math.abs(o);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${o >= 0 ? '+' : '-'}${pad(Math.floor(a / 60))}:${pad(a % 60)}`;
}
const todayStr = () => nowISO().slice(0, 10);
const monthStr = () => todayStr().slice(0, 7);
function fmtDate(s) { if (!s) return ''; const [, m, d] = s.slice(0, 10).split('-'); return `${+m}/${+d}(${'일월화수목금토'[new Date(s.slice(0, 10) + 'T00:00').getDay()]})`; }
function toast(msg) { const t = $('#toast'); t.textContent = msg; t.classList.add('on'); clearTimeout(toast.h); toast.h = setTimeout(() => t.classList.remove('on'), 2200); }
function setTitle(t, back) { $('#title').textContent = t; $('#backBtn').hidden = !back; }
const opts = (arr, sel) => arr.map((v) => `<option${v === sel ? ' selected' : ''}>${esc(v)}</option>`).join('');

// 합계: 공급가액·세액·합계금액
function sums(v) {
  const supply = (v.lines || []).reduce((a, l) => a + (+l.supply || 0), 0);
  const tax = (v.lines || []).reduce((a, l) => a + (+l.tax || 0), 0);
  return { supply, tax, total: supply + tax };
}
// 세액 기본 계산: 과세 10%(원 단위 미만 버림), 영세율 0
const autoTax = (supply, kind) => (kind === '영세율' ? 0 : Math.floor((+supply || 0) * 0.1));

async function nextNo(date) {
  const y = (date || todayStr()).slice(0, 4);
  const seq = await getSetting('seq', {});
  const n = (seq[y] || 0) + 1;
  await setSetting('seq', { ...seq, [y]: n });
  return `${y}-${String(n).padStart(4, '0')}`;
}

/* ───────── 라우터 ───────── */
const routes = [
  [/^#?\/?$/, 'list', viewList],
  [/^#\/new$/, 'new', () => viewEdit(null)],
  [/^#\/edit\/([\w-]+)$/, 'list', (m) => viewEdit(m[1])],
  [/^#\/copy\/([\w-]+)$/, 'new', (m) => viewEdit(null, m[1])],
  [/^#\/i\/([\w-]+)$/, 'list', (m) => viewInvoice(m[1])],
  [/^#\/partners$/, 'partners', viewPartners],
  [/^#\/settings$/, 'settings', viewSettings],
];
async function render() {
  const h = (location.hash || '#/').split('?')[0];
  for (const [re, tab, fn] of routes) {
    const m = h.match(re);
    if (m) {
      document.querySelectorAll('.tabs a').forEach((a) => a.classList.toggle('on', a.dataset.tab === tab));
      try { await fn(m); } catch (e) { console.error(e); view().innerHTML = `<div class="card errbox">오류: ${esc(e.message)}</div>`; }
      window.scrollTo(0, 0);
      return;
    }
  }
  location.hash = '#/';
}
window.addEventListener('hashchange', render);
$('#backBtn').addEventListener('click', () => (history.length > 1 ? history.back() : (location.hash = '#/')));

/* ───────── 목록 ───────── */
async function viewList() {
  setTitle('전자세금계산서');
  const [vs, b] = await Promise.all([DB.all('invoices'), bizInfo()]);
  vs.sort((a, c) => (c.date || '').localeCompare(a.date || '') || (c.createdAt || '').localeCompare(a.createdAt || ''));
  let ym = sessionStorage.getItem('tiM') || monthStr(), q = '', st = sessionStorage.getItem('tiSt') || 'all';
  const today = todayStr();
  const late = vs.filter((v) => v.status === '작성중' && validDate(v.date) && today > deadlineOf(v.date));
  const soon = vs.filter((v) => v.status === '작성중' && validDate(v.date) && today <= deadlineOf(v.date));
  const draw = () => {
    const inM = vs.filter((v) => (v.date || '').startsWith(ym) && v.status !== '취소');
    const done = inM.filter((v) => v.status === '발행완료');
    const S = (arr, k) => arr.reduce((a, v) => a + sums(v)[k], 0);
    $('#ls_sum').innerHTML = `<div class="grid2" style="grid-template-columns:repeat(3,1fr)"><div><div class="muted">공급가액</div><b style="font-size:18px">${won(S(done, 'supply'))}</b></div><div><div class="muted">세액</div><b style="font-size:18px">${won(S(done, 'tax'))}</b></div><div><div class="muted">발행</div><b style="font-size:18px">${done.length}건</b></div></div>
      <div class="muted" style="margin-top:6px;font-size:12px">발행완료로 표시한 것만 합칩니다 · 작성중 ${inM.length - done.length}건</div>`;
    const s = q.trim(), sd = digits(s);
    const L0 = (s ? vs : vs.filter((v) => (v.date || '').startsWith(ym))).filter((v) => !s || (v.partner?.name || '').includes(s) || (sd && digits(v.partner?.bizNo).includes(sd)) || (v.lines || []).some((l) => (l.name || '').includes(s)) || (v.ntsNo || '').includes(s));
    const cnt = { all: L0.length, done: L0.filter((v) => v.status === '발행완료').length };
    cnt.wait = cnt.all - cnt.done;
    const L = L0.filter((v) => st === 'all' || (st === 'done' ? v.status === '발행완료' : v.status !== '발행완료'));
    $('#ls_st').innerHTML = [['all', '전체'], ['wait', '📝 발행 전'], ['done', '✅ 발행완료']].map(([k, n]) => `<button class="chip${st === k ? ' on' : ''}" data-st="${k}" type="button">${n} ${cnt[k]}</button>`).join('');
    $('#ls_st').querySelectorAll('[data-st]').forEach((b) => { b.onclick = () => { st = b.dataset.st; sessionStorage.setItem('tiSt', st); draw(); }; });
    $('#ls_list').innerHTML = L.map((v) => {
      const T = sums(v), isDone = v.status === '발행완료';
      return `<a class="item${isDone ? ' issued' : ''}" href="#/i/${v.id}"><div class="row spread"><span class="t">${isDone ? '✅ ' : ''}${esc(v.partner?.name || '거래처 없음')}</span><span class="badge s-${esc(v.status)}">${esc(v.status)}</span></div>
        <div class="row spread muted"><span>${esc(fmtDate(v.date))} · ${esc((v.lines || [])[0]?.name || '')}${(v.lines || []).length > 1 ? ` 외 ${v.lines.length - 1}` : ''}</span><b style="color:var(--ink)">${won(T.total)}</b></div>
        ${isDone ? `<div class="issuedline">발행 ${esc(fmtDate((v.issuedAt || '').slice(0, 10)))}${v.via === '팝빌' ? ' · 팝빌' : ''}${v.ntsNo ? ` · 승인번호 …${esc(digits(v.ntsNo).slice(-8))}` : ' · 승인번호 없음'}</div>` : ''}</a>`;
    }).join('') || `<div class="muted">${s ? '찾는 계산서가 없습니다.' : st === 'done' ? '발행완료로 표시한 계산서가 없습니다.' : st === 'wait' ? '발행 기다리는 계산서가 없습니다.' : '이 달에 쓴 계산서가 없습니다.'}</div>`;
  };
  view().innerHTML = `
    ${!(bizNoValid(b.bizNo) && b.name) ? '<a class="card warnbox" href="#/settings" style="display:block;text-decoration:none">처음이세요? ⚙️ 설정에서 내 사업자 정보(공급자)를 먼저 넣어 주세요 ›</a>' : ''}
    ${late.length ? `<div class="card errbox" style="margin-top:0">⏰ 발급기한이 지난 작성중 계산서 ${late.length}건: ${late.slice(0, 3).map((v) => `<a href="#/i/${v.id}">${esc(v.partner?.name || '')} ${esc(fmtDate(v.date))}</a>`).join(', ')}</div>` : ''}
    ${soon.length ? `<div class="card warnlist" style="margin-top:0">📝 발행 기다리는 계산서 ${soon.length}건 (기한: 공급한 달의 다음 달 10일, 쉬는 날이면 다음 평일)</div>` : ''}
    <div class="row" style="margin-bottom:10px"><input type="month" id="ls_m" value="${ym}" style="flex:1"><a class="btn primary" href="#/new">✍️ 새로 쓰기</a></div>
    <div class="card hero" id="ls_sum"></div>
    <input id="ls_q" placeholder="거래처·사업자번호·품목·승인번호로 찾기 (전체 기간)" style="margin-bottom:8px">
    <div class="chips" id="ls_st"></div>
    <div class="card"><div id="ls_list"></div></div>`;
  $('#ls_m').onchange = (e) => { ym = e.target.value || monthStr(); sessionStorage.setItem('tiM', ym); draw(); };
  $('#ls_q').oninput = (e) => { q = e.target.value; draw(); };
  draw();
}

/* ───────── 쓰기·고치기 ───────── */
async function viewEdit(id, copyFrom) {
  const [v0, src, partners] = await Promise.all([id ? DB.get('invoices', id) : null, copyFrom ? DB.get('invoices', copyFrom) : null, DB.all('partners')]);
  setTitle(id ? '계산서 고치기' : '새 세금계산서', true);
  if (id && !v0) { view().innerHTML = '<div class="empty">계산서를 찾을 수 없습니다.</div>'; return; }
  if (v0 && v0.status === '발행완료') { view().innerHTML = '<div class="card warnbox">이미 발행완료로 표시된 계산서는 고칠 수 없습니다. 잘못 발행했다면 손택스에서 수정발행하고, 여기서는 ‘복사해서 새로’를 쓰세요.</div>'; return; }
  const base = v0 || (src ? { kind: src.kind, purpose: src.purpose, partner: { ...src.partner }, lines: src.lines.map((l) => ({ ...l, md: '' })), note: src.note || '' } : {});
  const v = { date: todayStr(), kind: '과세', purpose: '청구', partner: { bizNo: '', name: '', ceo: '', addr: '', type: '', item: '', email: '' }, lines: [{ md: '', name: '', spec: '', qty: '', price: '', supply: '', tax: '', taxEdited: false }], note: '', ...base };
  if (!id) v.date = todayStr();
  partners.sort((a, b) => (b.lastAt || '').localeCompare(a.lastAt || ''));
  const P = v.partner;
  view().innerHTML = `
    <div class="card"><div class="grid2"><div><label for="e_date">작성일자</label><input id="e_date" type="date" value="${esc(v.date)}"></div>
      <div><label for="e_kind">과세 구분</label><select id="e_kind">${opts(['과세', '영세율'], v.kind)}</select></div></div>
      <label>영수 / 청구</label><div class="seg" role="radiogroup" aria-label="영수 청구">${['청구', '영수'].map((x) => `<label><input type="radio" name="e_pur" value="${x}"${v.purpose === x ? ' checked' : ''}><span>${x === '청구' ? '청구 (아직 안 받음)' : '영수 (이미 받음)'}</span></label>`).join('')}</div></div>
    <div class="card"><h2>공급받는자 (거래처)</h2>
      ${partners.length ? `<select id="e_pick"><option value="">저장된 거래처에서 고르기</option>${partners.map((p) => `<option value="${p.id}">${esc(p.name)} · ${esc(fmtBizNo(p.bizNo))}</option>`).join('')}</select>` : '<div class="muted" style="font-size:13px">처음 넣은 거래처는 저장할 때 자동으로 기억됩니다.</div>'}
      <details class="pastebox"${P.bizNo ? '' : ' open'}><summary><b>📋 한꺼번에 넣기</b> <span class="muted" style="font-size:12px">카톡·문자로 받은 사업자 정보를 통째로 붙여 넣기</span></summary>
        <textarea id="p_paste" rows="4" placeholder="예)\n상호: 행복인테리어\n사업자등록번호: 123-45-67890\n대표자: 홍길동\n이메일: abc@naver.com\n주소: 경산시 …\n업태: 건설업 / 종목: 실내건축"></textarea>
        <div class="row" style="margin-top:6px"><button class="btn small" id="p_clip" type="button">📥 복사한 글 붙여넣기</button><button class="btn small primary" id="p_fill" type="button">✨ 칸에 자동으로 채우기</button></div>
        <div id="p_pasteMsg" class="muted" style="font-size:12px;margin-top:4px"></div></details>
      <label for="p_no">사업자등록번호</label><input id="p_no" inputmode="numeric" value="${esc(fmtBizNo(P.bizNo))}" placeholder="000-00-00000"><div id="p_noMsg" class="muted" style="font-size:12px"></div>
      <div class="grid2"><div><label for="p_name">상호</label><input id="p_name" value="${esc(P.name)}"></div><div><label for="p_ceo">대표자 성명</label><input id="p_ceo" value="${esc(P.ceo)}"></div></div>
      <label for="p_email">이메일 (계산서 받는 곳)</label><input id="p_email" type="email" inputmode="email" value="${esc(P.email)}">
      <details style="margin-top:8px"><summary class="muted">주소·업태·종목 (선택)</summary>
        <label for="p_addr">사업장 주소</label><input id="p_addr" value="${esc(P.addr)}">
        <div class="grid2"><div><label for="p_type">업태</label><input id="p_type" value="${esc(P.type)}"></div><div><label for="p_item">종목</label><input id="p_item" value="${esc(P.item)}"></div></div></details></div>
    <div class="card"><h2>품목</h2><div id="e_lines"></div>
      <button class="btn small" id="e_add" type="button">+ 품목 추가</button>
      <div class="muted" style="font-size:12px;margin-top:6px">세액은 공급가액의 10%(원 단위 미만 버림)로 자동 계산됩니다. 손택스 계산과 다르면 세액 칸을 직접 고치세요.</div>
      <div class="grid2" style="grid-template-columns:repeat(3,1fr);margin-top:10px"><div><div class="muted">공급가액</div><b id="t_s">0</b></div><div><div class="muted">세액</div><b id="t_t">0</b></div><div><div class="muted">합계</div><b id="t_a" style="font-size:18px">0</b></div></div></div>
    <div class="card"><label for="e_note">비고 (선택)</label><input id="e_note" value="${esc(v.note)}"></div>
    <button class="btn primary block" id="e_save" type="button">💾 저장하고 검사하기</button>`;

  const lines = v.lines.map((l) => ({ ...l }));
  const kind = () => $('#e_kind').value;
  const readLines = () => view().querySelectorAll('[data-l]').forEach((el) => {
    const l = lines[+el.dataset.i], k = el.dataset.l;
    l[k] = ['md', 'name', 'spec'].includes(k) ? el.value : (el.value === '' ? '' : +el.value);
  });
  const calc = () => {
    readLines();
    const T = sums({ lines });
    $('#t_s').textContent = num(T.supply); $('#t_t').textContent = num(T.tax); $('#t_a').textContent = won(T.total);
  };
  const drawLines = () => {
    const mdDef = `${+$('#e_date').value.slice(5, 7) || ''}/${+$('#e_date').value.slice(8, 10) || ''}`;
    $('#e_lines').innerHTML = lines.map((l, i) => `<div class="line-card">
      <div class="row"><input data-l="md" data-i="${i}" value="${esc(l.md || mdDef)}" placeholder="월/일" style="width:72px" aria-label="월일"><input data-l="name" data-i="${i}" value="${esc(l.name)}" placeholder="품목" style="flex:1">${lines.length > 1 ? `<button class="btn small danger" data-x="${i}" type="button" aria-label="품목 지우기">✕</button>` : ''}</div>
      <div class="row" style="margin-top:6px"><input data-l="spec" data-i="${i}" value="${esc(l.spec || '')}" placeholder="규격" style="width:72px"><input data-l="qty" data-i="${i}" type="number" inputmode="decimal" step="any" value="${esc(l.qty)}" placeholder="수량" style="width:70px"><input data-l="price" data-i="${i}" type="number" inputmode="numeric" value="${esc(l.price)}" placeholder="단가" style="flex:1"></div>
      <div class="grid2" style="margin-top:6px"><div><label style="margin-top:0">공급가액</label><input data-l="supply" data-i="${i}" type="number" inputmode="numeric" value="${esc(l.supply)}"></div><div><label style="margin-top:0">세액</label><input data-l="tax" data-i="${i}" type="number" inputmode="numeric" value="${esc(l.tax)}"></div></div></div>`).join('');
    view().querySelectorAll('[data-l]').forEach((el) => {
      el.oninput = () => {
        const i = +el.dataset.i, k = el.dataset.l;
        readLines();
        const l = lines[i];
        if (k === 'qty' || k === 'price') { if (l.qty !== '' && l.price !== '') { l.supply = Math.round(+l.qty * +l.price); view().querySelector(`[data-l=supply][data-i="${i}"]`).value = l.supply; } }
        if (k === 'tax') l.taxEdited = true;
        if ((k === 'qty' || k === 'price' || k === 'supply') && !l.taxEdited) { l.tax = l.supply === '' ? '' : autoTax(l.supply, kind()); view().querySelector(`[data-l=tax][data-i="${i}"]`).value = l.tax; }
        calc();
      };
    });
    view().querySelectorAll('[data-x]').forEach((bt) => { bt.onclick = () => { readLines(); lines.splice(+bt.dataset.x, 1); drawLines(); }; });
    calc();
  };
  $('#e_add').onclick = () => { readLines(); lines.push({ md: '', name: '', spec: '', qty: '', price: '', supply: '', tax: '', taxEdited: false }); drawLines(); };
  $('#e_kind').onchange = () => { readLines(); lines.forEach((l) => { if (!l.taxEdited && l.supply !== '') l.tax = autoTax(l.supply, kind()); if (kind() === '영세율') { l.tax = l.supply === '' ? '' : 0; l.taxEdited = false; } }); drawLines(); };
  $('#e_date').onchange = () => { readLines(); drawLines(); };
  const noMsg = () => {
    const d = digits($('#p_no').value);
    $('#p_noMsg').textContent = !d ? '' : d.length === 13 ? '13자리: 사업자가 아닌 개인(주민등록번호)에게 발급할 때만' : d.length !== 10 ? '10자리 숫자를 넣어 주세요' : bizNoValid(d) ? '✅ 올바른 사업자등록번호 형식' : '⚠️ 맞지 않는 번호입니다(오타 확인)';
    $('#p_noMsg').style.color = d.length === 10 && !bizNoValid(d) ? 'var(--red)' : '';
  };
  $('#p_no').oninput = noMsg; $('#p_no').onblur = () => { const d = digits($('#p_no').value); if (d.length === 10) $('#p_no').value = fmtBizNo(d); };
  noMsg();
  if ($('#e_pick')) $('#e_pick').onchange = (ev) => {
    const p = partners.find((x) => x.id === ev.target.value); if (!p) return;
    $('#p_no').value = fmtBizNo(p.bizNo); $('#p_name').value = p.name || ''; $('#p_ceo').value = p.ceo || ''; $('#p_email').value = p.email || '';
    $('#p_addr').value = p.addr || ''; $('#p_type').value = p.type || ''; $('#p_item').value = p.item || ''; noMsg();
  };
  // 통째로 붙여 넣은 사업자 정보 → 칸별로 채우기(이미 쓴 칸도 새 값으로 바꿈, 못 찾은 칸은 그대로)
  const fillFromText = (t) => {
    const f = parsePartner(t), got = [];
    const set = (id, val, name) => { if (val) { $('#' + id).value = val; got.push(name); } };
    set('p_no', f.bizNo ? fmtBizNo(f.bizNo) : '', '사업자번호'); set('p_name', f.name, '상호'); set('p_ceo', f.ceo, '대표자'); set('p_email', f.email, '이메일');
    set('p_addr', f.addr, '주소'); set('p_type', f.type, '업태'); set('p_item', f.item, '종목');
    if (f.addr || f.type || f.item) view().querySelector('#p_addr').closest('details').open = true;
    noMsg();
    $('#p_pasteMsg').innerHTML = got.length ? `✅ 채움: ${got.join(', ')} — 맞는지 한 번 확인하세요` : '<span style="color:var(--red)">찾은 내용이 없습니다. "상호: …" 처럼 이름표가 있으면 잘 읽습니다.</span>';
    if (got.length) toast(`${got.length}칸 채움`);
  };
  $('#p_fill').onclick = () => fillFromText($('#p_paste').value);
  $('#p_clip').onclick = async () => {
    try { const t = await navigator.clipboard.readText(); if (!t.trim()) { toast('복사한 글이 없습니다'); return; } $('#p_paste').value = t; fillFromText(t); }
    catch { toast('붙여넣기 권한이 없어요. 위 칸을 길게 눌러 붙여 넣으세요'); $('#p_paste').focus(); }
  };
  drawLines();

  const saveIt = async () => {
    readLines();
    const ls = lines.filter((l) => l.name || l.supply !== '').map((l) => ({ md: (l.md || '').trim(), name: (l.name || '').trim(), spec: (l.spec || '').trim(), qty: l.qty, price: l.price, supply: l.supply === '' ? 0 : Math.round(+l.supply), tax: l.tax === '' ? 0 : Math.round(+l.tax), taxEdited: !!l.taxEdited }));
    if (!ls.length) { toast('품목을 넣어 주세요'); return; }
    const now = nowISO(), date = $('#e_date').value || todayStr();
    const partner = { bizNo: digits($('#p_no').value), name: $('#p_name').value.trim(), ceo: $('#p_ceo').value.trim(), email: $('#p_email').value.trim(), addr: $('#p_addr').value.trim(), type: $('#p_type').value.trim(), item: $('#p_item').value.trim() };
    const out = { ...v, id: v.id || uid(), date, kind: kind(), purpose: (view().querySelector('[name=e_pur]:checked') || {}).value || '청구', partner, lines: ls, note: $('#e_note').value.trim(), status: v.status || '작성중', updatedAt: now };
    if (!out.no) out.no = await nextNo(date);
    if (!out.createdAt) out.createdAt = now;
    out.log = [...(out.log || []), { at: now, what: id ? '고침' : '작성' }];
    await DB.put('invoices', out);
    // 거래처 기억(사업자번호 기준)
    if (partner.bizNo && partner.name) {
      const ps = await DB.all('partners');
      const p0 = ps.find((x) => x.bizNo === partner.bizNo) || { id: uid() };
      await DB.put('partners', { ...p0, ...partner, lastAt: now });
    }
    toast('저장했습니다');
    location.replace(`#/i/${out.id}`); return true;
  };
  // 느린 폰에서 두 번 눌러도 한 장만 저장
  const sv = $('#e_save');
  sv.onclick = async () => { sv.disabled = true; let ok = false; try { ok = await saveIt(); } catch (e) { alert('저장하지 못했습니다. 다시 눌러 주세요: ' + e.message); } if (!ok) sv.disabled = false; };
}

/* 사업자 정보 글 읽기: "상호: …", "대표자 홍길동", 사업자번호·이메일 모양을 찾는다 */
function parsePartner(text) {
  const t = String(text || '').replace(/\r/g, ''), f = {};
  const bn = t.match(/(?<!\d)(\d{3})\s*[-.]?\s*(\d{2})\s*[-.]?\s*(\d{5})(?!\d)/);
  if (bn) f.bizNo = bn[1] + bn[2] + bn[3];
  const em = t.match(/[\w.+-]+@[\w-]+(\.[\w-]+)+/);
  if (em) f.email = em[0];
  // 이름표 → 칸. 한 줄에 "업태: 건설 / 종목: 인테리어"처럼 여러 개가 있어도 나눠 읽음
  const LABELS = [
    ['name', /상\s*호(?:\s*\(\s*법인명\s*\))?|법\s*인\s*명|회\s*사\s*명|업\s*체\s*명|상호명/],
    ['ceo', /대\s*표\s*자(?:\s*성\s*명)?|대\s*표(?:\s*이사)?|성\s*명/],
    ['addr', /사업장\s*(?:소재지|주소)|소\s*재\s*지|주\s*소/],
    ['type', /업\s*태/], ['item', /종\s*목/],
  ];
  const any = new RegExp(`(${LABELS.map((l) => l[1].source).join('|')}|사업자\\s*(?:등록)?\\s*번호|등록\\s*번호|이\\s*메\\s*일|e-?mail|전\\s*화|연락처|휴대폰|핸드폰|계\\s*좌)\\s*[:：)\\]]?\\s*`, 'gi');
  for (const line of t.split('\n')) {
    const marks = [...line.matchAll(any)];
    marks.forEach((m, i) => {
      const val = line.slice(m.index + m[0].length, i + 1 < marks.length ? marks[i + 1].index : undefined).replace(/^[\s:：,/|-]+|[\s,/|]+$/g, '').trim();
      if (!val) return;
      const hit = LABELS.find(([, re]) => new RegExp(`^(?:${re.source})\\s*[:：)\\]]?\\s*$`, 'i').test(m[0].trim()) || new RegExp(`^(?:${re.source})`, 'i').test(m[1]));
      if (hit && !f[hit[0]]) f[hit[0]] = val.slice(0, 80);
    });
  }
  // 이름표 없이 '(주)○○' 줄만 있을 때
  if (!f.name) { const co = t.split('\n').map((s) => s.trim()).find((s) => /\(주\)|㈜|주식회사|\(유\)|유한회사/.test(s) && !/\d{3}-?\d{2}-?\d{5}/.test(s)); if (co) f.name = co.slice(0, 60); }
  if (f.ceo) f.ceo = f.ceo.replace(/\s*(님|대표님?)$/, '');
  return f;
}

/* ───────── 팝빌 연동(구글 Apps Script 중계) ───────── */
// 팝빌 키는 폰에 두지 않는다. 앱은 내 Apps Script 웹 앱에만 요청하고, 스크립트가 팝빌을 부른다.
// 보낸 뒤 답을 못 받으면 발행이 됐을 수도 있다
function unsure(why) { const e = new Error(why + '. 발행됐는지 모르니 다시 누르기 전에 팝빌·홈택스에서 발행 여부를 먼저 확인하세요'); e.unsure = true; return e; }
async function callRelay(action, extra) {
  const cfg = await getSetting('popbill', {});
  if (!cfg.url || !cfg.key) throw new Error('설정에서 팝빌 연동 주소와 앱 키를 먼저 넣어 주세요');
  // 구글 스크립트 첫 응답은 10~20초 걸릴 수 있음 → 45초까지 기다림. 발행(issue)은 두 번 나가면 안 되므로 재시도 안 함, 확인(ping 등)만 한 번 더
  const once = async () => {
    const ac = new AbortController(), timer = setTimeout(() => ac.abort(), 45000);
    try { const r = await fetch(cfg.url, { method: 'POST', body: JSON.stringify({ key: cfg.key, action, ...extra }), signal: ac.signal }); return await r.text(); }
    finally { clearTimeout(timer); }
  };
  let t;
  try { t = await once(); }
  catch (e) {
    if (action !== 'issue') { try { t = await once(); } catch (e2) { e = e2; } }
    if (t == null && action === 'issue' && navigator.onLine !== false) throw unsure(e && e.name === 'AbortError' ? '연결이 너무 느립니다(45초)' : '연결이 끊겼습니다');
    if (t == null) throw new Error(e && e.name === 'AbortError' ? '연동 스크립트 연결이 너무 느립니다(45초). 잠시 뒤 다시 시도하세요' : '인터넷 연결이나 연동 주소를 확인하세요');
  }
  let d;
  try { d = JSON.parse(t); } catch { throw action === 'issue' ? unsure('연동 스크립트 응답을 읽지 못했습니다') : new Error('연동 스크립트 응답을 읽지 못했습니다(주소·배포 설정 확인)'); }
  if (d.ok === false && d.error === 'denied') throw new Error('앱 키가 스크립트의 APP_KEY와 다릅니다');
  return d;
}
// 계산서 → 중계 스크립트로 보낼 모양(월/일을 실제 날짜로)
function popbillPayload(v, b, mgtKey) {
  const y = v.date.slice(0, 4);
  const lineDate = (md) => { const [m, d] = String(md || '').split('/').map((x) => +x); return m && d ? `${y}-${pad(m)}-${pad(d)}` : v.date; };
  return {
    mgtKey, date: v.date, kind: v.kind, purpose: v.purpose, note: v.note || '',
    supplier: { bizNo: digits(b.bizNo), name: b.name, ceo: b.ceo, addr: b.addr || '', type: b.type || '', item: b.item || '' },
    partner: { bizNo: digits(v.partner.bizNo), name: v.partner.name, ceo: v.partner.ceo, email: v.partner.email || '', addr: v.partner.addr || '', type: v.partner.type || '', item: v.partner.item || '' },
    lines: v.lines.map((l) => ({ date: lineDate(l.md), name: l.name, spec: l.spec || '', qty: l.qty, price: l.price, supply: l.supply, tax: l.tax })),
    totals: sums(v),
  };
}

/* ───────── 보기: 검사 → 손택스 발행 → 승인번호 기록 ───────── */
function sontaxOpen() {
  const fallback = `https://play.google.com/store/apps/details?id=${SONTAX_PKG}`;
  // 홈 화면 앱(PWA)에서도 다른 앱이 잘 열리게 링크를 눌러서 연다
  const go = (href) => { const a = document.createElement('a'); a.href = href; a.rel = 'noopener'; a.style.display = 'none'; document.body.appendChild(a); a.click(); setTimeout(() => a.remove(), 1000); };
  if (/Android/i.test(navigator.userAgent)) {
    go(`intent:#Intent;action=android.intent.action.MAIN;category=android.intent.category.LAUNCHER;package=${SONTAX_PKG};S.browser_fallback_url=${encodeURIComponent(fallback)};end`);
  } else if (/iPhone|iPad/i.test(navigator.userAgent)) {
    go('https://apps.apple.com/kr/search?term=%EC%86%90%ED%83%9D%EC%8A%A4');
  } else {
    window.open('https://www.hometax.go.kr', '_blank', 'noopener');
  }
}

async function viewInvoice(id) {
  const v = await DB.get('invoices', id);
  setTitle('세금계산서', true);
  if (!v) { view().innerHTML = '<div class="empty">계산서를 찾을 수 없습니다.</div>'; return; }
  const b = await bizInfo();
  const T = sums(v), P = v.partner || {};
  const { errors, warnings } = checkInvoice(v, b);
  const done = v.status === '발행완료';
  const copied = new Set(v.copied || []);
  const pb = await getSetting('popbill', {});
  const pbOn = !!(pb.url && pb.key);
  // 팝빌 발행에 더 필요한 것: 공급받는자 대표자 성명(필수)
  const pbErrors = pbOn && !P.ceo ? ['팝빌 발행에는 공급받는자 대표자 성명이 꼭 필요합니다 (✏️ 고치기)'] : [];
  // 연결 확인을 못 받은 상태면 실제인지 테스트인지 모르므로 발행을 막는다
  if (pbOn && !pb.mode) pbErrors.push('팝빌 연결 확인이 끝나지 않아 실제 발행인지 테스트인지 알 수 없습니다. ⚙️ 설정에서 저장하고 연결 확인을 다시 눌러 주세요');
  // 손택스 '건별 발급' 화면에 넣는 순서대로
  const rows = [
    ['p_no', '공급받는자 등록번호', fmtBizNo(P.bizNo), digits(P.bizNo)],
    ['p_name', '공급받는자 상호', P.name],
    ['p_ceo', '공급받는자 성명', P.ceo],
    ['p_email', '공급받는자 이메일', P.email],
    ['date', '작성일자', v.date, v.date.replace(/-/g, '')],
    ...v.lines.flatMap((l, i) => [
      [`l${i}name`, `품목 ${i + 1} (${l.md || ''})`, l.name],
      ...(l.spec ? [[`l${i}spec`, `품목 ${i + 1} 규격`, l.spec]] : []),
      ...(l.qty !== '' && l.qty != null ? [[`l${i}qty`, `품목 ${i + 1} 수량`, String(l.qty)]] : []),
      ...(l.price !== '' && l.price != null ? [[`l${i}price`, `품목 ${i + 1} 단가`, num(l.price), String(l.price)]] : []),
      [`l${i}supply`, `품목 ${i + 1} 공급가액`, num(l.supply), String(l.supply)],
      [`l${i}tax`, `품목 ${i + 1} 세액`, num(l.tax), String(l.tax)],
    ]),
    ...(v.note ? [['note', '비고', v.note]] : []),
  ].filter((r) => r[2]);
  view().innerHTML = `
    <div class="card"><div class="row spread"><b style="font-size:17px">${esc(P.name || '거래처 없음')}</b><span class="badge s-${esc(v.status)}">${esc(v.status)}</span></div>
      <div class="muted">${esc(fmtBizNo(P.bizNo))} · ${esc(v.date)} · ${esc(v.kind)} · ${esc(v.purpose)}</div>
      <table class="lines" style="margin-top:8px"><thead><tr><th>월일</th><th>품목</th><th>공급가액</th><th>세액</th></tr></thead>
        <tbody>${v.lines.map((l) => `<tr><td>${esc(l.md)}</td><td>${esc(l.name)}${l.spec ? ` <span class="muted">(${esc(l.spec)})</span>` : ''}</td><td>${num(l.supply)}</td><td>${num(l.tax)}</td></tr>`).join('')}</tbody>
        <tfoot><tr><th></th><th>합계 ${won(T.total)}</th><th>${num(T.supply)}</th><th>${num(T.tax)}</th></tr></tfoot></table>
      ${done ? `<div class="okbox">✅ 발행완료 ${esc(fmtDate(v.issuedAt || ''))}${v.ntsNo ? `<br>승인번호 ${esc(v.ntsNo)}` : ''}</div>` : ''}</div>
    ${done ? '' : `<div class="card"><h2>1. 검사</h2>
      ${errors.length ? `<div class="errbox" role="alert" style="margin-top:0"><b>고쳐야 발행할 수 있습니다 (${errors.length})</b><ul>${errors.map((e) => `<li>${esc(e)}</li>`).join('')}</ul></div>` : '<div class="okbox" style="margin-top:0">✅ 검사 통과 — 발행할 준비가 됐습니다</div>'}
      ${warnings.length ? `<div class="warnlist"><b>확인하세요 (${warnings.length})</b><ul>${warnings.map((e) => `<li>${esc(e)}</li>`).join('')}</ul></div>` : ''}
      ${errors.length ? `<a class="btn primary block" href="#/edit/${v.id}" style="margin-top:10px">✏️ 고치러 가기</a>` : ''}</div>
    ${errors.length ? '' : `${pbOn ? `<div class="card"><h2>2. 팝빌로 바로 발행 ${pb.mode === 'REAL' ? '<span class="badge s-발행완료">실제</span>' : pb.mode ? '<span class="badge s-작성중">테스트</span>' : '<span class="badge s-작성중">확인 필요</span>'}</h2>
      ${pbErrors.length ? `<div class="errbox" style="margin-top:0"><ul>${pbErrors.map((e) => `<li>${esc(e)}</li>`).join('')}</ul></div>` : `
      <div class="muted" style="font-size:13px">${pb.mode === 'REAL' ? '승인하면 팝빌에 등록한 공동인증서로 전자서명되어 <b>국세청 발행</b>되고 거래처 이메일로 발송됩니다. 건당 팝빌 포인트가 차감됩니다.' : '지금은 <b>테스트 모드</b>입니다. 승인해도 실제 국세청 발행은 되지 않습니다.'}</div>
      <button class="btn primary block" id="v_pb" type="button" style="margin-top:10px;min-height:54px;font-size:17px">🔏 발행 승인 (${won(T.total)})</button>
      ${(v.pbTests || []).length ? `<div class="muted" style="font-size:12px;margin-top:6px">테스트 발행 ${v.pbTests.length}번 성공 (마지막 ${esc(v.pbTests[v.pbTests.length - 1].nts || '')})</div>` : ''}`}</div>
      <details class="card"><summary><b>손택스로 직접 발행 (무료)</b></summary><div style="margin-top:10px">` : `<a class="card" href="#/settings" style="display:block;text-decoration:none;font-size:13px">💡 ⚙️ 설정에서 <b>팝빌 연동</b>을 하면 버튼 한 번으로 발행할 수 있습니다 ›</a>`}
    <div class="card"><h2>${pbOn ? '' : '2. '}손택스에서 발행</h2>
      <ol class="steps"><li>아래 <b>📱 손택스 열기</b> → 로그인(간편인증·공동인증서)</li>
        <li>전체메뉴 → <b>계산서·영수증·카드</b> → <b>전자(세금)계산서 발급</b> → <b>건별 발급</b> (화면 이름은 업데이트로 조금 다를 수 있음)</li>
        <li>아래 <b>📋 다음 칸 복사</b>를 누르고 → 손택스의 같은 칸에 붙여 넣기 → 다시 이 앱으로 와서 또 누르기 (순서대로 한 칸씩 넘어감, 복사한 칸은 줄이 그어짐)</li>
        <li>영수/청구는 <b>${esc(v.purpose)}</b>, 과세 구분은 <b>${esc(v.kind)}</b> 선택 → 합계 <b>${won(T.total)}</b> 맞는지 확인 → 발급(전자서명)</li>
        <li>발급 후 나오는 <b>승인번호</b>를 3번 칸에 넣고 ‘발행완료’ 누르기</li></ol>
      <button class="btn primary block" id="v_open" type="button" style="margin-top:10px">📱 손택스 열기</button>
      <div class="nextcopy"><button class="btn primary block" id="v_next" type="button"></button><div id="v_nextMsg" class="muted" style="font-size:12px;margin-top:4px"></div></div>
      <div class="row" style="margin-top:6px"><button class="btn small" id="v_copyP" type="button">📋 공급받는자 4칸 한꺼번에 복사</button></div>
      <div class="muted" style="font-size:12px;margin-top:4px">💡 같은 거래처에 자주 발행하면 손택스·홈택스의 <b>거래처 등록</b>에 한 번 넣어 두세요. 그다음부터는 발급 화면의 <b>거래처 조회(검색)</b>로 공급받는자 칸이 한 번에 채워집니다(메뉴 이름은 손택스 버전에 따라 다를 수 있음).</div>
      <div style="margin-top:10px">${rows.map((r) => `<div class="copyrow${copied.has(r[0]) ? ' done' : ''}" data-row="${r[0]}"><div><div class="k">${esc(r[1])}</div><div class="v">${esc(r[2])}</div></div><button class="btn small" type="button" data-copy="${r[0]}">📋 복사</button></div>`).join('')}</div>
      <button class="btn small" id="v_reset" type="button" style="margin-top:6px">복사 표시 지우기</button></div>
    <div class="card" id="v_rec"><h2>3. 발행 기록</h2>
      <div id="v_back" class="warnlist" hidden>📱 손택스에서 돌아왔습니다. <b>발급했다면</b> 승인번호를 복사해 와서 아래 <b>📥 승인번호 붙여넣기</b> → <b>✅ 발행완료로 표시</b>를 눌러 주세요. 그래야 목록에 발행완료로 표시됩니다.</div>
      <label for="v_nts">승인번호 (손택스 발급 완료 화면에 나옴)</label><div class="row"><input id="v_nts" inputmode="numeric" placeholder="예: 20261124-10000000-00000000" value="${esc(v.ntsNo || '')}" style="flex:1"><button class="btn small" id="v_ntsPaste" type="button">📥 승인번호 붙여넣기</button></div>
      <button class="btn primary block" id="v_done" type="button" style="margin-top:10px">✅ 발행완료로 표시</button></div>${pbOn ? '</div></details>' : ''}`}`}
    <div class="row"><a class="btn block" href="#/copy/${v.id}">📄 복사해서 새로</a>${done ? `<button class="btn block" id="v_undo" type="button">↩ 작성중으로</button>` : `<a class="btn block" href="#/edit/${v.id}">✏️ 고치기</a>`}<button class="btn block danger" id="v_del" type="button">🗑 삭제</button></div>
    <div class="card" style="margin-top:12px"><h2>기록</h2>${(v.log || []).slice().reverse().map((x) => `<div class="muted" style="font-size:13px">${esc(new Date(x.at).toLocaleString('ko-KR'))} · ${esc(x.what)}</div>`).join('') || '<div class="muted">없음</div>'}</div>`;

  const save = async (patch, what) => {
    const cur = await DB.get('invoices', id);
    const out = { ...cur, ...patch, updatedAt: nowISO() };
    if (what) out.log = [...(cur.log || []), { at: nowISO(), what }];
    await DB.put('invoices', out);
    return out;
  };
  if ($('#v_open')) $('#v_open').onclick = async () => { await save({}, '손택스 열기'); sontaxOpen(); };
  if ($('#v_pb')) $('#v_pb').onclick = async () => {
    const real = pb.mode === 'REAL';
    const msg = `${real ? '⚠️ 실제 국세청 발행' : '테스트 발행(실제 아님)'}\n\n거래처: ${P.name} (${fmtBizNo(P.bizNo)})\n작성일자: ${v.date} · ${v.kind} · ${v.purpose}\n공급가액 ${won(T.supply)} + 세액 ${won(T.tax)}\n합계 ${won(T.total)}\n${real ? '\n발행하면 되돌리려면 수정발행이 필요합니다. 발행할까요?' : '\n테스트로 보낼까요?'}`;
    if (!confirm(msg)) return;
    const bt = $('#v_pb'); bt.disabled = true; bt.textContent = '발행 중… (창을 닫지 마세요)';
    // 실제 발행은 계산서마다 문서번호를 고정해 두 번 발행되지 않게 한다. 테스트는 매번 새 번호
    const mgtKey = real ? `TI${digits(v.no)}-${v.id.slice(-8)}` : `TS${Date.now().toString(36)}-${v.id.slice(-6)}`;
    await save({}, `팝빌 ${real ? '발행' : '테스트 발행'} 요청`);
    try {
      const now = await callRelay('ping'); // 스크립트를 테스트↔실제로 바꾼 뒤 연결 확인을 안 했으면 화면과 다르게 발행될 수 있어 먼저 확인
      if (!now.ok || now.mode !== pb.mode) throw new Error(now.ok ? `지금 스크립트는 ${now.mode === 'REAL' ? '실제 발행' : '테스트'} 상태인데 이 화면은 ${real ? '실제 발행으로' : '테스트로'} 되어 있어 멈췄습니다. ⚙️ 설정에서 저장하고 연결 확인을 누른 뒤 다시 발행해 주세요` : now.error || '팝빌 연결을 확인하지 못했습니다');
      const d = await callRelay('issue', { invoice: popbillPayload(v, b, mgtKey) });
      if (!d.ok) throw new Error(d.error);
      if (d.mode !== pb.mode) toast(`스크립트 모드가 ${d.mode}입니다(설정에서 연결 확인 다시)`);
      const nts = d.ntsConfirmNum ? `${d.ntsConfirmNum.slice(0, 8)}-${d.ntsConfirmNum.slice(8, 16)}-${d.ntsConfirmNum.slice(16)}` : '';
      if (d.mode === 'REAL') {
        await save({ status: '발행완료', ntsNo: nts, issuedAt: nowISO(), via: '팝빌', mgtKey: d.mgtKey }, `팝빌 발행 완료 · 승인번호 ${nts}`);
        alert(`✅ 발행 완료\n승인번호 ${nts}\n거래처 이메일로 발송됐습니다.`);
      } else {
        const cur = await DB.get('invoices', id);
        await save({ pbTests: [...(cur.pbTests || []), { at: nowISO(), nts }] }, `팝빌 테스트 발행 성공 · 승인번호 ${nts} (실제 아님)`);
        alert(`✅ 테스트 발행 성공 (실제 국세청 발행 아님)\n승인번호 ${nts}`);
      }
    } catch (e) {
      await save({}, `팝빌 발행 ${e.unsure ? '결과를 받지 못함' : '실패'}: ${e.message}`);
      alert(`⚠️ ${e.unsure ? '발행 결과를 받지 못했습니다' : '발행하지 못했습니다'}\n\n` + e.message);
    }
    if (location.hash.split('?')[0] === `#/i/${id}`) render(); // 기다리는 동안 다른 계산서를 쓰고 있으면 쓰던 내용을 지우지 않는다
  };
  view().querySelectorAll('[data-copy]').forEach((bt) => { bt.onclick = () => { const r = rows.find((x) => x[0] === bt.dataset.copy); if (r) copyRow(r); }; });
  if ($('#v_reset')) $('#v_reset').onclick = async () => { await save({ copied: [] }); render(); };
  // 순서대로 한 칸씩 복사: 누를 때마다 아직 안 한 다음 칸을 복사하고 어디에 붙일지 알려 줌
  const nextRow = () => rows.find((r) => !copied.has(r[0]));
  const drawNext = () => {
    const b = $('#v_next'); if (!b) return;
    const r = nextRow();
    b.textContent = r ? `📋 다음 칸 복사: ${r[1]}` : '✅ 모든 칸을 복사했습니다';
    b.disabled = !r;
    $('#v_nextMsg').textContent = r ? `${rows.length - [...copied].filter((k) => rows.some((x) => x[0] === k)).length}칸 남음 · 값: ${r[2]}` : '손택스에서 합계를 확인하고 발급하세요.';
  };
  const copyRow = async (r) => {
    const val = r[3] ?? r[2];
    try { await navigator.clipboard.writeText(val); toast(`${r[1]} 복사됨 → 손택스 같은 칸에 붙여 넣기`); } catch { prompt('길게 눌러 복사하세요', val); }
    copied.add(r[0]); const row = view().querySelector(`.copyrow[data-row="${r[0]}"]`); if (row) row.classList.add('done');
    await save({ copied: [...copied] }); drawNext();
  };
  if ($('#v_next')) { $('#v_next').onclick = () => { const r = nextRow(); if (r) copyRow(r); }; drawNext(); }
  // 공급받는자 4칸을 한 번에(메모·카톡에 붙여 두고 보면서 넣거나, 키보드 클립보드 기록에서 골라 넣기)
  if ($('#v_copyP')) $('#v_copyP').onclick = async () => {
    const t = [`등록번호 ${fmtBizNo(P.bizNo)}`, `상호 ${P.name || ''}`, `성명 ${P.ceo || ''}`, `이메일 ${P.email || ''}`].join('\n');
    try { await navigator.clipboard.writeText(t); toast('공급받는자 4칸을 한꺼번에 복사했습니다'); } catch { prompt('길게 눌러 복사하세요', t); }
  };
  // 승인번호 붙여넣기: 복사해 온 글에서 24자리 숫자만 찾아 넣음
  if ($('#v_ntsPaste')) $('#v_ntsPaste').onclick = async () => {
    try {
      const t = await navigator.clipboard.readText(), m = t.match(/\d{8}\D?\d{8}\D?\d{8}/);
      if (m) { const d = digits(m[0]); $('#v_nts').value = `${d.slice(0, 8)}-${d.slice(8, 16)}-${d.slice(16)}`; toast('승인번호를 넣었습니다 — 발행완료로 표시를 누르세요'); }
      else toast('복사한 글에 24자리 승인번호가 없습니다');
    } catch { toast('붙여넣기 권한이 없어요. 칸을 길게 눌러 붙여 넣으세요'); $('#v_nts').focus(); }
  };
  // 손택스에 갔다가 돌아오면 발행 기록 칸을 보여 줌
  if ($('#v_open')) {
    const back = async () => {
      if (document.visibilityState !== 'visible' || !$('#v_back')) return;
      const cur = await DB.get('invoices', id);
      if (cur && cur.status !== '발행완료' && (cur.log || []).some((x) => x.what === '손택스 열기')) { $('#v_back').hidden = false; }
    };
    document.addEventListener('visibilitychange', back);
    window.addEventListener('hashchange', () => document.removeEventListener('visibilitychange', back), { once: true });
    if ((v.log || []).some((x) => x.what === '손택스 열기')) $('#v_back').hidden = false;
  }
  if ($('#v_done')) $('#v_done').onclick = async () => {
    const n = $('#v_nts').value.trim(), nd = digits(n);
    if (n && nd.length !== 24) { if (!confirm(`승인번호는 보통 24자리 숫자입니다(지금 ${nd.length}자리). 그대로 저장할까요?`)) return; }
    if (!n && !confirm('승인번호 없이 발행완료로 표시할까요? (나중에 넣을 수 있습니다)')) return;
    const nts = nd.length === 24 ? `${nd.slice(0, 8)}-${nd.slice(8, 16)}-${nd.slice(16)}` : n;
    await save({ status: '발행완료', ntsNo: nts, issuedAt: nowISO() }, `발행완료${nts ? ' · 승인번호 ' + nts : ''}`);
    toast('발행완료로 표시했습니다'); render();
  };
  if ($('#v_undo')) $('#v_undo').onclick = async () => {
    if (!confirm('작성중으로 되돌릴까요? (손택스에서 발행한 계산서는 그대로입니다. 이 앱의 표시만 바뀝니다)')) return;
    await save({ status: '작성중' }, '작성중으로 되돌림'); render();
  };
  $('#v_del').onclick = async () => {
    if (!confirm(done ? '이 앱의 기록만 지웁니다. 손택스에서 발행한 계산서는 지워지지 않습니다. 지울까요?' : '이 계산서를 지울까요? 되돌릴 수 없습니다.')) return;
    await DB.del('invoices', id); toast('지웠습니다'); location.replace('#/');
  };
}

/* ───────── 거래처 ───────── */
async function viewPartners() {
  setTitle('거래처');
  const ps = (await DB.all('partners')).sort((a, b) => (a.name || '').localeCompare(b.name || ''));
  view().innerHTML = `<div class="card"><div class="muted" style="font-size:13px">계산서를 저장하면 거래처가 자동으로 기억됩니다. 여기서 고치거나 지울 수 있습니다.</div></div>
    ${ps.map((p) => `<div class="card" data-p="${p.id}"><div class="row spread"><b>${esc(p.name)}</b><span class="muted">${bizNoValid(p.bizNo) ? '✅' : '⚠️'} ${esc(fmtBizNo(p.bizNo))}</span></div>
      <div class="grid2"><div><label>상호</label><input data-f="name" value="${esc(p.name)}"></div><div><label>대표자</label><input data-f="ceo" value="${esc(p.ceo || '')}"></div></div>
      <label>사업자등록번호</label><input data-f="bizNo" inputmode="numeric" value="${esc(fmtBizNo(p.bizNo))}">
      <label>이메일</label><input data-f="email" type="email" value="${esc(p.email || '')}">
      <label>주소</label><input data-f="addr" value="${esc(p.addr || '')}">
      <div class="grid2"><div><label>업태</label><input data-f="type" value="${esc(p.type || '')}"></div><div><label>종목</label><input data-f="item" value="${esc(p.item || '')}"></div></div>
      <div class="row" style="margin-top:8px"><button class="btn small primary" data-save="${p.id}" type="button">저장</button><button class="btn small danger" data-del="${p.id}" type="button">삭제</button></div></div>`).join('') || '<div class="empty">아직 거래처가 없습니다.</div>'}`;
  view().querySelectorAll('[data-save]').forEach((bt) => { bt.onclick = async () => {
    const card = bt.closest('[data-p]'), p = ps.find((x) => x.id === bt.dataset.save);
    const f = (k) => card.querySelector(`[data-f=${k}]`).value.trim();
    const out = { ...p, name: f('name'), ceo: f('ceo'), bizNo: digits(f('bizNo')), email: f('email'), addr: f('addr'), type: f('type'), item: f('item') };
    if (out.bizNo.length === 10 && !bizNoValid(out.bizNo) && !confirm('사업자등록번호가 맞지 않는 번호입니다. 그래도 저장할까요?')) return;
    await DB.put('partners', out); toast('저장했습니다'); render();
  }; });
  view().querySelectorAll('[data-del]').forEach((bt) => { bt.onclick = async () => { if (!confirm('이 거래처를 지울까요? (써 둔 계산서는 그대로)')) return; await DB.del('partners', bt.dataset.del); render(); }; });
}

/* ───────── 설정: 공급자 정보·백업 ───────── */
function pbStatusHTML(s) {
  const row = (ok, t) => `<div style="font-size:14px">${ok ? '✅' : '⚠️'} ${t}</div>`;
  return `<div class="${s.auth && s.cert ? 'okbox' : 'warnlist'}" style="margin-top:0;font-weight:600">
    ${row(true, `모드: <b>${s.mode === 'REAL' ? '실제 발행(REAL)' : '테스트(TEST) — 실제 발행 안 됨'}</b>`)}
    ${row(s.auth, s.auth ? `팝빌 인증 성공 · 사업자 ${esc(s.corp || '')}` : `팝빌 인증 실패: ${esc(s.authError || '')}`)}
    ${s.auth ? row(s.cert, s.cert ? `공동인증서 등록됨${s.certExpire ? ` (만료 ${esc(s.certExpire.slice(0, 4))}.${esc(s.certExpire.slice(4, 6))}.${esc(s.certExpire.slice(6, 8))})` : ''}` : `공동인증서 확인 필요: ${esc(s.certMsg || '')}`) : ''}
    ${s.auth && s.point != null ? row(s.point >= (s.unitCost || 0), `잔여 포인트 ${num(s.point)} · 발행 단가 ${s.unitCost != null ? num(s.unitCost) : '?'}`) : ''}
    <div class="muted" style="font-size:12px;margin-top:4px">확인 ${esc(new Date(s.checkedAt).toLocaleString('ko-KR'))}</div></div>`;
}

async function viewSettings() {
  setTitle('설정');
  const b = await bizInfo();
  const pb = await getSetting('popbill', {});
  const last = await getSetting('lastBackup', null);
  view().innerHTML = `<div class="card"><h2>내 사업자 정보 <span class="muted">(공급자)</span></h2>
      <div class="muted" style="font-size:13px">손택스에 로그인하면 공급자 칸은 자동으로 채워집니다. 여기 정보는 검사(번호 확인)와 기록용입니다.</div>
      <label for="s_no">사업자등록번호</label><input id="s_no" inputmode="numeric" value="${esc(fmtBizNo(b.bizNo))}" placeholder="000-00-00000"><div id="s_noMsg" class="muted" style="font-size:12px"></div>
      <div class="grid2"><div><label for="s_name">상호</label><input id="s_name" value="${esc(b.name)}"></div><div><label for="s_ceo">대표자 성명</label><input id="s_ceo" value="${esc(b.ceo)}"></div></div>
      <label for="s_addr">사업장 주소</label><input id="s_addr" value="${esc(b.addr || '')}">
      <div class="grid2"><div><label for="s_type">업태</label><input id="s_type" value="${esc(b.type || '')}"></div><div><label for="s_item">종목</label><input id="s_item" value="${esc(b.item || '')}"></div></div>
      <button class="btn primary block" id="s_save" type="button" style="margin-top:12px">💾 저장</button></div>
    <div class="card"><h2>팝빌 연동 <span class="muted">(버튼 한 번 발행, 건당 포인트)</span></h2>
      <div class="muted" style="font-size:13px">구글 Apps Script에 올린 연동 스크립트의 웹 앱 주소와, 스크립트 속성 APP_KEY와 같은 값을 넣으세요. 팝빌 키는 스크립트에만 있고 폰에는 저장되지 않습니다. <a href="popbill/" target="_blank" rel="noopener">준비 순서 보기</a></div>
      <label for="pb_url">연동 웹 앱 주소</label><input id="pb_url" value="${esc(pb.url || '')}" placeholder="https://script.google.com/macros/s/…/exec" autocomplete="off">
      <label for="pb_key">앱 키 (APP_KEY)</label><input id="pb_key" type="password" value="${esc(pb.key || '')}" autocomplete="off">
      <div class="row wrap" style="margin-top:10px"><button class="btn primary" id="pb_save" type="button">저장하고 연결 확인</button>${pb.url ? '<button class="btn danger" id="pb_off" type="button">연동 끄기</button>' : ''}</div>
      <div id="pb_res" style="margin-top:8px">${pb.checkedAt ? pbStatusHTML(pb) : ''}</div>
      ${pb.url ? '<div class="row wrap" style="margin-top:8px"><button class="btn small" id="pb_cert" type="button">🔐 공동인증서 등록 화면</button><button class="btn small" id="pb_charge" type="button">💳 포인트 충전 화면</button></div>' : ''}</div>
    <div class="card"><h2>알아 두기</h2><ul class="steps">
      <li>발급기한: 공급한 달의 <b>다음 달 10일</b>까지 (10일이 토·일·공휴일이면 다음 평일)</li>
      <li>손택스·홈택스에서 발급하면 국세청 전송과 거래처 이메일 발송은 자동입니다</li>
      <li>이 앱은 발행 전 작성·검사와 발행 기록을 돕는 앱입니다. 실제 발행은 손택스에서 본인 인증으로 합니다</li>
      <li>세금 판단(과세·영세율, 가산세 등)은 세무 담당자에게 확인하세요</li></ul></div>
    <div class="card"><h2>백업 (꼭 해 주세요)</h2>
      <div class="muted">기록은 이 폰에만 저장됩니다. 백업 파일을 받아 구글 드라이브·PC 등에 보관하세요.</div>
      <div class="muted">마지막 백업: ${last ? new Date(last).toLocaleString('ko-KR') : '없음'}</div>
      <button class="btn primary block" id="s_export" type="button" style="margin-top:10px">⬇ 백업 파일 받기</button>
      <label class="btn block" style="margin-top:8px;color:var(--ink)">⬆ 백업 파일로 복원<input id="s_import" type="file" accept="application/json,.json" hidden></label>
      <div class="row" style="margin-top:8px"><select id="s_y" style="flex:1">${[...new Set([todayStr().slice(0, 4), String(+todayStr().slice(0, 4) - 1)])].map((y) => `<option>${y}</option>`).join('')}</select><button class="btn" id="s_csv" type="button">⬇ 연간 엑셀(CSV)</button></div></div>
    <div class="card"><h2>앱 정보</h2><div class="muted">전자세금계산서 v${APP_VERSION}<br>폰 홈 화면에 추가: 크롬 ⋮ → '홈 화면에 추가' 또는 '앱 설치'</div>${updButton(APP_VERSION)}</div>`;
  const noMsg = () => { const d = digits($('#s_no').value); $('#s_noMsg').textContent = !d ? '' : bizNoValid(d) ? '✅ 올바른 번호 형식' : '⚠️ 맞지 않는 번호입니다'; };
  $('#s_no').oninput = noMsg; noMsg();
  $('#s_save').onclick = async () => {
    const out = { ...b, bizNo: digits($('#s_no').value), name: $('#s_name').value.trim(), ceo: $('#s_ceo').value.trim(), addr: $('#s_addr').value.trim(), type: $('#s_type').value.trim(), item: $('#s_item').value.trim() };
    if (out.bizNo && !bizNoValid(out.bizNo) && !confirm('사업자등록번호가 맞지 않는 번호입니다. 그래도 저장할까요?')) return;
    await setSetting('biz', out); toast('저장했습니다');
  };
  $('#pb_save').onclick = async () => {
    const url = $('#pb_url').value.trim(), key = $('#pb_key').value.trim();
    if (!/^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec$/.test(url)) { alert('연동 주소는 https://script.google.com/macros/s/…/exec 모양이어야 합니다'); return; }
    if (key.length < 8) { alert('앱 키는 8자 이상이어야 합니다'); return; }
    await setSetting('popbill', { url, key });
    $('#pb_res').innerHTML = '<div class="muted">연결 확인 중…</div>';
    try {
      const d = await callRelay('ping');
      if (!d.ok) throw new Error(d.error || '연결 실패');
      const s = { url, key, ...d, checkedAt: nowISO() };
      delete s.ok;
      await setSetting('popbill', s);
      $('#pb_res').innerHTML = pbStatusHTML(s);
      toast('연결 확인 완료');
    } catch (e) { $('#pb_res').innerHTML = `<div class="errbox" style="margin-top:0">${esc(e.message)}</div>`; }
  };
  if ($('#pb_off')) $('#pb_off').onclick = async () => { if (!confirm('팝빌 연동을 끌까요? (손택스 발행은 그대로 쓸 수 있습니다)')) return; await setSetting('popbill', {}); render(); };
  const openPopup = async (action) => {
    const w = window.open('', '_blank');
    if (w) w.document.write('<meta name="viewport" content="width=device-width,initial-scale=1"><p style="padding:24px;font:18px/1.6 sans-serif">팝빌 화면을 불러오는 중이에요… 인터넷이 느리면 1분쯤 걸려요.</p>');
    try { const d = await callRelay(action); if (!d.ok) throw new Error(d.error); if (w) w.location.href = d.url; else location.href = d.url; }
    catch (e) { if (w) w.close(); alert('열지 못했습니다: ' + e.message); }
  };
  if ($('#pb_cert')) $('#pb_cert').onclick = () => openPopup('certUrl');
  if ($('#pb_charge')) $('#pb_charge').onclick = () => openPopup('chargeUrl');
  $('#s_export').onclick = exportBackup;
  $('#s_import').onchange = async (e) => {
    const f = e.target.files[0]; e.target.value = '';
    if (!f) return;
    if (!confirm('지금 폰에 있는 기록을 모두 지우고 백업 파일 내용으로 바꿉니다. 계속할까요?')) return;
    try {
      const data = JSON.parse(await f.text());
      if (data.app !== 'tax-invoice' || !data.stores) throw new Error('이 앱의 백업 파일이 아닙니다');
      for (const s of BACKUP_STORES) { await DB.clear(s); for (const v of data.stores[s] || []) await DB.put(s, v); }
      toast('복원했습니다'); render();
    } catch (err) { alert('복원하지 못했습니다: ' + err.message); }
  };
  $('#s_csv').onclick = async () => {
    const y = $('#s_y').value;
    const vs = (await DB.all('invoices')).filter((v) => (v.date || '').startsWith(y) && v.status !== '취소').sort((a, b) => a.date.localeCompare(b.date));
    const cell = (v) => { let s = String(v ?? ''); if (/^[=+\-@]/.test(s) && typeof v !== 'number') s = "'" + s; return `"${s.replace(/"/g, '""')}"`; };
    const head = ['작성일자', '상태', '승인번호', '거래처', '사업자등록번호', '과세구분', '영수청구', '품목', '공급가액', '세액', '합계'];
    const body = vs.map((v) => { const T = sums(v); return [v.date, v.status, v.ntsNo || '', v.partner?.name || '', fmtBizNo(v.partner?.bizNo), v.kind, v.purpose, (v.lines || []).map((l) => l.name).join(' / '), T.supply, T.tax, T.total]; });
    const csv = '﻿' + [head, ...body].map((r) => r.map(cell).join(',')).join('\r\n');
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' })); a.download = `전자세금계산서-${y}.csv`; a.click();
  };
}
async function exportBackup() {
  const stores = {};
  for (const s of BACKUP_STORES) stores[s] = await DB.all(s);
  stores.settings = stores.settings.filter((x) => x.key !== 'popbill'); // 연동 앱 키는 백업 파일에 넣지 않음
  const blob = new Blob([JSON.stringify({ app: 'tax-invoice', version: APP_VERSION, at: nowISO(), stores })], { type: 'application/json' });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `전자세금계산서-백업-${todayStr()}.json`; a.click();
  await setSetting('lastBackup', nowISO()); toast('백업 파일을 받았습니다');
}

/* ───────── 시작 ───────── */
if ('serviceWorker' in navigator && location.protocol === 'https:') {
  const hadSW = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.register('sw.js').then((reg) => {
    // 앱을 다시 볼 때마다 새 버전이 있는지 확인
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') reg.update().catch(() => {}); });
  }).catch(() => {});
  // 새 버전이 켜지면 화면을 한 번 새로 불러온다. 쓰는 중인 화면이면 지우지 않도록 알림만
  let reloaded = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadSW || reloaded) return;
    if (/#\/(new|edit|copy)|#\/(job|ledger)\/|#\/rcpt\/new/.test(location.hash) || document.querySelector('input:focus, textarea:focus')) { toast('새 버전이 나왔습니다. 저장한 뒤 앱을 다시 열면 바뀝니다'); return; }
    reloaded = true; location.reload();
  });
}
render();
