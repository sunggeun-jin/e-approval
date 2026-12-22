'use strict';
const $ = (sel, el = document) => el.querySelector(sel);
const $$ = (sel, el = document) => [...el.querySelectorAll(sel)];
const esc = MD.esc;
const main = $('#main');
let me = null;
let usersCache = [];

async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && url !== '/api/login') { me = null; location.hash = '#/login'; }
  if (!res.ok) throw new Error(data.error || `요청 실패 (${res.status})`);
  return data;
}

function toast(msg, isErr) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'toast' + (isErr ? ' err' : '');
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { t.hidden = true; }, 3000);
}
const guard = (fn) => async (...a) => { try { await fn(...a); } catch (e) { toast(e.message, true); } };

const statusBadge = (s) => `<span class="badge s-${esc(s.split(' ')[0])}">${esc(s)}</span>`;

// ─────────── 라우터 ───────────
async function router() {
  const hash = location.hash || '#/';
  if (!me && hash !== '#/login') {
    try { me = await api('GET', '/api/me'); } catch { return showLogin(); }
  }
  if (hash === '#/login') return showLogin();
  renderHeader();
  const [, page, arg] = hash.slice(1).split('/');
  $$('nav a').forEach((a) => a.classList.toggle('active', a.dataset.nav === (page || 'home')));
  try {
    if (!page) return await showHome();
    if (page === 'new' && !arg) return await showTemplates();
    if (page === 'new') return await showCompose(decodeURIComponent(arg));
    if (page === 'doc') return await showDoc(arg);
    if (page === 'settings') return await showSettings();
    if (page === 'admin') return await showAdmin();
    main.innerHTML = '<div class="card">페이지를 찾을 수 없습니다.</div>';
  } catch (e) {
    main.innerHTML = `<div class="card">${esc(e.message)}</div>`;
  }
}
window.addEventListener('hashchange', router);

function renderHeader() {
  $('#top').hidden = false;
  $('#who').textContent = `${me.name} (${me.role})`;
  $('#nav-admin').hidden = me.role !== '대표';
  const notes = [];
  if (me.mustChangePin) notes.push('처음 받은 PIN을 쓰고 있습니다. [내 설정]에서 PIN을 바꿔 주세요.');
  if (!me.hasSign) notes.push('서명이 등록되어 있지 않습니다. 문서를 올리거나 결재하려면 [내 설정]에서 서명을 등록하세요.');
  $('#banner').hidden = !notes.length;
  $('#banner').innerHTML = notes.map((n) => `<div>${esc(n)}</div>`).join('');
}
$('#logout').addEventListener('click', guard(async () => {
  await api('POST', '/api/logout');
  me = null;
  location.hash = '#/login';
}));

// ─────────── 로그인 ───────────
async function showLogin() {
  $('#top').hidden = true;
  $('#banner').hidden = true;
  const { company, users } = await api('GET', '/api/login-users');
  main.innerHTML = `
    <form class="card login" id="login-form">
      <h2>${esc(company)} 전자결재</h2>
      <label for="lu">사용자</label>
      <select id="lu" required>${users.map((u) => `<option value="${esc(u.id)}">${esc(u.name)} (${esc(u.role)})</option>`).join('')}</select>
      <label for="lp">PIN</label>
      <input id="lp" type="password" inputmode="numeric" autocomplete="current-password" required>
      <div class="actions"><button type="submit">로그인</button></div>
    </form>`;
  $('#lp').focus();
  $('#login-form').addEventListener('submit', guard(async (e) => {
    e.preventDefault();
    await api('POST', '/api/login', { userId: $('#lu').value, pin: $('#lp').value });
    me = await api('GET', '/api/me');
    location.hash = '#/';
    router();
  }));
}

