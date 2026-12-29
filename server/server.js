'use strict';
/*
 * Agentic OCR Enterprise 가이드 센터 - 서버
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

// 운영 보호 장치: 삭제 항목 보관, 자동 백업, 작업 기록, 배포 이력
const DAY_MS = 24 * 60 * 60 * 1000;
const KEEP_DELETED_DAYS = 30; // 자동 보관본(14일)보다 길어야 보관본으로 복원할 때 파일이 남아 있다
const KEEP_DAILY = 14;
const KEEP_BEFORE_RESTORE = 5;
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
const META_PATH = path.join(DATA_DIR, 'meta.json');
const STATS_PATH = path.join(DATA_DIR, 'stats.json');
const AUDIT_PATH = path.join(DATA_DIR, 'audit.log');
const AUDIT_OLD_PATH = path.join(DATA_DIR, 'audit.1.log');
const AUDIT_MAX_BYTES = 5 * 1024 * 1024;
const APP_VERSION = require('../package.json').version;
const BUILT_AT = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'build.json'), 'utf8')).builtAt || null; // 이미지를 만들 때 생기는 파일
  } catch {
    return null;
  }
})();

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

const SNAPSHOT_NAME = /^(db|restore)-[\dT-]+\.json$/; // db- = 매일 자동, restore- = 복원 직전
function snapshotNames(kind) {
  try {
    return fs.readdirSync(BACKUP_DIR).filter((n) => SNAPSHOT_NAME.test(n) && n.startsWith(kind + '-')).sort().reverse();
  } catch {
    return [];
  }
}

function writeAtomic(file, text) {
  fs.writeFileSync(file + '.tmp', text, { mode: 0o600 });
  fs.renameSync(file + '.tmp', file);
}

const parseDb = (text) => {
  const data = JSON.parse(text);
  if (!data || !Array.isArray(data.guides) || !data.files) throw new Error('형식이 다릅니다');
  return data;
};

// db.json 이 깨졌으면 원본을 따로 남겨 두고 가장 최근 자동 보관본으로 시작한다
let recoveredFrom = '';
function readDb() {
  const text = fs.readFileSync(DB_PATH, 'utf8');
  try {
    return parseDb(text);
  } catch (err) {
    console.error('[오류] db.json 을 읽을 수 없습니다:', err.message);
  }
  for (const name of snapshotNames('db')) {
    try {
      const old = fs.readFileSync(path.join(BACKUP_DIR, name), 'utf8');
      const data = parseDb(old);
      fs.copyFileSync(DB_PATH, `${DB_PATH}.broken-${Date.now()}`);
      writeAtomic(DB_PATH, old);
      recoveredFrom = name;
      return data;
    } catch (err) {
      console.error(`[경고] 자동 보관본 ${name} 도 사용할 수 없습니다:`, err.message);
    }
  }
  console.error('[오류] 사용할 수 있는 자동 보관본이 없어 시작하지 못했습니다. 데이터 폴더의 db.json 을 확인하세요.');
  process.exit(1);
}

let db = { guides: [], links: [], notices: [], files: {}, deleted: [] };
if (fs.existsSync(DB_PATH)) db = Object.assign(db, readDb());
// 설정값 표: 처음 한 번만 기본 표를 만들어 둔다 (모두 지우면 다시 만들지 않는다)
// id 고정: 첫 저장 전에 서버가 재시작돼도 작성 중이던 표를 저장할 수 있게 한다
if (!db.sheets) db.sheets = [{ id: '0000000000000001', title: '서비스 설정', public: false, columns: ['서비스명', 'FOS 이미지 경로', '결과파일 경로', '서비스코드'], rows: [], rev: 1, updatedAt: new Date().toISOString() }];
// 붙임 파일 기능이 없던 때 저장된 버전 보정
for (const g of db.guides) for (const v of g.versions) v.attachments = v.attachments || [];

// 화면 맨 아래에 표시하는 담당자
if (!db.contacts) db.contacts = { rev: 1, items: [] };
// 동시 수정 확인(rev)이 없던 때 저장된 항목 보정
const editable = (kind, item) => (kind === 'guide' ? [item, ...item.versions] : ['notice', 'link', 'version'].includes(kind) ? [item] : []);
for (const x of [
  ...db.guides.flatMap((g) => editable('guide', g)),
  ...db.notices,
  ...db.links,
  ...db.deleted.flatMap((t) => editable(t.kind, t.item)),
]) x.rev = x.rev || 1;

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
  for (const t of db.deleted) deletedFileIds(t).forEach((id) => ids.add(id));
  return ids;
}

// 한 버전에 딸린 파일 전부 (본문 파일 + 붙임 파일)
const versionFileIds = (v) => (v.fileId ? [v.fileId, ...v.attachments] : [...v.attachments]);

function removeFile(id) {
  delete db.files[id];
  trash.push(id); // 실제 삭제는 saveDb 성공 후
}

// 교체·제거한 파일: 자동 보관본으로 되돌릴 수 있도록 얼마간 남겨 둔다 (사용자에게는 바로 보이지 않는다)
const keepUntil = () => new Date(Date.now() + KEEP_DELETED_DAYS * DAY_MS).toISOString();
function retireFile(id) {
  if (db.files[id]) db.files[id].keepUntil = keepUntil();
}

// ---- 휴지통: 삭제한 항목을 통째로 db.deleted 에 옮겨 둔다
function deletedFileIds(t) {
  if (t.kind === 'guide') return t.item.versions.flatMap(versionFileIds);
  if (t.kind === 'version') return versionFileIds(t.item);
  return t.kind === 'notice' ? t.item.attachments : [];
}

function moveToTrash(kind, item, title, extra = {}) {
  db.deleted.push({ id: newId(), kind, title, at: nowIso(), item, ...extra });
}

function purgeDeleted(t) {
  // 가이드를 완전히 지우면 따로 삭제했던 그 가이드의 버전도 돌아갈 곳이 없다
  const gone = db.deleted.filter((x) => x === t || (t.kind === 'guide' && x.guideId === t.item.id));
  db.deleted = db.deleted.filter((x) => !gone.includes(x));
  gone.flatMap(deletedFileIds).forEach(removeFile);
}

// ---- 작업 기록: 한 줄에 하나씩 덧붙인다. 백업을 복원해도 기록은 그대로 남도록 db.json 과 분리한다
const clientIp = (req) => String(req.headers['x-real-ip'] || req.socket.remoteAddress || '').replace(/^::ffff:/, '').slice(0, 64); // X-Real-IP 는 ingress-nginx 가 넣는다
function audit(req, action, target = '', detail = '') {
  const line = JSON.stringify({ at: nowIso(), ip: req ? clientIp(req) : '시스템', action, target, detail });
  console.log('[작업] ' + line);
  try {
    if (fs.existsSync(AUDIT_PATH) && fs.statSync(AUDIT_PATH).size > AUDIT_MAX_BYTES) fs.renameSync(AUDIT_PATH, AUDIT_OLD_PATH);
    fs.appendFileSync(AUDIT_PATH, line + '\n', { mode: 0o600 });
  } catch (err) {
    console.error('[경고] 작업 기록을 파일에 남기지 못했습니다:', err.code || err.message);
  }
}

// ---- 자동 보관: 하루 한 번 db.json 을 backups 폴더에 남긴다 (첨부파일은 files 폴더에 그대로 있다)
const localStamp = (d = new Date()) => {
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 19).replace(/:/g, '-');
};
function writeSnapshot(kind, stamp, keep) {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  writeAtomic(path.join(BACKUP_DIR, `${kind}-${stamp}.json`), savedDb);
  for (const name of snapshotNames(kind).slice(keep)) removeQuietly(path.join(BACKUP_DIR, name));
}
function dailySnapshot() {
  const day = localStamp().slice(0, 10);
  if (snapshotNames('db').includes(`db-${day}.json`)) return;
  try {
    writeSnapshot('db', day, KEEP_DAILY);
  } catch (err) {
    console.error('[경고] 자동 보관본을 만들지 못했습니다:', err.code || err.message);
  }
}
setInterval(dailySnapshot, 60 * 60 * 1000).unref();

// ---- 배포 이력: 버전이나 빌드가 바뀐 채 처음 시작한 때를 배포 시각으로 본다 (단순 재시작은 제외)
let meta = { deploys: [], lastBackupAt: null };
function saveMeta() {
  try {
    writeAtomic(META_PATH, JSON.stringify(meta));
  } catch (err) {
    console.error('[경고] 배포·백업 정보를 저장하지 못했습니다:', err.code || err.message);
  }
}
function recordDeploy() {
  try {
    const saved = JSON.parse(fs.readFileSync(META_PATH, 'utf8'));
    if (Array.isArray(saved.deploys)) meta = saved;
  } catch {} // 처음 시작
  const last = meta.deploys[meta.deploys.length - 1];
  if (last && last.version === APP_VERSION && last.builtAt === BUILT_AT) return;
  meta.deploys = [...meta.deploys, { version: APP_VERSION, builtAt: BUILT_AT, at: nowIso() }].slice(-20);
  saveMeta();
  audit(null, '배포', 'v' + APP_VERSION, last ? `이전 버전 v${last.version}` : '');
}

// 보관 기간이 지난 휴지통 항목과, 어디에도 연결되지 않은 채 하루 이상 지난 업로드 파일 정리
function cleanupOrphans() {
  const expired = db.deleted.filter((t) => Date.parse(t.at) < Date.now() - KEEP_DELETED_DAYS * DAY_MS);
  expired.forEach(purgeDeleted);
  const used = referencedFileIds();
  const limit = Date.now() - DAY_MS;
  let changed = expired.length > 0;
  for (const [id, f] of Object.entries(db.files)) {
    if (!used.has(id) && Date.parse(f.createdAt) < limit && !(Date.parse(f.keepUntil) > Date.now())) {
      removeFile(id);
      changed = true;
    }
  }
  if (!changed) return;
  try {
    saveDb();
    for (const t of expired) audit(null, '휴지통 자동 삭제', t.title, `${KEEP_DELETED_DAYS}일 경과`);
  } catch {} // 원인은 storageError 가 기록한다. 다음 주기에 다시 시도
}
// 올리는 도중 서버가 꺼져 남은 조각 파일 정리. 다 올라간 파일(이름이 id 그대로)은 건드리지 않는다
function cleanupPartialFiles() {
  try {
    for (const name of fs.readdirSync(FILE_DIR)) {
      const full = path.join(FILE_DIR, name);
      if (/^[0-9a-f]{16}\.(up|part)$/.test(name) && fs.statSync(full).mtimeMs < Date.now() - DAY_MS) removeQuietly(full);
    }
  } catch (err) {
    console.error('[경고] 조각 파일을 정리하지 못했습니다:', err.code || err.message);
  }
}
setInterval(cleanupPartialFiles, 6 * 60 * 60 * 1000).unref();

// ---- 이용 현황: 가이드별 조회·다운로드 수. 누가 봤는지는 남기지 않는다.
// 조회할 때마다 db.json 을 다시 쓰지 않도록 따로 모았다가 1분마다 저장한다
const STATS_DAYS = 30;
const STATS_KEEP_DAYS = 90;
let stats = { since: nowIso(), guides: {} };
let statsDirty = false;
try {
  const saved = JSON.parse(fs.readFileSync(STATS_PATH, 'utf8'));
  if (saved && saved.guides && typeof saved.guides === 'object') stats = saved;
} catch {} // 처음 시작
const dayKey = (ago = 0) => localStamp(new Date(Date.now() - ago * DAY_MS)).slice(0, 10);
function countUse(req, g, kind) {
  if (isAdmin(req)) return; // 관리자의 확인 작업은 세지 않는다
  const s = (stats.guides[g.id] = stats.guides[g.id] || { views: 0, downloads: 0, lastAt: null, days: {} });
  const day = (s.days[dayKey()] = s.days[dayKey()] || [0, 0]);
  s[kind]++;
  day[kind === 'views' ? 0 : 1]++;
  s.lastAt = nowIso();
  statsDirty = true;
}
function saveStats() {
  if (!statsDirty) return;
  const oldest = dayKey(STATS_KEEP_DAYS);
  const alive = new Set([...db.guides, ...db.deleted.filter((t) => t.kind === 'guide').map((t) => t.item)].map((g) => g.id));
  for (const [id, s] of Object.entries(stats.guides)) {
    if (!alive.has(id)) delete stats.guides[id];
    else for (const d of Object.keys(s.days)) if (d < oldest) delete s.days[d];
  }
  try {
    writeAtomic(STATS_PATH, JSON.stringify(stats));
    statsDirty = false;
  } catch (err) {
    console.error('[경고] 이용 현황을 저장하지 못했습니다:', err.code || err.message);
  }
}
setInterval(saveStats, 60 * 1000).unref();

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

dailySnapshot(); // 정리하기 전 상태를 먼저 남긴다
if (recoveredFrom) audit(null, '자동 복구', recoveredFrom, 'db.json 이 손상되어 자동 보관본으로 시작했습니다');
recordDeploy();
cleanupOrphans();
cleanupPartialFiles();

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

// 다른 관리자가 먼저 고친 내용을 모르고 덮어쓰지 않도록, 화면을 열 때 받은 rev 와 비교한다
function nextRev(body, item) {
  if (body.rev !== undefined && body.rev !== item.rev) throw new HttpError(409, '그 사이 다른 관리자가 이 내용을 수정했습니다. 작성한 내용을 따로 복사해 둔 뒤, 창을 닫고 새로고침(F5)해서 최신 내용에 다시 반영하세요.');
  return item.rev + 1;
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
// 재배포·재시작 때마다 다시 로그인하지 않도록 파일에도 남긴다. 토큰은 해시로만 저장하므로 파일을 봐도 로그인할 수 없다.
const sessions = new Map(); // 토큰의 해시 -> 만료시각(ms)
const SESSION_PATH = path.join(DATA_DIR, 'sessions.json');
const sessionKey = (token) => crypto.createHash('sha256').update(token).digest('hex');
// 비밀번호가 바뀌면(화면·Secret 어느 쪽이든) 값이 달라져 저장된 로그인이 모두 무효가 된다
const passwordProof = (salt) => hashPassword(db.auth ? 'changed:' + db.auth.hash : 'env:' + ADMIN_PASSWORD, salt);

function saveSessions() {
  const now = Date.now();
  for (const [k, exp] of sessions) if (exp < now) sessions.delete(k);
  const salt = crypto.randomBytes(16).toString('hex');
  try {
    fs.writeFileSync(SESSION_PATH + '.tmp', JSON.stringify({ salt, proof: passwordProof(salt), items: [...sessions] }), { mode: 0o600 });
    fs.renameSync(SESSION_PATH + '.tmp', SESSION_PATH);
  } catch (err) {
    console.error('[경고] 로그인 상태를 저장하지 못했습니다. 재시작하면 다시 로그인해야 합니다:', err.code || err.message);
  }
}

function loadSessions() {
  try {
    const saved = JSON.parse(fs.readFileSync(SESSION_PATH, 'utf8'));
    if (!sameHash(passwordProof(saved.salt), saved.proof)) return;
    for (const [k, exp] of saved.items) if (exp > Date.now()) sessions.set(k, exp);
  } catch {} // 파일이 없거나 깨졌으면 다시 로그인하면 된다
}

function getCookie(req, name) {
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return '';
}

function isAdmin(req) {
  const token = getCookie(req, COOKIE);
  const key = token && sessionKey(token);
  const exp = key && sessions.get(key);
  if (!exp) return false;
  if (exp < Date.now()) {
    sessions.delete(key);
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
  const from = clientIp(req);
  const now = Date.now();
  for (const [k, f] of loginFails) if (f.until < now) loginFails.delete(k);
  const f = loginFails.get(from) || { count: 0, until: 0 };
  if (f.count >= MAX_FAILS) throw new HttpError(429, `비밀번호를 여러 번 틀려 잠시 막혔습니다. ${Math.ceil((f.until - now) / 60000)}분 뒤에 다시 시도하세요.`);
  if (passwordMatches(input)) {
    loginFails.delete(from);
    return;
  }
  loginFails.set(from, { count: f.count + 1, until: now + LOCK_MS });
  audit(req, '비밀번호 오류', '', f.count + 1 >= MAX_FAILS ? `연속 ${f.count + 1}회, 5분간 차단` : `연속 ${f.count + 1}회`);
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
    rev: v.rev,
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
  if (admin) Object.assign(out, { rev: g.rev, versionCount: g.versions.length, hidden: !!g.hidden });
  return out;
}

function noticeStatus(n, now = Date.now()) {
  if (n.startAt && Date.parse(n.startAt) > now) return 'scheduled';
  if (n.endAt && Date.parse(n.endAt) < now) return 'ended';
  return 'active';
}

// 지난 공지: 게시 기간이 끝나도 사용자가 다시 찾아볼 수 있게 남긴 것
const noticeVisible = (n) => noticeStatus(n) === 'active' || (noticeStatus(n) === 'ended' && !!n.archive);

function viewNotice(n) {
  return {
    id: n.id,
    rev: n.rev,
    archive: !!n.archive,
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
  return db.notices.some((n) => noticeVisible(n) && n.attachments.includes(id));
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
  const part = dest + '.up'; // 다 받은 뒤에 이름을 바꾼다. 도중에 꺼져 남은 조각은 cleanupPartialFiles 가 지운다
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
    await pipeline(req, meter, fs.createWriteStream(part));
    if (size > 0) await fs.promises.rename(part, dest);
  } catch (err) {
    removeQuietly(part);
    throw err.syscall && err.code !== 'ECONNRESET' ? storageError(err) : err;
  }
  if (size === 0) {
    removeQuietly(part);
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
  if (query.get('download') === '1' && req.method === 'GET' && !req.headers.range) {
    const g = db.guides.find((x) => currentVersion(x) && versionFileIds(currentVersion(x)).includes(id));
    if (g) countUse(req, g, 'downloads');
  }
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

// 저장소까지 확인하는 모니터링용 주소. 저장소 장애는 재시작으로 풀리지 않으므로 k8s probe 에는 쓰지 않는다.
// 저장소가 멈춰도 확인 요청이 쌓이지 않게 한 번에 하나만 실행하고 결과를 함께 쓴다
let storageCheck = null;
async function probeStorage() {
  const probe = path.join(FILE_DIR, '.health-test');
  await fs.promises.writeFile(probe, 'ok');
  await fs.promises.rm(probe, { force: true });
}
route('GET', '/healthz/storage', async (_req, res) => {
  if (!storageCheck) {
    const running = probeStorage().finally(() => (storageCheck = null));
    running.catch(() => {});
    storageCheck = running;
  }
  let timer;
  const timeout = new Promise((_r, reject) => (timer = setTimeout(() => reject(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })), 3000)));
  try {
    await Promise.race([storageCheck, timeout]);
    sendJson(res, 200, { ok: true });
  } catch (err) {
    sendJson(res, 503, { ok: false, error: err.code || 'ERROR' });
  } finally {
    clearTimeout(timer);
  }
});

// ?view=user : 관리자가 일반 사용자와 똑같은 내용을 확인할 때 (로그인은 유지)
route('GET', '/api/bootstrap', (req, res, _p, query) => {
  const asUser = query.get('view') === 'user';
  const admin = isAdmin(req) && !asUser;
  sendJson(res, 200, {
    app: { version: APP_VERSION, builtAt: BUILT_AT, deployedAt: (meta.deploys[meta.deploys.length - 1] || {}).at || null },
    admin,
    previewing: asUser && isAdmin(req),
    guides: db.guides.filter((g) => admin || (currentVersion(g) && !g.hidden)).map((g) => viewGuide(g, admin)),
    links: db.links,
    sheets: db.sheets.filter((s) => admin || s.public).map(viewSheet),
    notices: db.notices
      .filter((n) => admin || noticeVisible(n))
      .map(viewNotice)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    contacts: db.contacts,
    maxUploadMb: MAX_UPLOAD / 1024 / 1024,
  });
});

// 본문+붙임 한 번에 받기. 일반 사용자는 공개된 현재 버전만 받을 수 있다
route('GET', '/files/zip/:gid/:vid', (req, res, p) => {
  const g = findGuide(p.gid);
  const v = g.versions.find((x) => x.id === p.vid);
  if (!v || (!isAdmin(req) && (g.hidden || v.id !== g.currentVersionId))) throw notFound('버전을 찾을 수 없습니다.');
  if (req.method === 'GET' && v.id === g.currentVersionId) countUse(req, g, 'downloads');
  return sendVersionZip(req, res, g, v);
});

route('GET', '/files/:id', (req, res, p, query) => sendFile(req, res, p.id, query));
// 뒤에 붙은 파일명은 브라우저 PDF 화면의 제목으로 쓰인다 (파일은 id 로만 찾는다)
route('GET', '/files/:id/:name', (req, res, p, query) => sendFile(req, res, p.id, query));

route('POST', '/api/guides/:id/view', (req, res, p) => {
  const g = findGuide(p.id);
  if (g.hidden || !currentVersion(g)) throw notFound('가이드를 찾을 수 없습니다.');
  countUse(req, g, 'views');
  sendJson(res, 200, { ok: true });
});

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
    sessions.set(sessionKey(token), Date.now() + SESSION_TTL_MS);
    saveSessions();
    audit(req, '로그인');
    res.setHeader('Set-Cookie', `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_TTL_MS / 1000}${secure}`);
    sendJson(res, 200, { ok: true });
  },
  { open: true }
);

route(
  'POST',
  '/api/admin/logout',
  (req, res) => {
    if (sessions.delete(sessionKey(getCookie(req, COOKIE)))) {
      saveSessions();
      audit(req, '로그아웃');
    }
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
  audit(req, '비밀번호 변경', '', '다른 로그인 모두 해제');
  const mine = sessionKey(getCookie(req, COOKIE));
  for (const key of sessions.keys()) if (key !== mine) sessions.delete(key);
  saveSessions();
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
  audit(req, '순서 변경', { guides: '가이드', links: '관련 사이트', sheets: '설정값 탭' }[body.kind]);
  sendJson(res, 200, { ok: true });
});

// --- 업로드 (본문 = 파일 원본 바이트, 파일명은 ?name=)
route('POST', '/api/admin/uploads', (req, res, _p, query) => receiveUpload(req, res, query));

// --- 저장 공간: 부족해지기 전에 관리 화면에서 알 수 있게 한다
route('GET', '/api/admin/storage', async (_req, res) => {
  const files = Object.values(db.files);
  const disk = await fs.promises.statfs(DATA_DIR).catch((err) => {
    throw storageError(err);
  });
  sendJson(res, 200, { files: files.length, used: files.reduce((sum, f) => sum + f.size, 0), total: disk.blocks * disk.bsize, free: disk.bavail * disk.bsize });
});

// --- 이용 현황
route('GET', '/api/admin/stats', (_req, res) => {
  const from = dayKey(STATS_DAYS - 1);
  const guides = db.guides.map((g) => {
    const s = stats.guides[g.id] || { views: 0, downloads: 0, lastAt: null, days: {} };
    const recent = Object.entries(s.days).filter(([d]) => d >= from);
    const sum = (i) => recent.reduce((n, [, v]) => n + v[i], 0);
    return { id: g.id, recentViews: sum(0), recentDownloads: sum(1), views: s.views, downloads: s.downloads, lastAt: s.lastAt };
  });
  sendJson(res, 200, { since: stats.since, days: STATS_DAYS, guides });
});

// --- 담당자 (화면 맨 아래에 표시). 목록 전체를 한 번에 저장한다
const MAX_CONTACTS = 20;
function contactItems(list) {
  if (!Array.isArray(list)) throw bad('담당자 목록 형식이 올바르지 않습니다.');
  const items = [];
  for (const [i, c] of list.entries()) {
    const at = `${i + 1}번째 담당자의 `;
    const row = { team: str(c && c.team, at + '팀', { max: 50 }), name: str(c && c.name, at + '이름', { max: 30 }), phone: str(c && c.phone, at + '전화번호', { max: 40 }) };
    if (!row.team && !row.name && !row.phone) continue; // 빈 줄은 저장하지 않는다
    for (const [k, label] of [['team', '팀'], ['name', '이름'], ['phone', '전화번호']]) if (!row[k]) throw bad(`${at}${label}을(를) 입력하세요.`);
    items.push(row);
  }
  if (items.length > MAX_CONTACTS) throw bad(`담당자는 ${MAX_CONTACTS}명까지 등록할 수 있습니다.`);
  return items;
}
route('PUT', '/api/admin/contacts', async (req, res) => {
  const body = await readJson(req);
  const items = contactItems(body.items);
  db.contacts = { rev: nextRev(body, db.contacts), items };
  saveDb();
  audit(req, '담당자 수정', '', `${items.length}명`);
  sendJson(res, 200, db.contacts);
});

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
    rev: 1,
    versions: [],
    history: [],
    createdAt: nowIso(),
    updatedAt: nowIso(),
  };
  db.guides.push(g);
  saveDb();
  audit(req, '가이드 추가', g.title);
  sendJson(res, 201, viewGuide(g, true));
});

route('PUT', '/api/admin/guides/:id', async (req, res, p) => {
  const body = await readJson(req);
  const g = findGuide(p.id);
  const fields = guideFields(body);
  Object.assign(g, fields, { rev: nextRev(body, g) });
  saveDb();
  audit(req, '가이드 수정', g.title, g.hidden ? '비공개' : '공개');
  sendJson(res, 200, viewGuide(g, true));
});

route('DELETE', '/api/admin/guides/:id', (req, res, p) => {
  const g = findGuide(p.id);
  db.guides = db.guides.filter((x) => x !== g);
  moveToTrash('guide', g, g.title);
  saveDb();
  audit(req, '가이드 삭제', g.title, `버전 ${g.versions.length}개, 휴지통으로 이동`);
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
    rev: 1,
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
  audit(req, '버전 게시', g.title, [`${prev ? prev.version + ' → ' : ''}${version}`, v.author].filter(Boolean).join(', '));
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
  const rev = nextRev(body, v);
  const before = versionFileIds(v);
  if (type !== v.type || fileId !== v.fileId || url !== v.url) g.history.push({ at: nowIso(), action: 'replace', version, from: null, author });
  Object.assign(v, { rev, version, note, author, type, fileId, url, attachments });
  const removed = before.filter((id) => !versionFileIds(v).includes(id));
  removed.forEach(retireFile);
  if (v.id === g.currentVersionId) g.updatedAt = nowIso();
  saveDb();
  audit(req, '버전 수정', g.title, [version, author].filter(Boolean).join(', '));
  sendJson(res, 200, { guide: viewGuide(g, true), version: viewVersion(v) });
});

// 버전 삭제: 현재 버전을 지우면 남은 버전 중 가장 최근에 올린 것이 현재 버전이 된다
route('DELETE', '/api/admin/guides/:id/versions/:vid', (req, res, p) => {
  const g = findGuide(p.id);
  const v = g.versions.find((x) => x.id === p.vid);
  if (!v) throw notFound('버전을 찾을 수 없습니다.');
  g.versions = g.versions.filter((x) => x !== v);
  moveToTrash('version', v, `${g.title} ${v.version}`, { guideId: g.id });
  const entry = { at: nowIso(), action: 'delete', version: v.version, from: null, author: '' };
  if (g.currentVersionId === v.id) {
    const next = g.versions[g.versions.length - 1] || null;
    g.currentVersionId = next ? next.id : null;
    g.updatedAt = entry.at;
    entry.from = next ? next.version : null; // 삭제 후 현재 버전
  }
  g.history.push(entry);
  saveDb();
  audit(req, '버전 삭제', g.title, `${v.version}, 휴지통으로 이동`);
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
  audit(req, '버전 되돌리기', g.title, [`${prev ? prev.version : '-'} → ${target.version}`, author].filter(Boolean).join(', '));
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
  const link = { id: newId(), rev: 1, ...linkFields(await readJson(req)) };
  db.links.push(link);
  saveDb();
  audit(req, '사이트 추가', link.title);
  sendJson(res, 201, link);
});

route('PUT', '/api/admin/links/:id', async (req, res, p) => {
  const body = await readJson(req);
  const link = db.links.find((x) => x.id === p.id);
  if (!link) throw notFound();
  const fields = linkFields(body);
  Object.assign(link, fields, { rev: nextRev(body, link) });
  saveDb();
  audit(req, '사이트 수정', link.title);
  sendJson(res, 200, link);
});

route('DELETE', '/api/admin/links/:id', (req, res, p) => {
  const link = db.links.find((x) => x.id === p.id);
  if (!link) throw notFound();
  db.links = db.links.filter((x) => x !== link);
  moveToTrash('link', link, link.title);
  saveDb();
  audit(req, '사이트 삭제', link.title, '휴지통으로 이동');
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

// 이전 내용(history)은 관리자가 따로 요청할 때만 준다
const viewSheet = ({ history, ...s }) => s;

// 표를 잘못 저장했을 때 되돌릴 수 있도록 직전 내용을 최근 것부터 몇 개 남긴다
const MAX_SHEET_HISTORY = 10;
const MAX_SHEET_HISTORY_CHARS = 2 * 1024 * 1024; // db.json 이 지나치게 커지지 않도록
function keepSheet(s, next) {
  if (!s.rows.length || JSON.stringify([s.columns, s.rows]) === JSON.stringify([next.columns, next.rows])) return s.history || [];
  let size = 0;
  return [{ at: s.updatedAt, columns: s.columns, rows: s.rows }, ...(s.history || [])]
    .slice(0, MAX_SHEET_HISTORY)
    .filter((x, i) => (size += JSON.stringify(x).length) <= MAX_SHEET_HISTORY_CHARS || i === 0);
}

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
  audit(req, '설정값 탭 추가', s.title);
  sendJson(res, 201, viewSheet(s));
});

route('PUT', '/api/admin/sheets/:id', async (req, res, p) => {
  const body = await readJson(req);
  const s = findSheet(p.id);
  Object.assign(s, sheetFields(body, s));
  saveDb();
  audit(req, '설정값 탭 설정', s.title, s.public ? '공개' : '비공개');
  sendJson(res, 200, viewSheet(s));
});

// 표 전체를 한 번에 저장한다. rev 로 다른 관리자가 먼저 고쳤는지 확인해 덮어쓰기를 막는다.
route('PUT', '/api/admin/sheets/:id/table', async (req, res, p) => {
  const body = await readJson(req, 8 * 1024 * 1024);
  const s = findSheet(p.id);
  if (body.rev !== s.rev) throw new HttpError(409, '그 사이 다른 관리자가 이 표를 수정했습니다. 새로고침해서 최신 내용을 확인한 뒤 다시 수정하세요.');
  const next = sheetTable(body);
  Object.assign(s, next, { history: keepSheet(s, next), rev: s.rev + 1, updatedAt: nowIso() });
  saveDb();
  audit(req, '설정값 수정', s.title, `${s.rows.length}행`);
  sendJson(res, 200, viewSheet(s));
});

route('GET', '/api/admin/sheets/:id/history', (_req, res, p) => sendJson(res, 200, { history: findSheet(p.id).history || [] }));

route('DELETE', '/api/admin/sheets/:id', (req, res, p) => {
  const s = findSheet(p.id);
  db.sheets = db.sheets.filter((x) => x !== s);
  moveToTrash('sheet', s, s.title);
  saveDb();
  audit(req, '설정값 탭 삭제', s.title, '휴지통으로 이동');
  sendJson(res, 200, { ok: true });
});

// --- 공지
function noticeFields(body, existing) {
  const startAt = isoOrNull(body.startAt, '게시 시작일');
  // 'now' = 지금 내리기. 관리자 PC 시계가 서버와 달라도 바로 내려가도록 서버 시각을 쓴다
  const endAt = body.endAt === 'now' ? new Date(Date.now() - 1).toISOString() : isoOrNull(body.endAt, '게시 종료일');
  if (startAt && endAt && startAt > endAt) throw bad('게시 종료일이 시작일보다 빠릅니다.');
  const attachments = attachmentIds(body.attachments, existing ? existing.attachments : [], 10);
  return {
    title: str(body.title, '제목', { max: 100, required: true }),
    body: str(body.body, '내용', { max: 10000 }),
    startAt,
    endAt,
    popup: body.popup !== false,
    archive: body.archive !== false, // 게시가 끝난 뒤 「지난 공지」에 남길지
    attachments,
  };
}

route('POST', '/api/admin/notices', async (req, res) => {
  const n = { id: newId(), rev: 1, ...noticeFields(await readJson(req), null), createdAt: nowIso(), updatedAt: nowIso() };
  db.notices.push(n);
  saveDb();
  audit(req, '공지 등록', n.title);
  sendJson(res, 201, viewNotice(n));
});

route('PUT', '/api/admin/notices/:id', async (req, res, p) => {
  const body = await readJson(req);
  const n = db.notices.find((x) => x.id === p.id);
  if (!n) throw notFound();
  const before = n.attachments;
  const fields = noticeFields(body, n);
  Object.assign(n, fields, { rev: nextRev(body, n), updatedAt: nowIso() });
  for (const id of before) if (!n.attachments.includes(id)) retireFile(id);
  saveDb();
  audit(req, '공지 수정', n.title, { active: '게시 중', scheduled: '게시 예정', ended: '게시 종료' }[noticeStatus(n)]);
  sendJson(res, 200, viewNotice(n));
});

route('DELETE', '/api/admin/notices/:id', (req, res, p) => {
  const n = db.notices.find((x) => x.id === p.id);
  if (!n) throw notFound();
  db.notices = db.notices.filter((x) => x !== n);
  moveToTrash('notice', n, n.title);
  saveDb();
  audit(req, '공지 삭제', n.title, '휴지통으로 이동');
  sendJson(res, 200, { ok: true });
});

// --- 휴지통
const findDeleted = (id) => {
  const t = db.deleted.find((x) => x.id === id);
  if (!t) throw notFound('휴지통에 없는 항목입니다. 새로고침한 뒤 확인하세요.');
  return t;
};
const fileBytes = (ids) => ids.reduce((sum, id) => sum + (db.files[id] ? db.files[id].size : 0), 0);

route('GET', '/api/admin/trash', (_req, res) => {
  const items = db.deleted.map((t) => ({ id: t.id, kind: t.kind, title: t.title, at: t.at, expiresAt: new Date(Date.parse(t.at) + KEEP_DELETED_DAYS * DAY_MS).toISOString(), size: fileBytes(deletedFileIds(t)) }));
  sendJson(res, 200, { keepDays: KEEP_DELETED_DAYS, items: items.reverse() });
});

route('POST', '/api/admin/trash/:id/restore', (req, res, p) => {
  const t = findDeleted(p.id);
  const item = t.item;
  if (t.kind === 'version') {
    const g = db.guides.find((x) => x.id === t.guideId);
    if (!g) throw new HttpError(409, '이 버전의 가이드도 삭제되어 있습니다. 가이드를 먼저 복원하세요.');
    if (g.versions.some((v) => v.version.toLowerCase() === item.version.toLowerCase())) throw new HttpError(409, `「${g.title}」에 같은 이름의 버전(${item.version})이 있습니다. 그 버전의 이름을 바꾼 뒤 다시 복원하세요.`);
    g.versions.push(item);
    g.versions.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    // 게시 중인 버전은 바꾸지 않는다. 남은 버전이 없던 가이드만 복원한 버전을 게시한다
    if (!currentVersion(g)) {
      g.currentVersionId = item.id;
      g.updatedAt = nowIso();
    }
    g.history.push({ at: nowIso(), action: 'restore', version: item.version, from: null, author: '' });
  } else if (t.kind === 'sheet') {
    if (db.sheets.length >= MAX_SHEETS) throw bad(`탭은 ${MAX_SHEETS}개까지 만들 수 있습니다.`);
    const base = item.title;
    for (let i = 1; db.sheets.some((s) => s.title.toLowerCase() === item.title.toLowerCase()); i++) item.title = `${base.slice(0, 40)} (복원${i > 1 ? i : ''})`;
    db.sheets.push(item);
  } else {
    db[{ guide: 'guides', notice: 'notices', link: 'links' }[t.kind]].push(item);
  }
  db.deleted = db.deleted.filter((x) => x !== t);
  saveDb();
  audit(req, '휴지통 복원', t.title);
  sendJson(res, 200, { ok: true });
});

route('DELETE', '/api/admin/trash/:id', (req, res, p) => {
  const t = findDeleted(p.id);
  purgeDeleted(t);
  saveDb();
  audit(req, '영구 삭제', t.title);
  sendJson(res, 200, { ok: true });
});

route('DELETE', '/api/admin/trash', (req, res) => {
  const count = db.deleted.length;
  for (const t of db.deleted.slice()) purgeDeleted(t);
  saveDb();
  audit(req, '휴지통 비우기', '', `${count}건 영구 삭제`);
  sendJson(res, 200, { ok: true });
});

// --- 작업 기록 (최근 것부터)
route('GET', '/api/admin/audit', async (_req, res, _p, query) => {
  const read = (file) =>
    fs.promises.readFile(file, 'utf8').catch((err) => {
      if (err.code === 'ENOENT') return '';
      throw storageError(err);
    });
  const lines = ((await read(AUDIT_OLD_PATH)) + (await read(AUDIT_PATH))).split('\n').filter(Boolean).reverse();
  const items = [];
  for (const line of query.get('all') === '1' ? lines : lines.slice(0, 1000)) {
    try {
      items.push(JSON.parse(line));
    } catch {} // 기록 도중 중단되어 잘린 줄
  }
  sendJson(res, 200, { total: lines.length, items });
});

// --- 백업·복원
// 전체 백업은 tar 하나: backup.json(정보), db.json(내용), files/<id>(첨부 원본). 관리자 비밀번호는 담지 않는다.
const isId = (v) => typeof v === 'string' && /^[0-9a-f]{16}$/.test(v);
const filePath = (id) => path.join(FILE_DIR, id);

function tarHeader(name, size) {
  const b = Buffer.alloc(512);
  const oct = (n, len) => n.toString(8).padStart(len - 1, '0') + '\0';
  b.write(name, 0, 100, 'utf8');
  b.write(oct(0o644, 8) + oct(0, 8) + oct(0, 8) + oct(size, 12) + oct(Math.floor(Date.now() / 1000), 12) + '        0', 100, 'latin1');
  b.write('ustar\x0000', 257, 'latin1');
  b.write(b.reduce((sum, x) => sum + x, 0).toString(8).padStart(6, '0') + '\0 ', 148, 'latin1');
  return b;
}
const tarPad = (size) => (512 - (size % 512)) % 512;

route('GET', '/api/admin/backups', (_req, res) => {
  const snapshots = [];
  for (const name of [...snapshotNames('db'), ...snapshotNames('restore')]) {
    try {
      const st = fs.statSync(path.join(BACKUP_DIR, name));
      snapshots.push({ name, kind: name.startsWith('db-') ? 'daily' : 'before', at: st.mtime.toISOString(), size: st.size });
    } catch {} // 그 사이 정리된 것
  }
  const ids = Object.keys(db.files);
  sendJson(res, 200, { snapshots, keepDays: KEEP_DAILY, lastBackupAt: meta.lastBackupAt || null, files: ids.length, size: fileBytes(ids), deploys: meta.deploys.slice().reverse() });
});

route('GET', '/api/admin/backup', async (req, res) => {
  const { auth, ...data } = db;
  const dbText = Buffer.from(JSON.stringify(data));
  const files = Object.entries(data.files).map(([id, f]) => ({ id, size: f.size }));
  const entries = [];
  const missing = [];
  for (const f of files) {
    const st = await fs.promises.stat(filePath(f.id)).catch((err) => {
      if (err.code === 'ENOENT') return null;
      throw storageError(err);
    });
    if (st && st.size === f.size) entries.push({ name: 'files/' + f.id, size: f.size, id: f.id });
    else missing.push(f.id);
  }
  const info = Buffer.from(JSON.stringify({ app: 'agentic-ocr-guide', version: APP_VERSION, createdAt: nowIso(), files: entries.length, missing }, null, 2));
  entries.unshift({ name: 'backup.json', size: info.length, data: info }, { name: 'db.json', size: dbText.length, data: dbText });
  res.writeHead(200, {
    'Content-Type': 'application/x-tar',
    'Content-Length': entries.reduce((sum, e) => sum + 512 + e.size + tarPad(e.size), 1024),
    'Content-Disposition': disposition('attachment', `가이드센터_백업_${localStamp()}.tar`),
    'Cache-Control': 'private, no-store',
  });
  if (req.method === 'HEAD') return res.end();
  async function* body() {
    for (const e of entries) {
      yield tarHeader(e.name, e.size);
      if (e.data) yield e.data;
      else yield* fs.createReadStream(filePath(e.id));
      if (tarPad(e.size)) yield Buffer.alloc(tarPad(e.size));
    }
    yield Buffer.alloc(1024);
  }
  try {
    await pipeline(Readable.from(body(), { objectMode: false }), res);
  } catch (err) {
    if (err.code !== 'ERR_STREAM_PREMATURE_CLOSE' && err.code !== 'ECONNRESET' && err.code !== 'EPIPE') console.error('[오류] 백업 전송 실패:', err);
    return res.destroy();
  }
  meta.lastBackupAt = nowIso();
  saveMeta();
  audit(req, '전체 백업 받기', '', `첨부 ${entries.length - 2}개${missing.length ? `, 누락 ${missing.length}개` : ''}`);
});

// 되돌릴 내용 검사: 잘못된 파일을 넣어 사이트 전체가 열리지 않게 되는 일을 막는다
function checkedDb(raw) {
  const broken = () => bad('가이드 센터 백업이 아니거나 내용이 손상되었습니다.');
  const need = (ok) => {
    if (!ok) throw broken();
  };
  const text = (...list) => need(list.every((v) => typeof v === 'string'));
  const optional = (...list) => need(list.every((v) => v === undefined || v === null || typeof v === 'string'));
  const list = (v) => {
    need(v === undefined || Array.isArray(v));
    return v || [];
  };
  const date = (v) => need(typeof v === 'string' && !Number.isNaN(Date.parse(v)));
  const object = (v) => need(v && typeof v === 'object' && !Array.isArray(v));

  object(raw);
  need(Array.isArray(raw.guides));
  object(raw.files);
  const files = {};
  for (const [id, f] of Object.entries(raw.files)) {
    object(f);
    need(isId(id) && Number.isSafeInteger(f.size) && f.size > 0 && /^[0-9a-f]{64}$/.test(f.sha256));
    text(f.name);
    date(f.createdAt);
    // 형식은 다시 정한다: HTML 등을 브라우저에서 바로 열리게 바꿔 넣지 못하도록
    files[id] = { name: f.name, size: f.size, mime: MIME[path.extname(f.name).toLowerCase()] || 'application/octet-stream', sha256: f.sha256, createdAt: f.createdAt };
    if (Number.isInteger(f.crc) && f.crc >= 0 && f.crc <= 0xffffffff) files[id].crc = f.crc;
    if (typeof f.keepUntil === 'string') files[id].keepUntil = f.keepUntil;
  }
  const fileIds = (v) => {
    const ids = list(v);
    need(ids.every((id) => isId(id) && Object.hasOwn(files, id)));
    return ids;
  };
  const newer = (x) => (Number.isSafeInteger(x.rev) ? x.rev : 1) + 1; // 복원 전에 열어 둔 편집 창이 덮어쓰지 못하게 한다
  const version = (v) => {
    object(v);
    v.rev = newer(v);
    need(isId(v.id));
    text(v.version);
    optional(v.note, v.author);
    date(v.createdAt);
    v.attachments = fileIds(v.attachments);
    if (v.type === 'url') {
      v.url = httpUrl(v.url, '링크 주소');
      v.fileId = null;
    } else fileIds([v.fileId]);
    return v;
  };
  const kinds = {
    version,
    guide: (g) => {
      object(g);
      g.rev = newer(g);
      need(isId(g.id) && CATEGORIES.includes(g.category));
      text(g.title);
      optional(g.description, g.currentVersionId);
      date(g.updatedAt);
      g.versions = list(g.versions).map(version);
      g.history = list(g.history);
      g.history.forEach(object);
      return g;
    },
    notice: (n) => {
      object(n);
      n.rev = newer(n);
      need(isId(n.id));
      text(n.title);
      optional(n.body, n.startAt, n.endAt);
      date(n.createdAt);
      n.attachments = fileIds(n.attachments);
      return n;
    },
    link: (l) => {
      object(l);
      l.rev = newer(l);
      need(isId(l.id));
      text(l.title);
      optional(l.description);
      l.url = httpUrl(l.url, '사이트 주소');
      return l;
    },
    sheet: (s) => {
      object(s);
      need(isId(s.id));
      text(s.title);
      const table = (t) => {
        object(t);
        text(...list(t.columns));
        need(t.columns && t.columns.length > 0);
        for (const r of list(t.rows)) {
          need(Array.isArray(r) && r.length === t.columns.length);
          text(...r);
        }
        t.rows = list(t.rows);
      };
      table(s);
      s.history = list(s.history);
      s.history.forEach(table);
      s.rev = newer(s);
      date(s.updatedAt);
      return s;
    },
  };
  const out = {
    guides: raw.guides.map(kinds.guide),
    links: list(raw.links).map(kinds.link),
    notices: list(raw.notices).map(kinds.notice),
    files,
    deleted: list(raw.deleted).map((t) => {
      object(t);
      need(isId(t.id) && Object.hasOwn(kinds, t.kind));
      text(t.title);
      date(t.at);
      return { ...t, item: kinds[t.kind](t.item) };
    }),
  };
  out.sheets = list(raw.sheets).map(kinds.sheet);
  if (raw.contacts !== undefined) {
    object(raw.contacts);
    out.contacts = { rev: newer(raw.contacts), items: contactItems(list(raw.contacts.items)) };
  }
  return out;
}

// 지금 내용을 보관본으로 남긴 뒤 통째로 바꾼다. 비밀번호와 작업 기록은 지금 것을 유지한다.
function replaceDb(next) {
  try {
    writeSnapshot('restore', localStamp(), KEEP_BEFORE_RESTORE);
  } catch (err) {
    throw storageError(err);
  }
  if (db.auth) next.auth = db.auth;
  if (!next.contacts) next.contacts = db.contacts; // 담당자 기능이 없던 때의 백업이면 지금 것을 유지한다
  for (const [id, f] of Object.entries(db.files)) if (!Object.hasOwn(next.files, id)) next.files[id] = { ...f, keepUntil: keepUntil() };
  db = next;
  saveDb();
  let missing = 0;
  for (const id of referencedFileIds()) if (!fs.existsSync(filePath(id))) missing++;
  return missing;
}

let restoring = false;
async function exclusively(fn) {
  if (restoring) throw new HttpError(409, '다른 복원 작업이 진행 중입니다. 잠시 후 다시 시도하세요.');
  restoring = true;
  try {
    return await fn();
  } finally {
    restoring = false;
  }
}

route('POST', '/api/admin/backups/:name/restore', (req, res, p) =>
  exclusively(async () => {
    if (!SNAPSHOT_NAME.test(p.name)) throw notFound('자동 보관본을 찾을 수 없습니다.');
    let raw;
    try {
      raw = JSON.parse(await fs.promises.readFile(path.join(BACKUP_DIR, p.name), 'utf8'));
    } catch (err) {
      if (err.code === 'ENOENT') throw notFound('자동 보관본을 찾을 수 없습니다.');
      if (err.syscall) throw storageError(err);
      throw bad('자동 보관본이 손상되어 사용할 수 없습니다.');
    }
    const missing = replaceDb(checkedDb(raw));
    audit(req, '보관본으로 복원', p.name, missing ? `없는 파일 ${missing}개` : '');
    sendJson(res, 200, { missing });
  })
);

// 전체 백업 파일은 Ingress 의 업로드 제한보다 클 수 있어 나누어 받는다: 첫 조각에 id 를 주고 이어 붙인다
const RESTORE_CHUNK_MAX = 64 * 1024 * 1024;
const restorePath = (id) => {
  if (!isId(id)) throw notFound('올린 백업 파일을 찾을 수 없습니다. 다시 올려 주세요.');
  return path.join(DATA_DIR, `restore-${id}.tmp`);
};
function cleanupRestoreFiles(maxAge) {
  try {
    for (const name of fs.readdirSync(DATA_DIR)) {
      const full = path.join(DATA_DIR, name);
      if (/^restore-[0-9a-f]{16}\.tmp$/.test(name) && fs.statSync(full).mtimeMs < Date.now() - maxAge) removeQuietly(full);
    }
  } catch {} // 다음 주기에 다시 시도
}
cleanupRestoreFiles(0);
setInterval(() => !restoring && cleanupRestoreFiles(DAY_MS / 4), 60 * 60 * 1000).unref();

route('POST', '/api/admin/restore/upload', async (req, res, _p, query) => {
  const offset = Number(query.get('offset') || 0);
  const id = offset ? query.get('id') : newId();
  const dest = restorePath(id);
  if (offset) {
    const st = await fs.promises.stat(dest).catch(() => null);
    if (!st || st.size !== offset) throw new HttpError(409, '백업 파일을 이어 받지 못했습니다. 처음부터 다시 올려 주세요.');
  }
  let size = 0;
  const limit = new Transform({
    transform(chunk, _enc, cb) {
      size += chunk.length;
      cb(size > RESTORE_CHUNK_MAX ? new HttpError(413, '한 번에 보낼 수 있는 크기를 넘었습니다.') : null, chunk);
    },
  });
  try {
    await pipeline(req, limit, fs.createWriteStream(dest, { flags: offset ? 'a' : 'wx', mode: 0o600 }));
  } catch (err) {
    removeQuietly(dest);
    throw err.syscall && err.code !== 'ECONNRESET' ? storageError(err) : err;
  }
  sendJson(res, 200, { id, received: offset + size });
});

async function openBackup(id) {
  const file = restorePath(id);
  const fh = await fs.promises.open(file, 'r').catch((err) => {
    if (err.code === 'ENOENT') throw notFound('올린 백업 파일을 찾을 수 없습니다. 다시 올려 주세요.');
    throw storageError(err);
  });
  try {
    const { size: total } = await fh.stat();
    const entries = new Map();
    const header = Buffer.alloc(512);
    let pos = 0;
    let ended = false;
    while (pos + 512 <= total) {
      await fh.read(header, 0, 512, pos);
      if (header.every((x) => x === 0)) {
        ended = true;
        break;
      }
      const size = parseInt(header.toString('latin1', 124, 136), 8);
      if (header.toString('latin1', 257, 262) !== 'ustar' || !Number.isSafeInteger(size) || size < 0) throw bad('가이드 센터에서 받은 전체 백업 파일(.tar)이 아닙니다.');
      entries.set(header.toString('utf8', 0, 100).replace(/\0.*$/s, ''), { start: pos + 512, size });
      pos += 512 + size + tarPad(size);
    }
    if (!entries.has('backup.json') || !entries.has('db.json')) throw bad('가이드 센터에서 받은 전체 백업 파일(.tar)이 아닙니다.');
    if (!ended) throw bad('백업 파일이 중간에 잘렸습니다. 다른 백업 파일을 사용하세요.');
    const json = async (name) => {
      const e = entries.get(name);
      if (e.size > 256 * 1024 * 1024) throw bad('백업 내용이 너무 큽니다.');
      const buf = Buffer.alloc(e.size);
      await fh.read(buf, 0, e.size, e.start);
      try {
        return JSON.parse(buf.toString('utf8'));
      } catch {
        throw bad('백업 파일의 내용이 손상되었습니다.');
      }
    };
    return { file, entries, info: (await json('backup.json')) || {}, data: checkedDb(await json('db.json')) };
  } finally {
    await fh.close();
  }
}

route('GET', '/api/admin/restore/:id', async (_req, res, p) => {
  const { info, data, entries } = await openBackup(p.id).catch((err) => {
    if (err.status === 400) removeQuietly(restorePath(p.id));
    throw err;
  });
  sendJson(res, 200, {
    createdAt: typeof info.createdAt === 'string' ? info.createdAt : null,
    version: typeof info.version === 'string' ? info.version : '',
    guides: data.guides.length,
    notices: data.notices.length,
    links: data.links.length,
    sheets: data.sheets.length,
    files: [...entries.keys()].filter((n) => n.startsWith('files/')).length,
  });
});

route('DELETE', '/api/admin/restore/:id', (_req, res, p) => {
  if (!restoring) removeQuietly(restorePath(p.id));
  sendJson(res, 200, { ok: true });
});

route('POST', '/api/admin/restore/:id/apply', (req, res, p) =>
  exclusively(async () => {
    const { file, entries, info, data } = await openBackup(p.id);
    const added = [];
    try {
      for (const [id, f] of Object.entries(data.files)) {
        const e = entries.get('files/' + id);
        const st = await fs.promises.stat(filePath(id)).catch(() => null);
        if (!e || (st && st.size === f.size)) continue; // 같은 id 의 파일은 내용이 바뀌지 않는다
        if (e.size !== f.size) throw bad(`백업 안의 파일이 손상되었습니다: ${f.name}`);
        const hash = crypto.createHash('sha256');
        const meter = new Transform({
          transform(chunk, _enc, cb) {
            hash.update(chunk);
            cb(null, chunk);
          },
        });
        const part = filePath(id) + '.part';
        added.push(part);
        await pipeline(fs.createReadStream(file, { start: e.start, end: e.start + e.size - 1 }), meter, fs.createWriteStream(part));
        if (hash.digest('hex') !== f.sha256) throw bad(`백업 안의 파일이 손상되었습니다: ${f.name}`);
        await fs.promises.rename(part, filePath(id));
        if (!st) added.push(filePath(id));
      }
      const missing = replaceDb(data);
      const made = Date.parse(info.createdAt);
      audit(req, '전체 백업으로 복원', made ? localStamp(new Date(made)).slice(0, 16).replace(/T(\d\d)-/, ' $1:') + ' 백업' : '', missing ? `없는 파일 ${missing}개` : '');
      removeQuietly(file);
      sendJson(res, 200, { missing });
    } catch (err) {
      added.forEach(removeQuietly); // 적용하지 못했으면 꺼내 둔 파일도 치운다
      throw err.syscall ? storageError(err) : err;
    }
  })
);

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
loadSessions();
server.listen(PORT, () => {
  console.log(`Agentic OCR Enterprise 가이드 센터 실행 중: http://0.0.0.0:${PORT}  (데이터: ${DATA_DIR})`);
});

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    saveStats();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
