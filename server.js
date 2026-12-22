'use strict';
// 전자결재 서버 — 외부 패키지 없이 Node.js 내장 모듈만 사용합니다.
// 양식(md)을 읽어 웹 입력 화면으로 바꾸고, 결재가 진행될 때마다 output 폴더에 md 문서를 저장합니다.

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const APP_DIR = __dirname;
const config = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'config.json'), 'utf8'));
const TEMPLATES_DIR = path.resolve(APP_DIR, config.templatesDir);
const OUTPUT_DIR = path.resolve(APP_DIR, config.outputDir);
const SIGN_OUT_DIR = path.join(OUTPUT_DIR, 'signatures');
const DATA_DIR = path.join(APP_DIR, 'data');
const DOCS_DIR = path.join(DATA_DIR, 'docs');
const SIG_DIR = path.join(DATA_DIR, 'signatures');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const PUBLIC_DIR = path.join(APP_DIR, 'public');

for (const d of [DATA_DIR, DOCS_DIR, SIG_DIR, OUTPUT_DIR, SIGN_OUT_DIR]) fs.mkdirSync(d, { recursive: true });

// ───────────────────────── 공통 도구 ─────────────────────────
const pad = (n) => String(n).padStart(2, '0');
const ymd = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const stamp = (d = new Date()) => `${ymd(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
const mmdd = (d = new Date()) => `${pad(d.getMonth() + 1)}/${pad(d.getDate())}`;

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const fail = (status, message) => { throw new HttpError(status, message); };

function writeJsonFile(file, obj) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, file);
}

// ───────────────────────── 사용자 ─────────────────────────
const ROLES = ['직원', '담당', '대표'];

function hashPin(pin) {
  const salt = crypto.randomBytes(16).toString('hex');
  return { salt, hash: crypto.scryptSync(String(pin), salt, 32).toString('hex') };
}
function checkPin(user, pin) {
  const h = crypto.scryptSync(String(pin ?? ''), user.salt, 32);
  return crypto.timingSafeEqual(h, Buffer.from(user.hash, 'hex'));
}

let users = [];
function loadUsers() {
  if (fs.existsSync(USERS_FILE)) {
    users = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
    return;
  }
  users = (config.seedUsers || []).map((u) => ({
    id: u.id, name: u.name, role: u.role, ...hashPin(u.pin), mustChangePin: true,
  }));
  saveUsers();
}
const saveUsers = () => writeJsonFile(USERS_FILE, users);
const findUser = (id) => users.find((u) => u.id === id);
const publicUser = (u) => ({ id: u.id, name: u.name, role: u.role });
const sigPath = (userId, kind) => path.join(SIG_DIR, `${userId}${kind === 'seal' ? '_seal' : ''}.png`);

// ───────────────────────── 세션 ─────────────────────────
const sessions = new Map(); // token -> { userId, exp }
const SESSION_MS = 12 * 60 * 60 * 1000;

function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
function currentUser(req) {
  const token = parseCookies(req).sid;
  const s = token && sessions.get(token);
  if (!s || s.exp < Date.now()) return null;
  return findUser(s.userId) || null;
}
function requireUser(req) {
  return currentUser(req) || fail(401, '로그인이 필요합니다.');
}

// ───────────────────────── 양식 처리 ─────────────────────────
const LINE_ROLES = ['drafter', 'manager', 'ceo'];
const APPROVAL_HEAD = ['기안자', '담당 (전결)', '대표'];
const normCell = (s) => s.replace(/\*/g, '').replace(/\s+/g, ' ').trim();
const isBlankCell = (s) => s.replace(/<br\s*\/?>/gi, '').replace(/&nbsp;/g, '').trim() === '';
const isSepRow = (cells) => cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c));

function splitRow(line) {
  let t = line.trim();
  if (t.startsWith('|')) t = t.slice(1);
  if (t.endsWith('|') && !t.endsWith('\\|')) t = t.slice(0, -1);
  return t.split(/(?<!\\)\|/).map((c) => c.trim());
}
const joinRow = (cells) => `| ${cells.join(' | ')} |`;

function stripFrontmatter(raw) {
  const text = raw.replace(/\r\n/g, '\n');
  const m = text.match(/^---\n([\s\S]*?)\n---\n?/);
  if (!m) return { front: '', body: text };
  return { front: m[1], body: text.slice(m[0].length) };
}

// 양식 md → 토큰이 들어간 md
//  `[라벨]`        → {{IN:n:라벨}}   (입력칸)
//  ☐               → {{CB:n}}        (체크 기호)
//  - [ ]           → - {{LCB:n}}     (체크 목록)
//  결재란 서명칸    → {{SIGN:drafter|manager|ceo}}
//  결재란 성명칸    → {{NAME:drafter|manager|ceo}}
//  직인칸           → {{SEAL}}
function prepareTemplate(raw) {
  const { front, body } = stripFrontmatter(raw);
  const formName = (front.match(/^문서종류:\s*(.+)$/m) || [])[1]?.trim();
  const out = [];
  let pending = null;
  let nIn = 0, nCb = 0, nLcb = 0;
  const propIdx = new Map();
  const props = [];
  const src = body.split('\n');

  for (let li = 0; li < src.length; li++) {
    let line = src[li];
    // 오른쪽 위 HTML 결재란 → {{APPROVAL}} 한 줄로 바꿉니다.
    if (line.trim().startsWith('<table')) {
      let end = li;
      while (end < src.length && !src[end].includes('</table>')) end++;
      const block = src.slice(li, end + 1).join('\n');
      if (APPROVAL_HEAD.every((h) => block.includes(`>${h}<`))) {
        out.push('{{APPROVAL}}');
        li = end;
        continue;
      }
    }
    if (line.trim().startsWith('|')) {
      let cells = splitRow(line);
      if (isSepRow(cells)) { out.push(line); continue; }
      if (pending?.kind === 'sign') {
        cells = cells.map((c, i) => (i < 3 && isBlankCell(c) ? `{{SIGN:${LINE_ROLES[i]}}}` : c));
        pending = { kind: 'name' };
        line = joinRow(cells);
      } else if (pending?.kind === 'name') {
        cells = cells.map((c, i) => (i < 3 ? `{{NAME:${LINE_ROLES[i]}}}` : c));
        pending = null;
        line = joinRow(cells);
      } else if (pending?.kind === 'seal') {
        const k = pending.col;
        if (cells[k] !== undefined && isBlankCell(cells[k])) cells[k] = '{{SEAL}}';
        pending = null;
        line = joinRow(cells);
      } else {
        const n = cells.map(normCell);
        if (APPROVAL_HEAD.every((h, i) => n[i] === h)) pending = { kind: 'sign' };
        else if (n.includes('직인')) pending = { kind: 'seal', col: n.indexOf('직인') };
      }
    } else {
      pending = null;
    }
    // `= this.속성` (Obsidian Dataview 인라인) → 속성 입력칸. 같은 속성은 같은 칸 번호를 씁니다.
    line = line.replace(/`=\s*this\.([^\s`]+)\s*`/g, (_, name) => {
      if (AUTO_PROPS.includes(name)) return `{{AUTO:${name}}}`;
      if (!propIdx.has(name)) {
        propIdx.set(name, nIn++);
        props.push({ name, i: propIdx.get(name), date: DATE_PROPS.has(name) });
      }
      return `{{PR:${propIdx.get(name)}:${name}:${DATE_PROPS.has(name) ? 'd' : ''}}}`;
    });
    line = line.replace(/`\[([^\]`]*)\]`|<code>\[([^\]<]*)\]<\/code>/g,
      (_, a, b) => `{{IN:${nIn++}:${(a ?? b).replace(/[{}]/g, '')}}}`);
    line = line.replace(/^(\s*[-*]\s+)\[ \]/, (_, p) => `${p}{{LCB:${nLcb++}}}`);
    line = line.replace(/☐/g, () => `{{CB:${nCb++}}}`);
    out.push(line);
  }
  return { md: out.join('\n').trim() + '\n', formName, inputs: nIn, checks: nCb, listChecks: nLcb, props };
}

// 앱이 직접 채우는 속성과 날짜 속성
const AUTO_PROPS = ['문서번호', '작성일'];
const DATE_PROPS = new Set(['작성일', '생년월일', '입사일', '휴가시작', '휴가종료', '회의일', '납기희망일', '시행일자', '계약시작', '계약종료', '납기']);
function fmtDate(v) {
  const m = String(v ?? '').trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return m ? `${m[1]}년 ${Number(m[2])}월 ${Number(m[3])}일` : String(v ?? '');
}

function cleanValue(v) {
  return String(v ?? '')
    .replace(/[{}]/g, '')
    .replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/\|/g, '\\|')
    .trim()
    .replace(/\r?\n/g, '<br>');
}

function fillTemplate(md, values = [], checks = [], listChecks = [], auto = {}) {
  return md
    .replace(/\{\{PR:(\d+):[^:}]*:(d?)\}\}/g, (_, i, d) => cleanValue(d ? fmtDate(values[i]) : values[i]))
    .replace(/\{\{AUTO:([^}]+)\}\}/g, (_, n) => cleanValue(auto[n] ?? ''))
    .replace(/\{\{IN:(\d+):[^}]*\}\}/g, (_, i) => cleanValue(values[i]))
    .replace(/\{\{CB:(\d+)\}\}/g, (_, i) => (checks[i] ? '☑' : '☐'))
    .replace(/\{\{LCB:(\d+)\}\}/g, (_, i) => (listChecks[i] ? '[x]' : '[ ]'));
}

function listTemplates() {
  return fs.readdirSync(TEMPLATES_DIR)
    .filter((f) => f.endsWith('.md') && !f.startsWith('00_') && !f.startsWith('.'))
    .sort()
    .map((file) => {
      const { front } = stripFrontmatter(fs.readFileSync(path.join(TEMPLATES_DIR, file), 'utf8'));
      const name = (front.match(/^문서종류:\s*(.+)$/m) || [])[1]?.trim() || file.replace(/^\d+_/, '').replace(/\.md$/, '');
      return { file, name };
    });
}
function loadTemplate(file) {
  const t = listTemplates().find((x) => x.file === file) || fail(404, '양식을 찾을 수 없습니다.');
  const prepared = prepareTemplate(fs.readFileSync(path.join(TEMPLATES_DIR, t.file), 'utf8'));
  return { ...t, ...prepared, name: prepared.formName || t.name };
}

// ───────────────────────── 문서 ─────────────────────────
const docs = new Map();
function loadDocs() {
  for (const f of fs.readdirSync(DOCS_DIR)) {
    if (!f.endsWith('.json')) continue;
    const d = JSON.parse(fs.readFileSync(path.join(DOCS_DIR, f), 'utf8'));
    docs.set(d.id, d);
  }
}

function nextDocId() {
  const prefix = ymd().replace(/-/g, '');
  let n = 1;
  for (const id of docs.keys()) if (id.startsWith(prefix)) n = Math.max(n, Number(id.split('-')[1]) + 1);
  return `${prefix}-${String(n).padStart(3, '0')}`;
}

const safeName = (s) => String(s).replace(/[\\/:*?"<>|#^[\]\n\r\t]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
const cellText = (s) => String(s ?? '').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>');

function signCell(doc, role) {
  const s = doc.signs[role];
  if (s?.type === 'sign') return `![[${s.file}]]<br>${s.date}`;
  if (s?.type === 'reject') return `반려<br>${s.date}`;
  if (role === 'ceo' && doc.jeongyeol) return '전결';
  return '<br><br><br><br>';
}

const htmlText = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// 오른쪽 위 결재란. Obsidian은 HTML 안의 ![[이미지]]를 그리지 않으므로 서명은 이미지 데이터를 직접 넣습니다.
function approvalHtml(doc) {
  const sigTd = (role) => {
    const s = doc.signs[role];
    let inner = '';
    if (s?.type === 'sign') {
      const f = path.join(SIGN_OUT_DIR, s.file);
      const data = fs.existsSync(f) ? fs.readFileSync(f).toString('base64') : '';
      inner = `<img src="data:image/png;base64,${data}" alt="서명" style="max-height:52px; max-width:84px"><br><small>${s.date}</small>`;
    } else if (s?.type === 'reject') {
      inner = `<b style="color:#b42318">반려</b><br><small>${s.date}</small>`;
    } else if (role === 'ceo' && doc.jeongyeol) {
      inner = '<b>전결</b>';
    }
    return `<td style="height:70px; text-align:center">${inner}</td>`;
  };
  return [
    '<table style="margin-left:auto; text-align:center">',
    `<tr>${APPROVAL_HEAD.map((h) => `<th style="width:90px; text-align:center">${h}</th>`).join('')}</tr>`,
    `<tr>${LINE_ROLES.map(sigTd).join('')}</tr>`,
    '</table>',
  ].join('\n');
}

function finalBody(doc) {
  const body = doc.body
    .replace(/\{\{APPROVAL\}\}/g, () => approvalHtml(doc))
    .replace(/\{\{NAME:(\w+)\}\}/g, (_, r) => cellText(doc.names[r] || ''))
    .replace(/\{\{SIGN:(\w+)\}\}/g, (_, r) => signCell(doc, r))
    .replace(/\{\{SEAL\}\}/g, () => (doc.seal ? `![[${doc.seal}]]` : '<br><br><br><br>'));
  const history = [
    '', '---', '', '## 결재 이력', '',
    '| 일시 | 결재자 | 구분 | 의견 |',
    '|:---:|:---:|:---:|---|',
    ...doc.history.map((h) => `| ${h.at} | ${cellText(h.name)} | ${h.action} | ${cellText(h.comment || '')} |`),
  ].join('\n');
  return `${body.trimEnd()}\n${history}\n`;
}

function frontmatter(doc) {
  const q = (s) => JSON.stringify(String(s ?? ''));
  const fixed = new Set(['문서종류', '문서번호', '작성일', '기안자', '담당', '대표', '상태', '전결', 'tags']);
  const props = Object.entries(doc.props || {}).filter(([k]) => !fixed.has(k));
  const titleProp = props.find(([k]) => k === '제목');
  return [
    '---',
    `문서종류: ${q(doc.form)}`,
    `문서번호: ${q(doc.id)}`,
    `제목: ${q(titleProp?.[1] || doc.title)}`,
    `작성일: ${q(doc.createdAt.slice(0, 10))}`,
    ...props.filter(([k]) => k !== '제목').map(([k, v]) => `${k}: ${q(v)}`),
    `기안자: ${q(doc.names.drafter)}`,
    `담당: ${q(doc.names.manager)}`,
    `대표: ${q(doc.names.ceo)}`,
    `상태: ${q(doc.status)}`,
    `전결: ${doc.jeongyeol ? 'true' : 'false'}`,
    'tags:',
    '  - 결재문서',
    `  - ${safeName(doc.form).replace(/\s+/g, '_')}`,
    '---',
    '',
    '',
  ].join('\n');
}

function saveDoc(doc) {
  doc.updatedAt = stamp();
  writeJsonFile(path.join(DOCS_DIR, `${doc.id}.json`), doc);
  fs.writeFileSync(path.join(OUTPUT_DIR, doc.file), frontmatter(doc) + finalBody(doc));
  docs.set(doc.id, doc);
}

function stampSign(doc, role, user) {
  const src = sigPath(user.id, 'sign');
  if (!fs.existsSync(src)) fail(400, '서명이 등록되어 있지 않습니다. [내 설정]에서 서명을 먼저 등록하세요.');
  const file = `${doc.id}_${role}.png`;
  fs.copyFileSync(src, path.join(SIGN_OUT_DIR, file));
  doc.signs[role] = { type: 'sign', file, date: mmdd(), at: stamp() };
}
function stampSeal(doc, user) {
  let src = sigPath(user.id, 'seal');
  if (!fs.existsSync(src)) src = sigPath(user.id, 'sign');
  if (!fs.existsSync(src)) return;
  const file = `${doc.id}_seal.png`;
  fs.copyFileSync(src, path.join(SIGN_OUT_DIR, file));
  doc.seal = file;
}
const addHistory = (doc, user, action, comment) =>
  doc.history.push({ at: stamp(), by: user.id, name: user.name, action, comment: comment || '' });

const canView = (doc, u) => u.role === '대표' || Object.values(doc.line).includes(u.id);
function canAct(doc, u) {
  if (doc.status === '담당 결재중') return doc.line.manager === u.id;
  if (doc.status === '대표 결재중') return doc.line.ceo === u.id;
  return false;
}
const summary = (d) => ({
  id: d.id, form: d.form, title: d.title, status: d.status, jeongyeol: d.jeongyeol,
  createdAt: d.createdAt, updatedAt: d.updatedAt, names: d.names, line: d.line,
});

function createDoc(user, body) {
  const tpl = loadTemplate(String(body.template || ''));
  const title = String(body.title || '').trim().slice(0, 100) || fail(400, '제목을 입력하세요.');
  const manager = findUser(body.managerId);
  const ceo = findUser(body.ceoId);
  if (!manager || manager.role !== '담당') fail(400, '담당 결재자를 선택하세요.');
  if (!ceo || ceo.role !== '대표') fail(400, '대표 결재자를 선택하세요.');
  if (!fs.existsSync(sigPath(user.id, 'sign'))) fail(400, '서명이 등록되어 있지 않습니다. [내 설정]에서 서명을 먼저 등록하세요.');

  const id = nextDocId();
  const doc = {
    id,
    template: tpl.file,
    form: tpl.name,
    title,
    createdAt: stamp(),
    body: fillTemplate(tpl.md, body.values, body.checks, body.listChecks, { 문서번호: id, 작성일: fmtDate(ymd()) }),
    props: Object.fromEntries(tpl.props.map((p) => [p.name, String(body.values?.[p.i] ?? '').trim().slice(0, 200)])),
    values: Array.isArray(body.values) ? body.values.map(String) : [],
    checks: Array.isArray(body.checks) ? body.checks.map(Boolean) : [],
    listChecks: Array.isArray(body.listChecks) ? body.listChecks.map(Boolean) : [],
    line: { drafter: user.id, manager: manager.id, ceo: ceo.id },
    names: { drafter: user.name, manager: manager.name, ceo: ceo.name },
    status: '담당 결재중',
    jeongyeol: false,
    signs: {},
    seal: null,
    history: [],
    file: `${id} ${safeName(tpl.name)} - ${safeName(title)}.md`,
  };
  stampSign(doc, 'drafter', user);
  addHistory(doc, user, '상신', '');
  if (manager.id === user.id) {
    stampSign(doc, 'manager', user);
    addHistory(doc, user, '승인', '기안자 본인이 담당');
    doc.status = '대표 결재중';
  }
  saveDoc(doc);
  return doc;
}

function actOnDoc(user, doc, body) {
  if (!canAct(doc, user)) fail(403, '지금 이 문서를 결재할 차례가 아닙니다.');
  const action = body.action;
  const comment = String(body.comment || '').trim().slice(0, 500);
  const role = doc.status === '담당 결재중' ? 'manager' : 'ceo';

  if (action === 'reject') {
    if (!comment) fail(400, '반려 사유를 입력하세요.');
    doc.signs[role] = { type: 'reject', date: mmdd(), at: stamp() };
    doc.status = '반려';
    addHistory(doc, user, '반려', comment);
  } else if (action === 'approve') {
    stampSign(doc, role, user);
    if (role === 'manager' && body.final) {
      doc.jeongyeol = true;
      doc.status = '완료';
      addHistory(doc, user, '전결', comment);
    } else if (role === 'manager') {
      doc.status = '대표 결재중';
      addHistory(doc, user, '승인', comment);
    } else {
      stampSeal(doc, user);
      doc.status = '완료';
      addHistory(doc, user, '승인', comment);
    }
  } else {
    fail(400, '알 수 없는 결재 동작입니다.');
  }
  saveDoc(doc);
}

// ───────────────────────── HTTP ─────────────────────────
function send(res, status, data, headers = {}) {
  const body = typeof data === 'string' || Buffer.isBuffer(data) ? data : JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': typeof data === 'string' || Buffer.isBuffer(data) ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  });
  res.end(body);
}

function readJson(req, limit = 3_000_000) {
  return new Promise((resolve, reject) => {
    if (!(req.headers['content-type'] || '').includes('application/json')) {
      return reject(new HttpError(415, 'JSON 요청만 받습니다.'));
    }
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new HttpError(413, '요청이 너무 큽니다.')); req.destroy(); } else chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); }
      catch { reject(new HttpError(400, '잘못된 요청입니다.')); }
    });
    req.on('error', reject);
  });
}

const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/md.js': ['md.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
};

function sendPng(res, file) {
  if (!fs.existsSync(file)) return send(res, 404, '없음');
  res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  fs.createReadStream(file).pipe(res);
}

function savePng(file, dataUrl) {
  const m = String(dataUrl || '').match(/^data:image\/png;base64,([A-Za-z0-9+/=]+)$/);
  if (!m) fail(400, 'PNG 이미지만 등록할 수 있습니다.');
  const buf = Buffer.from(m[1], 'base64');
  if (buf.length > 1_000_000) fail(400, '이미지가 너무 큽니다 (1MB 이하).');
  if (buf.slice(0, 8).toString('hex') !== '89504e470d0a1a0a') fail(400, 'PNG 이미지가 아닙니다.');
  fs.writeFileSync(file, buf);
}

async function route(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  const m = req.method;

  if (m === 'GET' && STATIC[p]) {
    const [file, type] = STATIC[p];
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
    return fs.createReadStream(path.join(PUBLIC_DIR, file)).pipe(res);
  }

  // 로그인 전
  if (m === 'GET' && p === '/api/login-users') {
    return send(res, 200, { company: config.companyName, users: users.map(publicUser) });
  }
  if (m === 'POST' && p === '/api/login') {
    const b = await readJson(req);
    const u = findUser(b.userId);
    if (!u || !checkPin(u, b.pin)) fail(401, '사용자 또는 PIN이 맞지 않습니다.');
    const token = crypto.randomBytes(32).toString('hex');
    sessions.set(token, { userId: u.id, exp: Date.now() + SESSION_MS });
    return send(res, 200, { ok: true }, {
      'Set-Cookie': `sid=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}`,
    });
  }
  if (m === 'POST' && p === '/api/logout') {
    sessions.delete(parseCookies(req).sid);
    return send(res, 200, { ok: true }, { 'Set-Cookie': 'sid=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0' });
  }

  // 로그인 후
  const me = requireUser(req);

  if (m === 'GET' && p === '/api/me') {
    return send(res, 200, {
      ...publicUser(me), company: config.companyName, mustChangePin: !!me.mustChangePin,
      hasSign: fs.existsSync(sigPath(me.id, 'sign')), hasSeal: fs.existsSync(sigPath(me.id, 'seal')),
    });
  }
  if (m === 'POST' && p === '/api/me/pin') {
    const b = await readJson(req);
    if (!checkPin(me, b.oldPin)) fail(400, '현재 PIN이 맞지 않습니다.');
    if (!/^\d{4,8}$/.test(String(b.newPin || ''))) fail(400, '새 PIN은 숫자 4~8자리로 입력하세요.');
    Object.assign(me, hashPin(b.newPin), { mustChangePin: false });
    saveUsers();
    return send(res, 200, { ok: true });
  }
  let mm;
  if ((mm = p.match(/^\/api\/me\/signature\/(sign|seal)$/))) {
    if (m === 'GET') return sendPng(res, sigPath(me.id, mm[1]));
    if (m === 'POST') {
      const b = await readJson(req);
      savePng(sigPath(me.id, mm[1]), b.dataUrl);
      return send(res, 200, { ok: true });
    }
    if (m === 'DELETE') {
      fs.rmSync(sigPath(me.id, mm[1]), { force: true });
      return send(res, 200, { ok: true });
    }
  }
  if (m === 'GET' && p === '/api/users') return send(res, 200, users.map(publicUser));

  if (m === 'GET' && p === '/api/templates') return send(res, 200, listTemplates());
  if (m === 'GET' && (mm = p.match(/^\/api\/templates\/(.+)$/))) {
    return send(res, 200, loadTemplate(decodeURIComponent(mm[1])));
  }

  if (m === 'GET' && p === '/api/docs') {
    const box = url.searchParams.get('box') || 'todo';
    let list = [...docs.values()].filter((d) => canView(d, me));
    if (box === 'todo') list = list.filter((d) => canAct(d, me));
    else if (box === 'mine') list = list.filter((d) => d.line.drafter === me.id);
    list.sort((a, b) => (a.id < b.id ? 1 : -1));
    return send(res, 200, list.map(summary));
  }
  if (m === 'POST' && p === '/api/docs') {
    const doc = createDoc(me, await readJson(req));
    return send(res, 200, summary(doc));
  }
  if ((mm = p.match(/^\/api\/docs\/([\w-]+)(\/action)?$/))) {
    const doc = docs.get(mm[1]) || fail(404, '문서를 찾을 수 없습니다.');
    if (!canView(doc, me)) fail(403, '이 문서를 볼 권한이 없습니다.');
    if (m === 'GET' && !mm[2]) {
      return send(res, 200, {
        ...summary(doc),
        md: finalBody(doc),
        file: doc.file,
        canAct: canAct(doc, me),
        canFinal: doc.status === '담당 결재중' && doc.line.manager === me.id,
        resubmit: doc.status === '반려' && doc.line.drafter === me.id
          ? { template: doc.template, title: doc.title, values: doc.values, checks: doc.checks, listChecks: doc.listChecks, line: doc.line }
          : null,
      });
    }
    if (m === 'POST' && mm[2]) {
      actOnDoc(me, doc, await readJson(req));
      return send(res, 200, summary(doc));
    }
  }

  if (m === 'GET' && (mm = p.match(/^\/files\/([\w-]+\.png)$/))) {
    const id = mm[1].replace(/_(drafter|manager|ceo|seal)\.png$/, '');
    const doc = docs.get(id);
    if (!doc || !canView(doc, me)) fail(404, '없음');
    return sendPng(res, path.join(SIGN_OUT_DIR, mm[1]));
  }

  // 관리 (대표만)
  if (p.startsWith('/api/admin/')) {
    if (me.role !== '대표') fail(403, '대표만 사용할 수 있습니다.');
    if (m === 'GET' && p === '/api/admin/users') {
      return send(res, 200, users.map((u) => ({ ...publicUser(u), mustChangePin: !!u.mustChangePin, hasSign: fs.existsSync(sigPath(u.id, 'sign')) })));
    }
    if (m === 'POST' && p === '/api/admin/users') {
      const b = await readJson(req);
      const name = String(b.name || '').trim().slice(0, 30) || fail(400, '이름을 입력하세요.');
      if (!ROLES.includes(b.role)) fail(400, '역할을 선택하세요.');
      if (!/^\d{4,8}$/.test(String(b.pin || ''))) fail(400, 'PIN은 숫자 4~8자리로 입력하세요.');
      const u = { id: `u${crypto.randomBytes(4).toString('hex')}`, name, role: b.role, ...hashPin(b.pin), mustChangePin: true };
      users.push(u);
      saveUsers();
      return send(res, 200, publicUser(u));
    }
    if ((mm = p.match(/^\/api\/admin\/users\/([\w-]+)$/))) {
      const u = findUser(mm[1]) || fail(404, '사용자를 찾을 수 없습니다.');
      if (m === 'POST') {
        const b = await readJson(req);
        if (b.name !== undefined) u.name = String(b.name).trim().slice(0, 30) || u.name;
        if (b.role !== undefined) {
          if (!ROLES.includes(b.role)) fail(400, '역할이 올바르지 않습니다.');
          if (u.id === me.id && b.role !== '대표') fail(400, '본인의 대표 역할은 바꿀 수 없습니다.');
          u.role = b.role;
        }
        if (b.pin) {
          if (!/^\d{4,8}$/.test(String(b.pin))) fail(400, 'PIN은 숫자 4~8자리로 입력하세요.');
          Object.assign(u, hashPin(b.pin), { mustChangePin: true });
        }
        saveUsers();
        return send(res, 200, publicUser(u));
      }
      if (m === 'DELETE') {
        if (u.id === me.id) fail(400, '본인은 삭제할 수 없습니다.');
        users = users.filter((x) => x.id !== u.id);
        saveUsers();
        return send(res, 200, { ok: true });
      }
    }
  }

  fail(404, '찾을 수 없습니다.');
}

loadUsers();
loadDocs();

http.createServer((req, res) => {
  route(req, res).catch((err) => {
    if (!(err instanceof HttpError)) console.error(err);
    if (!res.headersSent) send(res, err.status || 500, { error: err instanceof HttpError ? err.message : '서버 오류가 났습니다.' });
  });
}).on('error', (err) => {
  if (err.code === 'EADDRINUSE') console.error(`이미 켜져 있거나 다른 프로그램이 ${config.port}번 포트를 쓰고 있습니다. http://localhost:${config.port} 을 열어 보세요.`);
  else console.error(err);
  process.exit(1);
}).listen(config.port, config.host, () => {
  console.log(`전자결재 서버 실행 중: http://${config.host === '0.0.0.0' ? 'localhost' : config.host}:${config.port}`);
  if (config.host === '0.0.0.0') {
    const addrs = Object.values(require('node:os').networkInterfaces()).flat()
      .filter((a) => a && a.family === 'IPv4' && !a.internal).map((a) => a.address);
    for (const a of addrs) console.log(`다른 컴퓨터에서 접속: http://${a}:${config.port}`);
  }
  console.log(`양식 폴더: ${TEMPLATES_DIR}`);
  console.log(`결재 문서 저장 폴더: ${OUTPUT_DIR}`);
});