// ─────────── 결재함 ───────────
let homeBox = 'todo';
async function showHome() {
  const [todo, list, templates] = await Promise.all([
    api('GET', '/api/docs?box=todo'),
    homeBox === 'todo' ? null : api('GET', `/api/docs?box=${homeBox}`),
    homeBox === 'all' ? api('GET', '/api/templates') : null,
  ]);
  const rows = homeBox === 'todo' ? todo : list;
  const tabs = [['todo', '결재할 문서'], ['mine', '내가 올린 문서'], ['all', me.role === '대표' ? '전체 문서' : '관련 문서']];
  main.innerHTML = `
    <div class="tabs">${tabs.map(([k, l]) => `<button data-box="${k}" class="${homeBox === k ? 'on' : ''}">${l}${k === 'todo' && todo.length ? `<span class="count">${todo.length}</span>` : ''}</button>`).join('')}</div>
    ${templates ? `
      <h2 style="margin-top:8px">양식 ${templates.length}종</h2>
      <div class="tpl-grid" style="margin-bottom:24px">${templates.map((t) => {
        const n = rows.filter((d) => d.form === t.name).length;
        return `<a class="tpl" href="#/new/${encodeURIComponent(t.file)}">${esc(t.name)}<small>결재 문서 ${n}건 · 눌러서 새로 작성</small></a>`;
      }).join('')}</div>
      <h2>결재 문서 ${rows.length}건</h2>` : ''}
    <div class="card" style="padding:0;overflow:hidden">
      ${rows.length ? `<table class="list">
        <thead><tr><th>문서번호</th><th>양식</th><th>제목</th><th>기안자</th><th>상태</th><th>최근 변경</th></tr></thead>
        <tbody>${rows.map((d) => `<tr class="click" data-id="${esc(d.id)}">
          <td>${esc(d.id)}</td><td>${esc(d.form)}</td><td>${esc(d.title)}</td><td>${esc(d.names.drafter)}</td>
          <td>${statusBadge(d.status)}${d.jeongyeol ? ' <span class="muted">(전결)</span>' : ''}</td><td class="muted">${esc(d.updatedAt || d.createdAt)}</td>
        </tr>`).join('')}</tbody></table>`
        : `<p class="muted" style="padding:20px 24px;margin:0">${homeBox === 'todo' ? '지금 결재할 문서가 없습니다.' : templates ? '아직 결재를 올린 문서가 없습니다. 위 양식을 눌러 새로 작성하세요.' : '문서가 없습니다.'}</p>`}
    </div>`;
  $$('[data-box]').forEach((b) => b.addEventListener('click', () => { homeBox = b.dataset.box; showHome(); }));
  $$('tr[data-id]').forEach((tr) => tr.addEventListener('click', () => { location.hash = `#/doc/${tr.dataset.id}`; }));
}

// ─────────── 새 문서 ───────────
async function showTemplates() {
  const list = await api('GET', '/api/templates');
  main.innerHTML = `
    <h2>새 문서 작성</h2>
    <p class="muted">form 폴더에 있는 양식입니다. 양식을 고치면 여기에도 바로 반영됩니다.</p>
    <div class="tpl-grid">${list.map((t) => `<a class="tpl" href="#/new/${encodeURIComponent(t.file)}">${esc(t.name)}<small>${esc(t.file)}</small></a>`).join('')}</div>`;
}

