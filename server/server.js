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
const { Transform, Readable } = require('node:stream');
const { crc32 } = require('node:zlib');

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

// ---------------------------------------------------------------- 저장소
try {
  fs.mkdirSync(FILE_DIR, { recursive: true });
  const probe = path.join(DATA_DIR, `.write-test-${process.pid}`);
  fs.writeFileSync(probe, '');
  fs.rmSync(probe, { force: true });
} catch (err) {
  console.error(`[오류] 데이터 폴더에 쓸 수 없습니다: ${DATA_DIR} (${err.code || err.message})`);
  console.error('       NFS/볼륨의 소유자·권한이 실행 사용자(컨테이너 기본 UID 1000)와 맞는지 확인하세요.');
  process.exit(1);
}

let db = { guides: [], links: [], notices: [], files: {} };
if (fs.existsSync(DB_PATH)) {
  db = Object.assign(db, JSON.parse(fs.readFileSync(DB_PATH, 'utf8')));
}
// 설정값 표: 처음 한 번만 기본 표를 만들어 둔다 (모두 지우면 다시 만들지 않는다)
// id 고정: 첫 저장 전에 서버가 재시작돼도 작성 중이던 표를 저장할 수 있게 한다
if (!db.sheets) db.sheets = [{ id: '0000000000000001', title: '서비스 설정', public: false, columns: ['서비스명', 'FOS 이미지 경로', '결과파일 경로', '서비스코드'], rows: [], rev: 1, updatedAt: new Date().toISOString() }];
// 붙임 파일 기능이 없던 때 저장된 버전 보정
for (const g of db.guides) for (const v of g.versions) v.attachments = v.attachments || [];

let savedDb = JSON.stringify(db); // 디스크에 마지막으로 저장된 상태
let trash = []; // 저장에 성공한 뒤 지울 파일 id

// 저장에 실패하면 메모리도 마지막 저장 상태로 되돌린다 (화면과 디스크가 어긋나지 않도록).
// 이때 db 객체가 통째로 바뀌므로, 핸들러는 요청 본문을 다 읽은(await) 뒤에 db 를 조회해야 한다.
function saveDb() {
  const text = JSON.stringify(db, null, 2);
  const tmp = DB_PATH + '.tmp';
  try {
    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeFileSync(fd, text);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, DB_PATH);
  } catch (err) {
    db = JSON.parse(savedDb);
    trash = [];
    throw storageError(err);
  }
  savedDb = text;
  for (const id of trash.splice(0)) removeQuietly(path.join(FILE_DIR, id));
}

function removeQuietly(file) {
  try {
    fs.rmSync(file, { force: true });
  } catch (err) {
    console.error('[경고] 파일을 지우지 못했습니다:', file, err.code || err.message);
  }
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
  trash.push(id); // 실제 삭제는 saveDb 성공 후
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
  if (!changed) return;
  try {
    saveDb();
  } catch {} // 원인은 storageError 가 기록한다. 다음 주기에 다시 시도
}
setInterval(cleanupOrphans, 6 * 60 * 60 * 1000).unref();

// ---------------------------------------------------------------- 유틸
class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
// 저장소(NFS 등) 오류: 원인은 로그에 남기고 사용자에게는 다시 시도하도록 안내
function storageError(err) {
  console.error('[오류] 저장소 접근 실패:', err);
  if (err.code === 'ENOSPC' || err.code === 'EDQUOT') return new HttpError(507, '저장 공간이 부족해 저장하지 못했습니다. 운영 담당자에게 문의하세요.');
  return new HttpError(503, '저장소에 접근하지 못했습니다. 잠시 후 다시 시도하세요.');
}
const bad = (msg) => new HttpError(400, msg);
const notFound = (msg = '찾을 수 없습니다.') => new HttpError(404, msg);

cleanupOrphans();

function sendJson(res, status, body) {
  const buf = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': buf.length,
    'Cache-Control': 'no-store',
  });
  res.end(buf);
}

