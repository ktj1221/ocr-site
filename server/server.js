'use strict';
/*
 * Agentic OCR 가이드 센터 - 서버
 * Node.js 내장 모듈만 사용한다 (폐쇄망 배포를 위해 외부 의존성 없음).
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { Transform } = require('node:stream');

const PORT = Number(process.env.PORT || 8080);
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', 'data'));
const FILE_DIR = path.join(DATA_DIR, 'files');
const DB_PATH = path.join(DATA_DIR, 'db.json');
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const MAX_UPLOAD = Number(process.env.MAX_UPLOAD_MB || 200) * 1024 * 1024;
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const COOKIE = 'aocr_admin';
const CATEGORIES = ['user', 'dev'];
const MAX_ATTACHMENTS = 20; // 가이드 버전 하나에 붙일 수 있는 붙임 파일 수

let ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
if (!ADMIN_PASSWORD) {
  ADMIN_PASSWORD = crypto.randomBytes(9).toString('base64url');
  console.log('[경고] ADMIN_PASSWORD 환경변수가 없어 임시 관리자 비밀번호를 생성했습니다: ' + ADMIN_PASSWORD);
}

// ---------------------------------------------------------------- 저장소
fs.mkdirSync(FILE_DIR, { recursive: true });

let db = { guides: [], links: [], notices: [], files: {} };
if (fs.existsSync(DB_PATH)) {
  db = Object.assign(db, JSON.parse(fs.readFileSync(DB_PATH, 'utf8')));
}
// 붙임 파일 기능이 없던 때 저장된 버전 보정
for (const g of db.guides) for (const v of g.versions) v.attachments = v.attachments || [];

function saveDb() {
  const tmp = DB_PATH + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, DB_PATH);
}

const newId = () => crypto.randomBytes(8).toString('hex');
const nowIso = () => new Date().toISOString();

function referencedFileIds() {
  const ids = new Set();
  for (const g of db.guides) for (const v of g.versions) versionFileIds(v).forEach((id) => ids.add(id));
  for (const n of db.notices) for (const id of n.attachments) ids.add(id);
  return ids;
}

// 한 버전에 딸린 파일 전부 (본문 파일 + 붙임 파일)
const versionFileIds = (v) => (v.fileId ? [v.fileId, ...v.attachments] : [...v.attachments]);

function removeFile(id) {
  delete db.files[id];
  fs.rmSync(path.join(FILE_DIR, id), { force: true });
}

// 어디에도 연결되지 않은 채 하루 이상 지난 업로드 파일 정리
function cleanupOrphans() {
  const used = referencedFileIds();
  const limit = Date.now() - 24 * 60 * 60 * 1000;
  let changed = false;
  for (const [id, f] of Object.entries(db.files)) {
    if (!used.has(id) && Date.parse(f.createdAt) < limit) {
      removeFile(id);
      changed = true;
    }
  }
  if (changed) saveDb();
}
cleanupOrphans();
setInterval(cleanupOrphans, 6 * 60 * 60 * 1000).unref();

// ---------------------------------------------------------------- 유틸
class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const bad = (msg) => new HttpError(400, msg);
const notFound = (msg = '찾을 수 없습니다.') => new HttpError(404, msg);

function sendJson(res, status, body) {
  const buf = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': buf.length,
    'Cache-Control': 'no-store',
  });
  res.end(buf);
}

async function readJson(req) {
  if (!/^application\/json/i.test(req.headers['content-type'] || '')) throw bad('JSON 요청이 아닙니다.');
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 1024 * 1024) throw new HttpError(413, '요청이 너무 큽니다.');
    chunks.push(c);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error();
    return body;
  } catch {
    throw bad('JSON 형식이 올바르지 않습니다.');
  }
}

function str(value, label, { max = 200, required = false } = {}) {
  const s = typeof value === 'string' ? value.trim() : '';
  if (required && !s) throw bad(`${label}을(를) 입력하세요.`);
  if (s.length > max) throw bad(`${label}은(는) ${max}자 이내여야 합니다.`);
  return s;
}

function httpUrl(value, label) {
  const s = str(value, label, { max: 2000, required: true });
  let u;
  try {
    u = new URL(s);
  } catch {
    throw bad(`${label} 형식이 올바르지 않습니다. (http:// 또는 https:// 로 시작)`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw bad(`${label}: http 또는 https 주소만 가능합니다.`);
  return u.href;
}

function isoOrNull(value, label) {
  if (value === null || value === undefined || value === '') return null;
  const t = Date.parse(value);
  if (Number.isNaN(t)) throw bad(`${label} 형식이 올바르지 않습니다.`);
  return new Date(t).toISOString();
}

// 첨부(붙임) 파일 id 목록 검증. own = 수정 대상이 이미 갖고 있던 파일
function attachmentIds(list, own, max) {
  const ids = Array.isArray(list) ? [...new Set(list)] : [];
  if (ids.length > max) throw bad(`첨부파일은 ${max}개까지 가능합니다.`);
  const mine = new Set(own);
  const used = referencedFileIds();
  for (const id of ids) {
    if (typeof id !== 'string' || !db.files[id]) throw bad('첨부파일을 찾을 수 없습니다.');
    if (!mine.has(id) && used.has(id)) throw bad('이미 사용 중인 파일입니다.');
  }
  return ids;
}

// ---------------------------------------------------------------- 관리자 세션
const sessions = new Map(); // token -> 만료시각(ms)

function getCookie(req, name) {
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return '';
}

function isAdmin(req) {
  const token = getCookie(req, COOKIE);
  const exp = token && sessions.get(token);
  if (!exp) return false;
  if (exp < Date.now()) {
    sessions.delete(token);
    return false;
  }
  return true;
}

function passwordMatches(input) {
  const a = crypto.createHash('sha256').update(String(input)).digest();
  const b = crypto.createHash('sha256').update(ADMIN_PASSWORD).digest();
  return crypto.timingSafeEqual(a, b);
}

// ---------------------------------------------------------------- 조회용 변환
function viewFile(id) {
  const f = db.files[id];
  return f ? { id, name: f.name, size: f.size, mime: f.mime, sha256: f.sha256 } : null;
}

function viewVersion(v) {
  return {
    id: v.id,
    version: v.version,
    type: v.type,
    url: v.url || null,
    note: v.note,
    author: v.author,
    createdAt: v.createdAt,
    file: v.fileId ? viewFile(v.fileId) : null,
    attachments: v.attachments.map(viewFile).filter(Boolean),
  };
}

function currentVersion(g) {
  return g.versions.find((v) => v.id === g.currentVersionId) || null;
}

// 일반 사용자에게는 현재 버전만 내려준다 (이전 버전은 노출하지 않음)
function viewGuide(g, admin) {
  const cur = currentVersion(g);
  const out = {
    id: g.id,
    title: g.title,
    category: g.category,
    description: g.description,
    updatedAt: g.updatedAt,
    current: cur ? viewVersion(cur) : null,
  };
  if (admin) out.versionCount = g.versions.length;
  return out;
}

function noticeStatus(n, now = Date.now()) {
  if (n.startAt && Date.parse(n.startAt) > now) return 'scheduled';
  if (n.endAt && Date.parse(n.endAt) < now) return 'ended';
  return 'active';
}

function viewNotice(n) {
  return {
    id: n.id,
    title: n.title,
    body: n.body,
    startAt: n.startAt,
    endAt: n.endAt,
    popup: n.popup,
    status: noticeStatus(n),
    attachments: n.attachments.map(viewFile).filter(Boolean),
    createdAt: n.createdAt,
    updatedAt: n.updatedAt,
  };
}

function isPublicFile(id) {
  for (const g of db.guides) {
    const cur = currentVersion(g);
    if (cur && versionFileIds(cur).includes(id)) return true;
  }
  return db.notices.some((n) => noticeStatus(n) === 'active' && n.attachments.includes(id));
}

const findGuide = (id) => {
  const g = db.guides.find((x) => x.id === id);
  if (!g) throw notFound('가이드를 찾을 수 없습니다.');
  return g;
};

// ---------------------------------------------------------------- 파일
const MIME = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.markdown': 'text/plain; charset=utf-8',
};
// 위 목록의 형식만 브라우저에서 바로 열고, 그 외(HTML, SVG 포함)는 항상 다운로드시킨다.

async function receiveUpload(req, res, query) {
  const name = path.basename(str(query.get('name'), '파일명', { max: 255, required: true }).replace(/[\\/\0]/g, '_'));
  const declared = Number(req.headers['content-length'] || 0);
  if (declared > MAX_UPLOAD) throw new HttpError(413, `파일은 ${MAX_UPLOAD / 1024 / 1024}MB 이하만 가능합니다.`);

  const id = newId();
  const dest = path.join(FILE_DIR, id);
  const hash = crypto.createHash('sha256');
  let size = 0;
  const meter = new Transform({
    transform(chunk, _enc, cb) {
      size += chunk.length;
      if (size > MAX_UPLOAD) return cb(new HttpError(413, `파일은 ${MAX_UPLOAD / 1024 / 1024}MB 이하만 가능합니다.`));
      hash.update(chunk);
      cb(null, chunk);
    },
  });
  try {
    await pipeline(req, meter, fs.createWriteStream(dest));
  } catch (err) {
    fs.rmSync(dest, { force: true });
    throw err;
  }
  if (size === 0) {
    fs.rmSync(dest, { force: true });
    throw bad('빈 파일은 업로드할 수 없습니다.');
  }
  const ext = path.extname(name).toLowerCase();
  db.files[id] = {
    name,
    size,
    mime: MIME[ext] || 'application/octet-stream',
    sha256: hash.digest('hex'),
    createdAt: nowIso(),
  };
  saveDb();
  sendJson(res, 201, viewFile(id));
}

function sendFile(req, res, id, query) {
  const f = db.files[id];
  if (!f || !/^[0-9a-f]{16}$/.test(id)) throw notFound('파일을 찾을 수 없습니다.');
  if (!isAdmin(req) && !isPublicFile(id)) throw notFound('파일을 찾을 수 없습니다.');
  const full = path.join(FILE_DIR, id);
  if (!fs.existsSync(full)) throw notFound('파일을 찾을 수 없습니다.');
  const inline = f.mime !== 'application/octet-stream' && query.get('download') !== '1';
  const fallback = f.name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  res.writeHead(200, {
    'Content-Type': f.mime,
    'Content-Length': f.size,
    'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(f.name)}`,
    'Cache-Control': 'private, no-cache',
    ETag: `"${f.sha256.slice(0, 32)}"`,
  });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(full).pipe(res);
}

const STATIC_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
};

function sendStatic(req, res, pathname) {
  const rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
  const full = path.resolve(PUBLIC_DIR, rel);
  if (full !== PUBLIC_DIR && !full.startsWith(PUBLIC_DIR + path.sep)) throw notFound();
  if (!fs.existsSync(full) || !fs.statSync(full).isFile()) throw notFound();
  const type = STATIC_MIME[path.extname(full).toLowerCase()];
  if (!type) throw notFound();
  const buf = fs.readFileSync(full);
  res.writeHead(200, { 'Content-Type': type, 'Content-Length': buf.length, 'Cache-Control': 'no-cache' });
  res.end(req.method === 'HEAD' ? undefined : buf);
}

// ---------------------------------------------------------------- 라우팅
const routes = [];
function route(method, pattern, handler, opts = {}) {
  const keys = [];
  const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_m, k) => (keys.push(k), '([^/]+)')) + '$');
  routes.push({ method, re, keys, handler, admin: pattern.startsWith('/api/admin/') && !opts.open });
}

// --- 공개 API
route('GET', '/healthz', (_req, res) => sendJson(res, 200, { ok: true }));

route('GET', '/api/bootstrap', (req, res) => {
  const admin = isAdmin(req);
  sendJson(res, 200, {
    admin,
    guides: db.guides.filter((g) => admin || currentVersion(g)).map((g) => viewGuide(g, admin)),
    links: db.links,
    notices: db.notices
      .filter((n) => admin || noticeStatus(n) === 'active')
      .map(viewNotice)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    maxUploadMb: MAX_UPLOAD / 1024 / 1024,
  });
});

route('GET', '/files/:id', (req, res, p, query) => sendFile(req, res, p.id, query));

// --- 로그인
route(
  'POST',
  '/api/admin/login',
  async (req, res) => {
    const body = await readJson(req);
    if (!passwordMatches(body.password || '')) {
      await new Promise((r) => setTimeout(r, 800)); // 무차별 대입 지연
      throw new HttpError(401, '비밀번호가 올바르지 않습니다.');
    }
    const token = crypto.randomBytes(32).toString('hex');
    sessions.set(token, Date.now() + SESSION_TTL_MS);
    res.setHeader('Set-Cookie', `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_TTL_MS / 1000}`);
    sendJson(res, 200, { ok: true });
  },
  { open: true }
);

route(
  'POST',
  '/api/admin/logout',
  (req, res) => {
    sessions.delete(getCookie(req, COOKIE));
    res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`);
    sendJson(res, 200, { ok: true });
  },
  { open: true }
);

// --- 업로드 (본문 = 파일 원본 바이트, 파일명은 ?name=)
route('POST', '/api/admin/uploads', (req, res, _p, query) => receiveUpload(req, res, query));

// --- 가이드
function guideFields(body) {
  const category = str(body.category, '구분', { required: true });
  if (!CATEGORIES.includes(category)) throw bad('구분 값이 올바르지 않습니다.');
  return {
    title: str(body.title, '제목', { max: 100, required: true }),
    category,
    description: str(body.description, '설명', { max: 500 }),
  };
}

route('POST', '/api/admin/guides', async (req, res) => {
  const g = {
    id: newId(),
    ...guideFields(await readJson(req)),
    currentVersionId: null,
    versions: [],
    history: [],
    createdAt: nowIso(),
    updatedAt: nowIso(),
  };
  db.guides.push(g);
  saveDb();
  sendJson(res, 201, viewGuide(g, true));
});

route('PUT', '/api/admin/guides/:id', async (req, res, p) => {
  const g = findGuide(p.id);
  Object.assign(g, guideFields(await readJson(req)));
  saveDb();
  sendJson(res, 200, viewGuide(g, true));
});

route('DELETE', '/api/admin/guides/:id', (_req, res, p) => {
  const g = findGuide(p.id);
  db.guides = db.guides.filter((x) => x !== g);
  for (const v of g.versions) versionFileIds(v).forEach(removeFile);
  saveDb();
  sendJson(res, 200, { ok: true });
});

route('GET', '/api/admin/guides/:id/versions', (_req, res, p) => {
  const g = findGuide(p.id);
  sendJson(res, 200, {
    currentVersionId: g.currentVersionId,
    versions: g.versions.map(viewVersion).reverse(),
    history: g.history.slice().reverse(),
  });
});

// 새 버전 게시: 게시 즉시 현재 버전이 되고 이전 버전은 일반 화면에서 사라진다
route('POST', '/api/admin/guides/:id/versions', async (req, res, p) => {
  const g = findGuide(p.id);
  const body = await readJson(req);
  const version = str(body.version, '버전', { max: 30, required: true });
  if (g.versions.some((v) => v.version.toLowerCase() === version.toLowerCase())) {
    throw new HttpError(409, `이미 등록된 버전입니다: ${version}`);
  }
  const v = {
    id: newId(),
    version,
    type: body.type === 'url' ? 'url' : 'file',
    fileId: null,
    url: null,
    attachments: attachmentIds(body.attachments, [], MAX_ATTACHMENTS),
    note: str(body.note, '변경 내용', { max: 1000 }),
    author: str(body.author, '작성자', { max: 50 }),
    createdAt: nowIso(),
  };
  if (v.type === 'url') {
    v.url = httpUrl(body.url, '링크 주소');
  } else {
    if (typeof body.fileId !== 'string' || !db.files[body.fileId]) throw bad('업로드된 파일을 찾을 수 없습니다.');
    if (referencedFileIds().has(body.fileId) || v.attachments.includes(body.fileId)) throw bad('이미 사용 중인 파일입니다.');
    v.fileId = body.fileId;
  }
  const prev = currentVersion(g);
  g.versions.push(v);
  g.currentVersionId = v.id;
  g.updatedAt = v.createdAt;
  g.history.push({ at: v.createdAt, action: 'publish', version, from: prev ? prev.version : null, author: v.author });
  saveDb();
  sendJson(res, 201, { guide: viewGuide(g, true), version: viewVersion(v), previous: prev ? prev.version : null });
});

// 버전 수정: 버전명·변경 내용·작성자·붙임 파일(추가/제거), 링크형이면 주소.
// 본문 파일 자체는 바꿀 수 없다 (내용이 바뀌면 새 버전으로 올린다).
route('PUT', '/api/admin/guides/:id/versions/:vid', async (req, res, p) => {
  const g = findGuide(p.id);
  const v = g.versions.find((x) => x.id === p.vid);
  if (!v) throw notFound('버전을 찾을 수 없습니다.');
  const body = await readJson(req);
  const version = str(body.version, '버전', { max: 30, required: true });
  if (g.versions.some((x) => x !== v && x.version.toLowerCase() === version.toLowerCase())) {
    throw new HttpError(409, `이미 등록된 버전입니다: ${version}`);
  }
  const attachments = attachmentIds(body.attachments, v.attachments, MAX_ATTACHMENTS);
  const note = str(body.note, '변경 내용', { max: 1000 });
  const author = str(body.author, '작성자', { max: 50 });
  const url = v.type === 'url' ? httpUrl(body.url, '링크 주소') : null;
  const removed = v.attachments.filter((id) => !attachments.includes(id));
  Object.assign(v, { version, note, author, url, attachments });
  removed.forEach(removeFile);
  if (v.id === g.currentVersionId) g.updatedAt = nowIso();
  saveDb();
  sendJson(res, 200, { guide: viewGuide(g, true), version: viewVersion(v) });
});

// 버전 삭제: 현재 버전을 지우면 남은 버전 중 가장 최근에 올린 것이 현재 버전이 된다
route('DELETE', '/api/admin/guides/:id/versions/:vid', (_req, res, p) => {
  const g = findGuide(p.id);
  const v = g.versions.find((x) => x.id === p.vid);
  if (!v) throw notFound('버전을 찾을 수 없습니다.');
  g.versions = g.versions.filter((x) => x !== v);
  versionFileIds(v).forEach(removeFile);
  const entry = { at: nowIso(), action: 'delete', version: v.version, from: null, author: '' };
  if (g.currentVersionId === v.id) {
    const next = g.versions[g.versions.length - 1] || null;
    g.currentVersionId = next ? next.id : null;
    g.updatedAt = entry.at;
    entry.from = next ? next.version : null; // 삭제 후 현재 버전
  }
  g.history.push(entry);
  saveDb();
  sendJson(res, 200, { guide: viewGuide(g, true) });
});

// 원복: 과거 버전을 다시 현재 버전으로 지정
route('POST', '/api/admin/guides/:id/rollback', async (req, res, p) => {
  const g = findGuide(p.id);
  const body = await readJson(req);
  const target = g.versions.find((v) => v.id === body.versionId);
  if (!target) throw notFound('버전을 찾을 수 없습니다.');
  if (target.id === g.currentVersionId) throw bad('이미 현재 버전입니다.');
  const prev = currentVersion(g);
  g.currentVersionId = target.id;
  g.updatedAt = nowIso();
  g.history.push({
    at: g.updatedAt,
    action: 'rollback',
    version: target.version,
    from: prev ? prev.version : null,
    author: str(body.author, '작업자', { max: 50 }),
  });
  saveDb();
  sendJson(res, 200, { guide: viewGuide(g, true) });
});

// --- 관련 사이트 링크
async function linkFields(req) {
  const body = await readJson(req);
  return {
    title: str(body.title, '사이트 이름', { max: 100, required: true }),
    url: httpUrl(body.url, '주소'),
    description: str(body.description, '설명', { max: 300 }),
  };
}

route('POST', '/api/admin/links', async (req, res) => {
  const link = { id: newId(), ...(await linkFields(req)) };
  db.links.push(link);
  saveDb();
  sendJson(res, 201, link);
});

route('PUT', '/api/admin/links/:id', async (req, res, p) => {
  const link = db.links.find((x) => x.id === p.id);
  if (!link) throw notFound();
  Object.assign(link, await linkFields(req));
  saveDb();
  sendJson(res, 200, link);
});

route('DELETE', '/api/admin/links/:id', (_req, res, p) => {
  db.links = db.links.filter((x) => x.id !== p.id);
  saveDb();
  sendJson(res, 200, { ok: true });
});

// --- 공지
async function noticeFields(req, existing) {
  const body = await readJson(req);
  const startAt = isoOrNull(body.startAt, '게시 시작일');
  const endAt = isoOrNull(body.endAt, '게시 종료일');
  if (startAt && endAt && startAt > endAt) throw bad('게시 종료일이 시작일보다 빠릅니다.');
  const attachments = attachmentIds(body.attachments, existing ? existing.attachments : [], 10);
  return {
    title: str(body.title, '제목', { max: 100, required: true }),
    body: str(body.body, '내용', { max: 10000 }),
    startAt,
    endAt,
    popup: body.popup !== false,
    attachments,
  };
}

route('POST', '/api/admin/notices', async (req, res) => {
  const n = { id: newId(), ...(await noticeFields(req, null)), createdAt: nowIso(), updatedAt: nowIso() };
  db.notices.push(n);
  saveDb();
  sendJson(res, 201, viewNotice(n));
});

route('PUT', '/api/admin/notices/:id', async (req, res, p) => {
  const n = db.notices.find((x) => x.id === p.id);
  if (!n) throw notFound();
  const before = n.attachments;
  Object.assign(n, await noticeFields(req, n), { updatedAt: nowIso() });
  for (const id of before) if (!n.attachments.includes(id)) removeFile(id);
  saveDb();
  sendJson(res, 200, viewNotice(n));
});

route('DELETE', '/api/admin/notices/:id', (_req, res, p) => {
  const n = db.notices.find((x) => x.id === p.id);
  if (!n) throw notFound();
  db.notices = db.notices.filter((x) => x !== n);
  n.attachments.forEach(removeFile);
  saveDb();
  sendJson(res, 200, { ok: true });
});

// ---------------------------------------------------------------- 서버
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'Content-Security-Policy':
    "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'self'; form-action 'self'",
};

async function handle(req, res) {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
  const url = new URL(req.url, 'http://localhost');
  const method = req.method === 'HEAD' ? 'GET' : req.method;
  for (const r of routes) {
    if (r.method !== method) continue;
    const m = r.re.exec(url.pathname);
    if (!m) continue;
    if (r.admin && !isAdmin(req)) throw new HttpError(401, '관리자 로그인이 필요합니다.');
    const params = {};
    r.keys.forEach((k, i) => (params[k] = decodeURIComponent(m[i + 1])));
    return r.handler(req, res, params, url.searchParams);
  }
  if (url.pathname.startsWith('/api/')) throw notFound();
  if (method !== 'GET') throw new HttpError(405, '허용되지 않는 요청입니다.');
  return sendStatic(req, res, url.pathname);
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((err) => {
    const status = err.status || 500;
    if (status === 500) console.error(err);
    if (res.headersSent) return res.destroy();
    // 업로드 도중 거절한 경우 남은 본문을 받지 않도록 연결을 닫는다
    if (!req.complete) res.setHeader('Connection', 'close');
    sendJson(res, status, { error: status === 500 ? '서버 오류가 발생했습니다.' : err.message });
  });
});

server.listen(PORT, () => {
  console.log(`Agentic OCR 가이드 센터 실행 중: http://0.0.0.0:${PORT}  (데이터: ${DATA_DIR})`);
});

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