async function showCompose(file) {
  const [tpl, users] = await Promise.all([api('GET', `/api/templates/${encodeURIComponent(file)}`), api('GET', '/api/users')]);
  usersCache = users;
  const managers = users.filter((u) => u.role === '담당');
  const ceos = users.filter((u) => u.role === '대표');
  let pre = null;
  try { pre = JSON.parse(sessionStorage.getItem('resubmit') || 'null'); } catch { /* 없음 */ }
  if (pre && pre.template !== file) pre = null;
  sessionStorage.removeItem('resubmit');

  const opt = (list, sel) => list.map((u) => `<option value="${esc(u.id)}" ${u.id === sel ? 'selected' : ''}>${esc(u.name)}</option>`).join('');
  const nameOf = (id) => users.find((u) => u.id === id)?.name || '';

  main.innerHTML = `
    <div class="card no-print">
      <h2>${esc(tpl.name)} 작성</h2>
      <div class="row">
        <div><label for="c-title">문서 제목</label><input id="c-title" style="width:100%" maxlength="100" placeholder="결재함에 보일 제목" value="${esc(pre?.title || '')}"></div>
        <div><label for="c-manager">담당 결재자</label><select id="c-manager" style="width:100%"><option value="">선택</option>${opt(managers, pre?.line?.manager)}</select></div>
        <div><label for="c-ceo">대표 결재자</label><select id="c-ceo" style="width:100%">${opt(ceos, pre?.line?.ceo || ceos[0]?.id)}</select></div>
      </div>
      <p class="muted" style="margin-bottom:0">점선 칸에 내용을 입력하고, ☐ 기호는 눌러서 체크합니다. 결재란의 서명은 올릴 때와 결재할 때 자동으로 들어갑니다.</p>
    </div>
    <div class="paper" id="form-paper"></div>
    <div class="actions">
      <button id="c-submit">결재 올리기</button>
      <a href="#/new" class="muted">취소</a>
    </div>`;

  const tok = (type, arg) => {
    if (type === 'IN') {
      const i = arg.indexOf(':');
      const n = arg.slice(0, i);
      const label = arg.slice(i + 1);
      const w = Math.min(Math.max([...label].length * 1.15 + 1.5, 5), 32);
      return `<input class="ph" data-i="${esc(n)}" placeholder="${esc(label)}" title="${esc(label)}" style="width:${w}em">`;
    }
    if (type === 'PR') {
      // Obsidian 속성과 이어진 칸: 같은 속성은 한 번만 입력하면 모두 채워집니다.
      const [n, name, d] = arg.split(':');
      if (d === 'd') return `<input class="ph prop" type="date" data-i="${esc(n)}" title="속성: ${esc(name)}">`;
      const w = Math.min(Math.max([...name].length * 1.15 + 3, 7), 24);
      return `<input class="ph prop" data-i="${esc(n)}" placeholder="${esc(name)}" title="속성: ${esc(name)}" style="width:${w}em">`;
    }
    if (type === 'AUTO') {
      const today = new Date();
      const v = arg === '작성일' ? `${today.getFullYear()}년 ${today.getMonth() + 1}월 ${today.getDate()}일` : '자동 부여';
      return `<span class="auto" title="결재를 올릴 때 자동으로 채워집니다">${esc(v)}</span>`;
    }
    if (type === 'CB') return `<span class="cb" data-c="${esc(arg)}" role="checkbox" aria-checked="false" tabindex="0">☐</span>`;
    if (type === 'LCB') return `<input type="checkbox" class="lcb" data-l="${esc(arg)}">`;
    if (type === 'SIGN') return arg === 'drafter' && me.hasSign ? `<img class="sig" src="/api/me/signature/sign?t=${Date.now()}" alt="내 서명">` : '<span class="sigbox"></span>';
    if (type === 'NAME') return `<span data-name="${esc(arg)}"></span>`;
    if (type === 'SEAL') return '<span class="sigbox"></span>';
    if (type === 'APPROVAL') {
      const mySign = me.hasSign ? `<img class="sig" src="/api/me/signature/sign?t=${Date.now()}" alt="내 서명">` : '';
      return `<div class="approval-wrap"><table style="margin-left:auto; text-align:center">
        <tr><th style="width:90px; text-align:center">기안자</th><th style="width:90px; text-align:center">담당 (전결)</th><th style="width:90px; text-align:center">대표</th></tr>
        <tr><td style="height:70px; text-align:center">${mySign}</td><td style="height:70px; text-align:center"></td><td style="height:70px; text-align:center"></td></tr>
      </table></div>`;
    }
    return '';
  };
  const paper = $('#form-paper');
  paper.innerHTML = MD.render(tpl.md, tok);
  paper.addEventListener('input', (e) => {
    const el = e.target;
    if (!el.classList?.contains('prop')) return;
    $$(`input.prop[data-i="${el.dataset.i}"]`, paper).forEach((o) => { if (o !== el) o.value = el.value; });
  });

  const syncNames = () => {
    const names = { drafter: me.name, manager: nameOf($('#c-manager').value), ceo: nameOf($('#c-ceo').value) };
    $$('[data-name]', paper).forEach((s) => { s.textContent = names[s.dataset.name] || ''; });
  };
  $('#c-manager').addEventListener('change', syncNames);
  $('#c-ceo').addEventListener('change', syncNames);
  syncNames();

  const toggle = (el) => {
    const on = !el.classList.contains('on');
    el.classList.toggle('on', on);
    el.textContent = on ? '☑' : '☐';
    el.setAttribute('aria-checked', String(on));
  };
  $$('.cb', paper).forEach((el) => {
    el.addEventListener('click', () => toggle(el));
    el.addEventListener('keydown', (e) => { if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); toggle(el); } });
  });

  if (pre) {
    $$('input.ph', paper).forEach((el) => { el.value = pre.values?.[el.dataset.i] || ''; });
    $$('.cb', paper).forEach((el) => { if (pre.checks?.[el.dataset.c]) toggle(el); });
    $$('.lcb', paper).forEach((el) => { el.checked = !!pre.listChecks?.[el.dataset.l]; });
  }

  $('#c-submit').addEventListener('click', guard(async () => {
    const values = []; const checks = []; const listChecks = [];
    $$('input.ph', paper).forEach((el) => { values[+el.dataset.i] = el.value; });
    $$('.cb', paper).forEach((el) => { checks[+el.dataset.c] = el.classList.contains('on'); });
    $$('.lcb', paper).forEach((el) => { listChecks[+el.dataset.l] = el.checked; });
    for (let i = 0; i < tpl.inputs; i++) if (values[i] === undefined) values[i] = '';
    const btn = $('#c-submit');
    btn.disabled = true;
    try {
      const doc = await api('POST', '/api/docs', {
        template: tpl.file, title: $('#c-title').value, managerId: $('#c-manager').value, ceoId: $('#c-ceo').value,
        values, checks, listChecks,
      });
      toast('결재를 올렸습니다.');
      location.hash = `#/doc/${doc.id}`;
    } finally { btn.disabled = false; }
  }));
}