function sendErrorPage(res, status, message) {
  const text = message.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
  const buf = Buffer.from(`<!DOCTYPE html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>파일을 열 수 없습니다</title><link rel="stylesheet" href="/style.css"></head>
<body><main class="view"><div class="empty"><strong>${text}</strong><p>가이드가 새 버전으로 바뀌었거나 삭제되었을 수 있습니다.</p><p class="retry"><a class="btn primary" href="/" target="_top">가이드 센터로 가기</a></p></div></main></body></html>`);
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': buf.length, 'Cache-Control': 'no-store' });
  res.end(buf);
}

async function readJson(req, max = 1024 * 1024) {
  if (!/^application\/json/i.test(req.headers['content-type'] || '')) throw bad('JSON 요청이 아닙니다.');
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > max) throw new HttpError(413, '요청이 너무 큽니다.');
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

// 관리자 비밀번호: 기본은 ADMIN_PASSWORD 환경변수. 화면에서 바꾸면 해시를 db.auth 에 저장하고 그쪽을 쓴다.
// 환경변수(Secret) 값을 새로 바꿔 재시작하면 환경변수가 다시 우선한다 = 비밀번호를 잊었을 때의 복구 방법.
const MIN_PASSWORD = 8;
const hashPassword = (pw, salt) => crypto.scryptSync(String(pw), salt, 32).toString('hex');
const sameHash = (a, b) => crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));

function initPassword() {
  if (db.auth && ADMIN_PASSWORD && !sameHash(hashPassword(ADMIN_PASSWORD, db.auth.salt), db.auth.envHash)) {
    delete db.auth;
    try {
      saveDb();
      console.log('[안내] ADMIN_PASSWORD 가 바뀌어, 화면에서 변경했던 비밀번호 대신 새 값을 사용합니다.');
    } catch {
      process.exit(1); // 원인은 storageError 가 기록한다
    }
  }
  if (!db.auth && !ADMIN_PASSWORD) {
    ADMIN_PASSWORD = crypto.randomBytes(9).toString('base64url');
    console.log('[경고] ADMIN_PASSWORD 환경변수가 없어 임시 관리자 비밀번호를 생성했습니다: ' + ADMIN_PASSWORD);
  }
}

function passwordMatches(input) {
  if (db.auth) return sameHash(hashPassword(input, db.auth.salt), db.auth.hash);
  const a = crypto.createHash('sha256').update(String(input)).digest();
  const b = crypto.createHash('sha256').update(ADMIN_PASSWORD).digest();
  return crypto.timingSafeEqual(a, b);
}

// 무차별 대입 방지: 같은 접속지에서 연속 10회 틀리면 5분간 막는다
const MAX_FAILS = 10;
const LOCK_MS = 5 * 60 * 1000;
const loginFails = new Map(); // 접속지 -> { count, until }