// ─────────── 문서 보기 / 결재 ───────────
async function showDoc(id) {
  const d = await api('GET', `/api/docs/${encodeURIComponent(id)}`);
  main.innerHTML = `
    <div class="card no-print">
      <div class="row" style="align-items:flex-start">
        <div>
          <h2 style="margin-bottom:6px">${esc(d.title)}</h2>
          <dl class="meta">
            <dt>문서번호</dt><dd>${esc(d.id)}</dd>
            <dt>양식</dt><dd>${esc(d.form)}</dd>
            <dt>상태</dt><dd>${statusBadge(d.status)}${d.jeongyeol ? ' <span class="muted">(담당 전결)</span>' : ''}</dd>
            <dt>결재선</dt><dd>${esc(d.names.drafter)} → ${esc(d.names.manager)} → ${esc(d.names.ceo)}</dd>
            <dt>저장 파일</dt><dd class="muted">output/${esc(d.file)}</dd>
          </dl>
        </div>
        <div style="flex:0 0 auto" class="actions">
          <button class="ghost" id="d-print">인쇄 / PDF</button>
          ${d.resubmit ? '<button id="d-resubmit">고쳐서 다시 올리기</button>' : ''}
        </div>
      </div>
      ${d.canAct ? `
        <hr style="border:0;border-top:1px solid var(--line);margin:16px 0">
        <label for="d-comment">결재 의견 ${d.canFinal ? '' : ''}<span class="muted" style="font-weight:400">(반려할 때는 꼭 적어 주세요)</span></label>
        <textarea id="d-comment" rows="2" style="width:100%" maxlength="500"></textarea>
        <div class="actions">
          ${d.canFinal ? '<label style="margin:0;font-weight:400"><input type="checkbox" id="d-final"> 담당 전결로 완료 (대표 결재 생략)</label>' : ''}
          <span style="flex:1"></span>
          <button class="danger" id="d-reject">반려</button>
          <button id="d-approve">승인</button>
        </div>` : ''}
    </div>
    <div class="paper">${MD.render(d.md)}</div>`;

  $('#d-print').addEventListener('click', () => window.print());
  if (d.resubmit) {
    $('#d-resubmit').addEventListener('click', () => {
      sessionStorage.setItem('resubmit', JSON.stringify(d.resubmit));
      location.hash = `#/new/${encodeURIComponent(d.resubmit.template)}`;
    });
  }
  if (d.canAct) {
    const act = (action) => guard(async () => {
      const comment = $('#d-comment').value;
      if (action === 'reject' && !comment.trim()) return toast('반려 사유를 입력하세요.', true);
      const final = !!$('#d-final')?.checked;
      const label = action === 'reject' ? '반려' : final ? '전결 승인' : '승인';
      if (!confirm(`이 문서를 ${label}할까요?`)) return;
      await api('POST', `/api/docs/${encodeURIComponent(d.id)}/action`, { action, comment, final });
      toast(`${label}했습니다.`);
      showDoc(d.id);
    });
    $('#d-approve').addEventListener('click', act('approve'));
    $('#d-reject').addEventListener('click', act('reject'));
  }
}

// ─────────── 내 설정 ───────────
async function showSettings() {
  me = await api('GET', '/api/me');
  renderHeader();
  const t = Date.now();
  main.innerHTML = `
    <div class="card">
      <h2>서명 등록</h2>
      <p class="muted">아래 칸에 마우스나 손가락으로 서명하세요. 결재할 때 이 서명이 결재란에 들어갑니다.</p>
      <canvas id="pad" class="sigpad" width="480" height="200"></canvas>
      <div class="actions">
        <button class="ghost" id="pad-clear">지우기</button>
        <button id="pad-save">서명 저장</button>
        <span class="muted">또는</span>
        <label class="muted" style="margin:0;font-weight:400">이미지 파일로 등록 <input type="file" id="sign-file" accept="image/*"></label>
      </div>
      <p>현재 서명: ${me.hasSign ? `<img class="sig-preview" src="/api/me/signature/sign?t=${t}" alt="현재 서명">` : '<span class="muted">없음</span>'}</p>
    </div>
    ${me.role === '대표' ? `
    <div class="card">
      <h2>직인 등록</h2>
      <p class="muted">대표 결재가 끝나면 문서의 직인 칸에 들어갑니다. 등록하지 않으면 서명이 대신 들어갑니다. 배경이 투명한 PNG가 가장 깔끔합니다.</p>
      <div class="actions"><input type="file" id="seal-file" accept="image/*"></div>
      <p>현재 직인: ${me.hasSeal ? `<img class="sig-preview" src="/api/me/signature/seal?t=${t}" alt="현재 직인">` : '<span class="muted">없음</span>'}</p>
    </div>` : ''}
    <form class="card" id="pin-form">
      <h2>PIN 변경</h2>
      <div class="row">
        <div><label for="p-old">현재 PIN</label><input id="p-old" type="password" inputmode="numeric" autocomplete="current-password" required></div>
        <div><label for="p-new">새 PIN (숫자 4~8자리)</label><input id="p-new" type="password" inputmode="numeric" autocomplete="new-password" pattern="\\d{4,8}" required></div>
        <div style="flex:0"><button type="submit">변경</button></div>
      </div>
    </form>`;

  setupPad($('#pad'));
  $('#pad-clear').addEventListener('click', () => $('#pad').clear());
  $('#pad-save').addEventListener('click', guard(async () => {
    const pad = $('#pad');
    if (pad.isEmpty()) return toast('서명을 먼저 그려 주세요.', true);
    await api('POST', '/api/me/signature/sign', { dataUrl: trimCanvas(pad, 240, 100) });
    toast('서명을 저장했습니다.');
    showSettings();
  }));
  $('#sign-file').addEventListener('change', guard(async (e) => {
    const url = await fileToPng(e.target.files[0], 240, 100);
    await api('POST', '/api/me/signature/sign', { dataUrl: url });
    toast('서명을 저장했습니다.');
    showSettings();
  }));
  $('#seal-file')?.addEventListener('change', guard(async (e) => {
    const url = await fileToPng(e.target.files[0], 140, 140);
    await api('POST', '/api/me/signature/seal', { dataUrl: url });
    toast('직인을 저장했습니다.');
    showSettings();
  }));
  $('#pin-form').addEventListener('submit', guard(async (e) => {
    e.preventDefault();
    await api('POST', '/api/me/pin', { oldPin: $('#p-old').value, newPin: $('#p-new').value });
    toast('PIN을 바꿨습니다.');
    showSettings();
  }));
}

function setupPad(c) {
  const ctx = c.getContext('2d');
  let drawing = false;
  let dirty = false;
  ctx.lineWidth = 3.2;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = '#111';
  const pos = (e) => {
    const r = c.getBoundingClientRect();
    return [(e.clientX - r.left) * (c.width / r.width), (e.clientY - r.top) * (c.height / r.height)];
  };
  c.addEventListener('pointerdown', (e) => { drawing = true; dirty = true; c.setPointerCapture(e.pointerId); ctx.beginPath(); ctx.moveTo(...pos(e)); });
  c.addEventListener('pointermove', (e) => { if (!drawing) return; ctx.lineTo(...pos(e)); ctx.stroke(); });
  const end = () => { drawing = false; };
  c.addEventListener('pointerup', end);
  c.addEventListener('pointercancel', end);
  c.clear = () => { ctx.clearRect(0, 0, c.width, c.height); dirty = false; };
  c.isEmpty = () => !dirty;
}