async function checkPassword(req, input) {
  const from = req.headers['x-real-ip'] || req.socket.remoteAddress; // X-Real-IP 는 ingress-nginx 가 넣는다
  const now = Date.now();
  for (const [k, f] of loginFails) if (f.until < now) loginFails.delete(k);
  const f = loginFails.get(from) || { count: 0, until: 0 };
  if (f.count >= MAX_FAILS) throw new HttpError(429, `비밀번호를 여러 번 틀려 잠시 막혔습니다. ${Math.ceil((f.until - now) / 60000)}분 뒤에 다시 시도하세요.`);
  if (passwordMatches(input)) {
    loginFails.delete(from);
    return;
  }
  loginFails.set(from, { count: f.count + 1, until: now + LOCK_MS });
  await new Promise((r) => setTimeout(r, 800));
  throw new HttpError(403, '비밀번호가 올바르지 않습니다.');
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
  if (admin) Object.assign(out, { versionCount: g.versions.length, hidden: !!g.hidden });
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
    if (cur && !g.hidden && versionFileIds(cur).includes(id)) return true;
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
  let crc = 0;
  const meter = new Transform({
    transform(chunk, _enc, cb) {
      size += chunk.length;
      if (size > MAX_UPLOAD) return cb(new HttpError(413, `파일은 ${MAX_UPLOAD / 1024 / 1024}MB 이하만 가능합니다.`));
      hash.update(chunk);
      crc = crc32(chunk, crc);
      cb(null, chunk);
    },
  });
  try {
    await pipeline(req, meter, fs.createWriteStream(dest));
  } catch (err) {
    removeQuietly(dest);
    throw err.syscall && err.code !== 'ECONNRESET' ? storageError(err) : err;
  }
  if (size === 0) {
    removeQuietly(dest);
    throw bad('빈 파일은 업로드할 수 없습니다.');
  }
  const ext = path.extname(name).toLowerCase();
  db.files[id] = {
    name,
    size,
    mime: MIME[ext] || 'application/octet-stream',
    sha256: hash.digest('hex'),
    crc,
    createdAt: nowIso(),
  };
  try {
    saveDb();
  } catch (err) {
    removeQuietly(dest);
    throw err;
  }
  sendJson(res, 201, viewFile(id));
}

// Range 헤더 해석. 구간 하나만 지원하고, 그 외 형식은 무시(전체 전송)한다.
// 반환: null = 전체 전송, false = 범위를 벗어남(416)
function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header || '');
  if (!m || (!m[1] && !m[2])) return null;
  let start;
  let end;
  if (!m[1]) {
    if (Number(m[2]) === 0) return false;
    start = Math.max(0, size - Number(m[2]));
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
    if (m[2] && Number(m[2]) < start) return null;
  }
  return start < size ? { start, end } : false;
}