// 서명 주변 여백을 잘라내고 최대 크기에 맞춰 줄인 PNG
function trimCanvas(c, maxW, maxH) {
  const { width: w, height: h } = c;
  const data = c.getContext('2d').getImageData(0, 0, w, h).data;
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (data[(y * w + x) * 4 + 3] > 10) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  }
  if (x1 < 0) return c.toDataURL('image/png');
  const m = 6;
  x0 = Math.max(0, x0 - m); y0 = Math.max(0, y0 - m); x1 = Math.min(w - 1, x1 + m); y1 = Math.min(h - 1, y1 + m);
  return scaleTo(c, x0, y0, x1 - x0 + 1, y1 - y0 + 1, maxW, maxH);
}
function scaleTo(src, sx, sy, sw, sh, maxW, maxH) {
  const s = Math.min(1, maxW / sw, maxH / sh);
  const out = document.createElement('canvas');
  out.width = Math.max(1, Math.round(sw * s));
  out.height = Math.max(1, Math.round(sh * s));
  out.getContext('2d').drawImage(src, sx, sy, sw, sh, 0, 0, out.width, out.height);
  return out.toDataURL('image/png');
}
function fileToPng(file, maxW, maxH) {
  return new Promise((resolve, reject) => {
    if (!file) return reject(new Error('파일을 고르세요.'));
    const img = new Image();
    img.onload = () => { resolve(scaleTo(img, 0, 0, img.naturalWidth, img.naturalHeight, maxW, maxH)); URL.revokeObjectURL(img.src); };
    img.onerror = () => reject(new Error('이미지를 읽을 수 없습니다.'));
    img.src = URL.createObjectURL(file);
  });
}

// ─────────── 사용자 관리 (대표) ───────────
async function showAdmin() {
  if (me.role !== '대표') { main.innerHTML = '<div class="card">대표만 사용할 수 있습니다.</div>'; return; }
  const list = await api('GET', '/api/admin/users');
  const roleSel = (id, cur) => `<select data-role="${esc(id)}">${['직원', '담당', '대표'].map((r) => `<option ${r === cur ? 'selected' : ''}>${r}</option>`).join('')}</select>`;
  main.innerHTML = `
    <div class="card" style="padding:0;overflow:hidden">
      <table class="list">
        <thead><tr><th>이름</th><th>역할</th><th>서명</th><th>PIN</th><th></th></tr></thead>
        <tbody>${list.map((u) => `<tr>
          <td>${esc(u.name)}</td>
          <td>${roleSel(u.id, u.role)}</td>
          <td>${u.hasSign ? '등록됨' : '<span class="muted">없음</span>'}</td>
          <td>${u.mustChangePin ? '<span class="muted">초기 PIN</span>' : '변경됨'} <button class="small ghost" data-pin="${esc(u.id)}">PIN 재설정</button></td>
          <td>${u.id === me.id ? '' : `<button class="small danger" data-del="${esc(u.id)}">삭제</button>`}</td>
        </tr>`).join('')}</tbody>
      </table>
    </div>
    <form class="card" id="add-form">
      <h2>사용자 추가</h2>
      <div class="row">
        <div><label for="a-name">이름</label><input id="a-name" required maxlength="30"></div>
        <div><label for="a-role">역할</label><select id="a-role"><option>직원</option><option>담당</option><option>대표</option></select></div>
        <div><label for="a-pin">처음 PIN (숫자 4~8자리)</label><input id="a-pin" inputmode="numeric" pattern="\\d{4,8}" required></div>
        <div style="flex:0"><button type="submit">추가</button></div>
      </div>
      <p class="muted" style="margin-bottom:0">역할: 직원은 문서를 올리기만 하고, 담당은 1차 결재(전결 가능), 대표는 최종 결재를 합니다.</p>
    </form>`;

  $$('[data-role]').forEach((s) => s.addEventListener('change', guard(async () => {
    await api('POST', `/api/admin/users/${s.dataset.role}`, { role: s.value });
    toast('역할을 바꿨습니다.');
  })));
  $$('[data-pin]').forEach((b) => b.addEventListener('click', guard(async () => {
    const pin = prompt('새 PIN (숫자 4~8자리)');
    if (!pin) return;
    await api('POST', `/api/admin/users/${b.dataset.pin}`, { pin });
    toast('PIN을 재설정했습니다. 다음 로그인 때 바꾸도록 안내됩니다.');
    showAdmin();
  })));
  $$('[data-del]').forEach((b) => b.addEventListener('click', guard(async () => {
    if (!confirm('이 사용자를 삭제할까요? 이미 결재한 문서는 그대로 남습니다.')) return;
    await api('DELETE', `/api/admin/users/${b.dataset.del}`);
    showAdmin();
  })));
  $('#add-form').addEventListener('submit', guard(async (e) => {
    e.preventDefault();
    await api('POST', '/api/admin/users', { name: $('#a-name').value, role: $('#a-role').value, pin: $('#a-pin').value });
    toast('사용자를 추가했습니다.');
    showAdmin();
  }));
}

router();