// ---- 내려받는 파일 이름: 여러 가이드를 받아도 구분되도록 제목(과 버전)을 붙인다
// 윈도우에서 쓸 수 없는 문자를 바꾸고 길이를 제한한다
function safeName(name, max = 120) {
  const cleaned = name.replace(/[\\/:*?"<>|\x00-\x1f\x7f]/g, '_').trim();
  const ext = path.extname(cleaned).slice(0, 20);
  const base = [...cleaned.slice(0, cleaned.length - ext.length)].slice(0, max).join('');
  return (base + ext).replace(/[. ]+$/, '') || '파일';
}
// 제목·버전의 점(v1.0)은 확장자가 아니므로 따로 다룬다
const safeLabel = (text) => text.replace(/[\\/:*?"<>|\x00-\x1f\x7f]/g, '_').trim().replace(/[. ]+$/, '') || '가이드';
const versionLabel = (g, v) => safeLabel(`${g.title}_${v.version}`);
const bodyName = (g, v) => versionLabel(g, v) + path.extname(db.files[v.fileId].name);

function downloadName(id) {
  const original = db.files[id].name;
  for (const g of db.guides) {
    for (const v of g.versions) {
      if (v.fileId === id) return bodyName(g, v);
      if (v.attachments.includes(id)) return `${versionLabel(g, v)}_붙임_${safeName(original, 80)}`;
    }
  }
  const n = db.notices.find((x) => x.attachments.includes(id));
  return n ? `${safeLabel(n.title)}_${safeName(original, 80)}` : original;
}

function disposition(kind, name) {
  const fallback = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `${kind}; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

// ---- 본문 + 붙임 파일을 ZIP 하나로 전송
// PDF·엑셀 등은 이미 압축된 형식이라 재압축하지 않고 담는다(STORE). 전체 크기를 미리 알 수 있어 진행률도 표시된다.
const ZIP_LIMIT = 0xffffffff; // ZIP64 를 쓰지 않는 형식의 한계 (4GB)

async function fileCrc(id) {
  const f = db.files[id];
  if (typeof f.crc === 'number') return f.crc;
  // crc 를 기록하지 않던 때 올린 파일: 한 번 계산해 두면 다음 저장 때 함께 기록된다
  let crc = 0;
  for await (const chunk of fs.createReadStream(path.join(FILE_DIR, id))) crc = crc32(chunk, crc);
  f.crc = crc;
  return crc;
}

function zipHeaders(e) {
  const name = Buffer.from(e.name, 'utf8');
  const d = new Date(e.createdAt);
  const common = Buffer.alloc(26); // 로컬 헤더와 중앙 디렉터리가 함께 쓰는 부분
  common.writeUInt16LE(20, 0); // 필요 버전
  common.writeUInt16LE(0x0800, 2); // 파일명 UTF-8
  common.writeUInt16LE(0, 4); // STORE
  common.writeUInt16LE((d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1), 6);
  common.writeUInt16LE(((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(), 8);
  common.writeUInt32LE(e.crc, 10);
  common.writeUInt32LE(e.size, 14);
  common.writeUInt32LE(e.size, 18);
  common.writeUInt16LE(name.length, 22);
  const local = Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), common, name]);
  const tail = Buffer.alloc(14); // 주석 길이, 디스크 번호, 속성 = 0
  tail.writeUInt32LE(e.offset, 10);
  const central = Buffer.concat([Buffer.from('PK\x01\x02', 'latin1'), Buffer.from([20, 0]), common, tail, name]);
  return { local, central };
}

async function sendVersionZip(req, res, g, v) {
  const root = versionLabel(g, v);
  const entries = [];
  if (v.fileId) entries.push({ id: v.fileId, name: `${root}/${bodyName(g, v)}` });
  const used = new Set();
  for (const id of v.attachments) {
    const name = safeName(db.files[id].name);
    const ext = path.extname(name);
    let unique = name;
    for (let i = 2; used.has(unique.toLowerCase()); i++) unique = `${name.slice(0, name.length - ext.length)} (${i})${ext}`;
    used.add(unique.toLowerCase());
    entries.push({ id, name: `${root}/붙임/${unique}` });
  }
  if (!entries.length) throw notFound('내려받을 파일이 없습니다.');

  let offset = 0;
  try {
    for (const e of entries) {
      e.createdAt = db.files[e.id].createdAt;
      e.size = (await fs.promises.stat(path.join(FILE_DIR, e.id))).size;
      e.crc = await fileCrc(e.id);
      e.offset = offset;
      if (offset + e.size > ZIP_LIMIT - 1024 * 1024) throw new HttpError(413, '전체 크기가 4GB를 넘어 한 번에 받을 수 없습니다. 파일을 하나씩 내려받으세요.');
      Object.assign(e, zipHeaders(e));
      offset += e.local.length + e.size;
    }
  } catch (err) {
    if (err instanceof HttpError) throw err;
    if (err.code === 'ENOENT') throw notFound('파일을 찾을 수 없습니다.');
    if (err.syscall) throw storageError(err);
    throw notFound('그 사이 파일이 바뀌었습니다. 새로고침한 뒤 다시 시도하세요.');
  }
  const directory = Buffer.concat(entries.map((e) => e.central));
  const end = Buffer.alloc(22);
  end.write('PK\x05\x06', 0, 'latin1');
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);

  res.writeHead(200, {
    'Content-Type': 'application/zip',
    'Content-Length': offset + directory.length + end.length,
    'Content-Disposition': disposition('attachment', root + '.zip'),
    'Cache-Control': 'private, no-store',
  });
  if (req.method === 'HEAD') return res.end();
  async function* body() {
    for (const e of entries) {
      yield e.local;
      if (e.size) yield* fs.createReadStream(path.join(FILE_DIR, e.id));
    }
    yield directory;
    yield end;
  }
  try {
    await pipeline(Readable.from(body(), { objectMode: false }), res);
  } catch (err) {
    if (err.code !== 'ERR_STREAM_PREMATURE_CLOSE' && err.code !== 'ECONNRESET' && err.code !== 'EPIPE') console.error('[오류] ZIP 전송 실패:', g.id, err);
    res.destroy();
  }
}

async function sendFile(req, res, id, query) {
  const f = db.files[id];
  if (!f || !/^[0-9a-f]{16}$/.test(id)) throw notFound('파일을 찾을 수 없습니다.');
  if (!isAdmin(req) && !isPublicFile(id)) throw notFound('파일을 찾을 수 없습니다.');
  const full = path.join(FILE_DIR, id);
  const inline = f.mime !== 'application/octet-stream' && query.get('download') !== '1';
  const etag = `"${f.sha256.slice(0, 32)}"`;
  const headers = {
    'Content-Type': f.mime,
    'Content-Disposition': disposition(inline ? 'inline' : 'attachment', downloadName(id)),
    'Cache-Control': 'private, no-cache',
    'Accept-Ranges': 'bytes',
    ETag: etag,
  };
  // 이미 받은 파일이면 본문을 다시 보내지 않는다
  const known = (req.headers['if-none-match'] || '').split(',').map((x) => x.trim().replace(/^W\//, ''));
  if (known.includes(etag)) {
    res.writeHead(304, headers);
    return res.end();
  }

  let file;
  let size;
  try {
    file = await fs.promises.open(full, 'r');
    size = (await file.stat()).size;
  } catch (err) {
    if (file) await file.close().catch(() => {});
    if (err.code === 'ENOENT') throw notFound('파일을 찾을 수 없습니다.');
    throw storageError(err);
  }
  const ifRange = req.headers['if-range'];
  const range = !ifRange || ifRange === etag ? parseRange(req.headers.range, size) : null;
  if (range === false) {
    await file.close();
    res.writeHead(416, { 'Content-Range': `bytes */${size}` });
    return res.end();
  }
  const { start, end } = range || { start: 0, end: size - 1 };
  headers['Content-Length'] = end - start + 1;
  if (range) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
  res.writeHead(range ? 206 : 200, headers);
  if (req.method === 'HEAD' || size === 0) {
    await file.close();
    return res.end();
  }
  try {
    // pipeline 은 읽기 오류·중간에 끊긴 접속 모두에서 파일을 닫아 준다
    await pipeline(file.createReadStream({ start, end }), res);
  } catch (err) {
    if (err.code !== 'ERR_STREAM_PREMATURE_CLOSE' && err.code !== 'ECONNRESET' && err.code !== 'EPIPE') console.error('[오류] 파일 전송 실패:', id, err);
    res.destroy();
  }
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

function decodePath(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw bad('주소 형식이 올바르지 않습니다.');
  }
}

function sendStatic(req, res, pathname) {
  const rel = pathname === '/' ? 'index.html' : decodePath(pathname).replace(/^\/+/, '');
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
    guides: db.guides.filter((g) => admin || (currentVersion(g) && !g.hidden)).map((g) => viewGuide(g, admin)),
    links: db.links,
    sheets: db.sheets.filter((s) => admin || s.public),
    notices: db.notices
      .filter((n) => admin || noticeStatus(n) === 'active')
      .map(viewNotice)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    maxUploadMb: MAX_UPLOAD / 1024 / 1024,
  });
});

// 본문+붙임 한 번에 받기. 일반 사용자는 공개된 현재 버전만 받을 수 있다
route('GET', '/files/zip/:gid/:vid', (req, res, p) => {
  const g = findGuide(p.gid);
  const v = g.versions.find((x) => x.id === p.vid);
  if (!v || (!isAdmin(req) && (g.hidden || v.id !== g.currentVersionId))) throw notFound('버전을 찾을 수 없습니다.');
  return sendVersionZip(req, res, g, v);
});

route('GET', '/files/:id', (req, res, p, query) => sendFile(req, res, p.id, query));

// --- 로그인
route(
  'POST',
  '/api/admin/login',
  async (req, res) => {
    const body = await readJson(req);
    await checkPassword(req, body.password || '');
    const token = crypto.randomBytes(32).toString('hex');
    // TLS 를 앞단(Ingress)에서 끝낸 경우에도 HTTPS 접속이면 쿠키를 HTTPS 로만 보내게 한다
    const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
    sessions.set(token, Date.now() + SESSION_TTL_MS);
    res.setHeader('Set-Cookie', `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_TTL_MS / 1000}${secure}`);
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

// 비밀번호 변경: 지금 쓰는 로그인만 남기고 다른 로그인은 모두 해제한다
route('PUT', '/api/admin/password', async (req, res) => {
  const body = await readJson(req);
  const next = typeof body.next === 'string' ? body.next : '';
  if (next.length < MIN_PASSWORD || next.length > 200) throw bad(`새 비밀번호는 ${MIN_PASSWORD}자 이상이어야 합니다.`);
  await checkPassword(req, body.current || '');
  const salt = crypto.randomBytes(16).toString('hex');
  // envHash: 이후 환경변수 값이 바뀌었는지 알아보기 위한 값
  db.auth = { salt, hash: hashPassword(next, salt), envHash: hashPassword(ADMIN_PASSWORD, salt), changedAt: nowIso() };
  saveDb();
  const mine = getCookie(req, COOKIE);
  for (const token of sessions.keys()) if (token !== mine) sessions.delete(token);
  sendJson(res, 200, { ok: true });
});

// 표시 순서 변경: 전체 id 를 원하는 순서로 보낸다
route('PUT', '/api/admin/order', async (req, res) => {
  const body = await readJson(req);
  if (!['guides', 'links', 'sheets'].includes(body.kind)) throw bad('순서를 바꿀 수 없는 항목입니다.');
  const list = db[body.kind];
  const ids = Array.isArray(body.ids) ? body.ids : [];
  const sorted = ids.map((id) => list.find((x) => x.id === id));
  if (ids.length !== list.length || new Set(ids).size !== ids.length || sorted.includes(undefined)) throw new HttpError(409, '그 사이 목록이 바뀌었습니다. 새로고침한 뒤 다시 시도하세요.');
  db[body.kind] = sorted;
  saveDb();
  sendJson(res, 200, { ok: true });
});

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
    hidden: body.hidden === true, // 비공개: 관리자에게만 보인다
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
  const body = await readJson(req);
  const g = findGuide(p.id);
  Object.assign(g, guideFields(body));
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
  const body = await readJson(req);
  const g = findGuide(p.id);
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

// 버전 수정: 버전명·변경 내용·작성자·붙임 파일·본문(파일 교체, 파일 <-> 링크 전환).
// 본문 파일을 바꾸지 않으려면 fileId 를 보내지 않는다. 교체된 이전 파일은 삭제된다.
route('PUT', '/api/admin/guides/:id/versions/:vid', async (req, res, p) => {
  const body = await readJson(req);
  const g = findGuide(p.id);
  const v = g.versions.find((x) => x.id === p.vid);
  if (!v) throw notFound('버전을 찾을 수 없습니다.');
  const version = str(body.version, '버전', { max: 30, required: true });
  if (g.versions.some((x) => x !== v && x.version.toLowerCase() === version.toLowerCase())) {
    throw new HttpError(409, `이미 등록된 버전입니다: ${version}`);
  }
  const attachments = attachmentIds(body.attachments, v.attachments, MAX_ATTACHMENTS);
  const note = str(body.note, '변경 내용', { max: 1000 });
  const author = str(body.author, '작성자', { max: 50 });
  const type = body.type === 'url' || body.type === 'file' ? body.type : v.type;
  const url = type === 'url' ? httpUrl(body.url, '링크 주소') : null;
  let fileId = type === 'file' ? v.fileId : null;
  if (type === 'file' && body.fileId && body.fileId !== v.fileId) {
    if (typeof body.fileId !== 'string' || !db.files[body.fileId]) throw bad('업로드된 파일을 찾을 수 없습니다.');
    if (referencedFileIds().has(body.fileId) || attachments.includes(body.fileId)) throw bad('이미 사용 중인 파일입니다.');
    fileId = body.fileId;
  }
  if (type === 'file' && !fileId) throw bad('본문 파일을 선택하세요.');
  const before = versionFileIds(v);
  if (type !== v.type || fileId !== v.fileId || url !== v.url) g.history.push({ at: nowIso(), action: 'replace', version, from: null, author });
  Object.assign(v, { version, note, author, type, fileId, url, attachments });
  const removed = before.filter((id) => !versionFileIds(v).includes(id));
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

// 되돌리기: 과거 버전을 다시 현재 버전으로 지정
route('POST', '/api/admin/guides/:id/rollback', async (req, res, p) => {
  const body = await readJson(req);
  const author = str(body.author, '작업자', { max: 50 });
  const g = findGuide(p.id);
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
    author,
  });
  saveDb();
  sendJson(res, 200, { guide: viewGuide(g, true) });
});

// --- 관련 사이트 링크
function linkFields(body) {
  return {
    title: str(body.title, '사이트 이름', { max: 100, required: true }),
    url: httpUrl(body.url, '주소'),
    description: str(body.description, '설명', { max: 300 }),
  };
}

route('POST', '/api/admin/links', async (req, res) => {
  const link = { id: newId(), ...linkFields(await readJson(req)) };
  db.links.push(link);
  saveDb();
  sendJson(res, 201, link);
});

route('PUT', '/api/admin/links/:id', async (req, res, p) => {
  const body = await readJson(req);
  const link = db.links.find((x) => x.id === p.id);
  if (!link) throw notFound();
  Object.assign(link, linkFields(body));
  saveDb();
  sendJson(res, 200, link);
});

route('DELETE', '/api/admin/links/:id', (_req, res, p) => {
  db.links = db.links.filter((x) => x.id !== p.id);
  saveDb();
  sendJson(res, 200, { ok: true });
});

// --- 설정값 표 (탭마다 표 하나. 열 이름은 columns, 값은 열 순서대로 rows 에 담는다)
const MAX_SHEETS = 50;
const MAX_COLUMNS = 30;
const MAX_ROWS = 1000;

const findSheet = (id) => {
  const s = db.sheets.find((x) => x.id === id);
  if (!s) throw notFound('설정값 탭을 찾을 수 없습니다.');
  return s;
};

function sheetFields(body, own) {
  const title = str(body.title, '탭 이름', { max: 50, required: true });
  if (db.sheets.some((s) => s !== own && s.title.toLowerCase() === title.toLowerCase())) throw new HttpError(409, `같은 이름의 탭이 있습니다: ${title}`);
  return { title, public: body.public === true };
}

function sheetTable(body) {
  if (!Array.isArray(body.columns) || !Array.isArray(body.rows)) throw bad('표 형식이 올바르지 않습니다.');
  if (!body.columns.length) throw bad('열은 1개 이상 있어야 합니다.');
  if (body.columns.length > MAX_COLUMNS) throw bad(`열은 ${MAX_COLUMNS}개까지 만들 수 있습니다.`);
  const columns = body.columns.map((c, i) => str(c, `${i + 1}번째 열 이름`, { max: 50, required: true }));
  const names = columns.map((c) => c.toLowerCase());
  const dup = columns.find((_c, i) => names.indexOf(names[i]) !== i);
  if (dup) throw bad(`열 이름이 겹칩니다: ${dup}`);
  const rows = body.rows
    .map((r, i) => {
      if (!Array.isArray(r) || r.length !== columns.length) throw bad('표 형식이 올바르지 않습니다.');
      return r.map((v, j) => str(v, `${i + 1}번째 행의 ${columns[j]}`, { max: 2000 }));
    })
    .filter((r) => r.some(Boolean)); // 빈 행은 저장하지 않는다
  if (rows.length > MAX_ROWS) throw bad(`행은 ${MAX_ROWS}개까지 저장할 수 있습니다.`);
  return { columns, rows };
}

route('POST', '/api/admin/sheets', async (req, res) => {
  const body = await readJson(req);
  if (db.sheets.length >= MAX_SHEETS) throw bad(`탭은 ${MAX_SHEETS}개까지 만들 수 있습니다.`);
  const s = { id: newId(), ...sheetFields(body, null), ...sheetTable({ columns: body.columns, rows: [] }), rev: 1, updatedAt: nowIso() };
  db.sheets.push(s);
  saveDb();
  sendJson(res, 201, s);
});

route('PUT', '/api/admin/sheets/:id', async (req, res, p) => {
  const body = await readJson(req);
  const s = findSheet(p.id);
  Object.assign(s, sheetFields(body, s));
  saveDb();
  sendJson(res, 200, s);
});

// 표 전체를 한 번에 저장한다. rev 로 다른 관리자가 먼저 고쳤는지 확인해 덮어쓰기를 막는다.
route('PUT', '/api/admin/sheets/:id/table', async (req, res, p) => {
  const body = await readJson(req, 8 * 1024 * 1024);
  const s = findSheet(p.id);
  if (body.rev !== s.rev) throw new HttpError(409, '그 사이 다른 관리자가 이 표를 수정했습니다. 새로고침해서 최신 내용을 확인한 뒤 다시 수정하세요.');
  Object.assign(s, sheetTable(body), { rev: s.rev + 1, updatedAt: nowIso() });
  saveDb();
  sendJson(res, 200, s);
});

route('DELETE', '/api/admin/sheets/:id', (_req, res, p) => {
  const s = findSheet(p.id);
  db.sheets = db.sheets.filter((x) => x !== s);
  saveDb();
  sendJson(res, 200, { ok: true });
});

// --- 공지
function noticeFields(body, existing) {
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
  const n = { id: newId(), ...noticeFields(await readJson(req), null), createdAt: nowIso(), updatedAt: nowIso() };
  db.notices.push(n);
  saveDb();
  sendJson(res, 201, viewNotice(n));
});

route('PUT', '/api/admin/notices/:id', async (req, res, p) => {
  const body = await readJson(req);
  const n = db.notices.find((x) => x.id === p.id);
  if (!n) throw notFound();
  const before = n.attachments;
  Object.assign(n, noticeFields(body, n), { updatedAt: nowIso() });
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
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch {
    throw bad('주소 형식이 올바르지 않습니다.');
  }
  const method = req.method === 'HEAD' ? 'GET' : req.method;
  for (const r of routes) {
    if (r.method !== method) continue;
    const m = r.re.exec(url.pathname);
    if (!m) continue;
    if (r.admin && !isAdmin(req)) throw new HttpError(401, '관리자 로그인이 필요합니다.');
    const params = {};
    r.keys.forEach((k, i) => (params[k] = decodePath(m[i + 1])));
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
    // 파일 링크를 눌렀는데 실패한 경우: 브라우저에 JSON 대신 읽을 수 있는 안내를 보여준다
    if (req.url.startsWith('/files/') && /text\/html/.test(req.headers.accept || '')) return sendErrorPage(res, status, status === 500 ? '서버 오류가 발생했습니다.' : err.message);
    sendJson(res, status, { error: status === 500 ? '서버 오류가 발생했습니다.' : err.message });
  });
});

// 느린 망에서 큰 파일을 올릴 때 Node 기본값(5분)에 끊기지 않도록
server.requestTimeout = 30 * 60 * 1000;

initPassword();
server.listen(PORT, () => {
  console.log(`Agentic OCR 가이드 센터 실행 중: http://0.0.0.0:${PORT}  (데이터: ${DATA_DIR})`);
});

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
