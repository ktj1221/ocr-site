'use strict';
/*
 * 미리보기(서버 없음) 모드용 가짜 백엔드.
 * deploy/build-static.mjs 가 만드는 단일 HTML 에만 포함된다. (서버 버전 index.html 에서는 쓰지 않음)
 * 목록 정보는 localStorage, 업로드 파일은 IndexedDB 에 저장하므로 "이 브라우저에서만" 보인다.
 * 동작 규칙은 server/server.js 와 같게 유지할 것.
 */
(function () {
  const DB_KEY = 'aocr-preview-db';
  const ADMIN_KEY = 'aocr-preview-admin';
  const PASSWORD = 'admin';
  const MAX_UPLOAD_MB = 50;

  let db = { guides: [], links: [], notices: [], files: {} };
  try {
    db = Object.assign(db, JSON.parse(localStorage.getItem(DB_KEY) || '{}'));
  } catch {}
  if (!db.sheets) db.sheets = [{ id: 'default', title: '서비스 설정', public: false, columns: ['서비스명', 'FOS 이미지 경로', '결과파일 경로', '서비스코드'], rows: [], rev: 1, updatedAt: new Date().toISOString() }];
  for (const g of db.guides) for (const v of g.versions) v.attachments = v.attachments || [];
  if (!db.deleted) db.deleted = [];
  if (!db.audit) db.audit = [];
  if (!db.contacts) db.contacts = { rev: 1, items: [] };
  if (!db.inquiries) db.inquiries = [];
  if (!db.faqs) db.faqs = [];
  if (!db.menus) db.menus = { rev: 1, items: {} };
  if (!db.envColors) db.envColors = { rev: 1, prod: 'red', dev: 'green', stg: 'orange' };
  for (const l of [...db.links, ...db.deleted.filter((t) => t.kind === 'link').map((t) => t.item)]) if (!l.sites) l.sites = [{ env: '', url: l.url, note: '' }];
  for (const x of [...db.guides, ...db.guides.flatMap((g) => g.versions), ...db.notices, ...db.links]) x.rev = x.rev || 1;
  const nextRev = (body, item) => (body.rev !== undefined && body.rev !== item.rev ? fail('그 사이 다른 관리자가 이 내용을 수정했습니다. 새로고침(F5)해서 최신 내용에 다시 반영하세요.') : (item.rev || 1) + 1);
  const audit = (action, target = '', detail = '') => {
    db.audit = [{ at: nowIso(), ip: '미리보기', action, target, detail }, ...db.audit].slice(0, 1000);
  };
  const moveToTrash = (kind, item, title, extra = {}) => {
    db.deleted.push({ id: newId(), kind, title, at: nowIso(), item, ...extra });
    audit({ guide: '가이드 삭제', version: '버전 삭제', notice: '공지 삭제', link: '사이트 삭제', sheet: '설정값 탭 삭제', inquiry: '문의 삭제', faq: '자주 묻는 질문 삭제' }[kind], title, '휴지통으로 이동');
  };
  const deletedFileIds = (t) => (t.kind === 'guide' ? t.item.versions.flatMap(versionFileIds) : t.kind === 'version' ? versionFileIds(t.item) : t.kind === 'notice' ? t.item.attachments : []);
  const purgeDeleted = (t) => {
    const gone = db.deleted.filter((x) => x === t || (t.kind === 'guide' && x.guideId === t.item.id));
    db.deleted = db.deleted.filter((x) => !gone.includes(x));
    gone.flatMap(deletedFileIds).forEach(removeFile);
  };
  const versionFileIds = (v) => (v.fileId ? [v.fileId, ...v.attachments] : [...v.attachments]);
  const attachmentIds = (list, max) => {
    const ids = Array.isArray(list) ? [...new Set(list)].filter((id) => db.files[id]) : [];
    if (ids.length > max) fail(`첨부파일은 ${max}개까지 가능합니다.`);
    return ids;
  };
  const save = () => localStorage.setItem(DB_KEY, JSON.stringify(db));
  const newId = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('');
  const nowIso = () => new Date().toISOString();
  const fail = (msg) => {
    throw new Error(msg);
  };

  // ---------------------------------------------------------- 파일 저장 (IndexedDB)
  const urls = {}; // fileId -> blob: 주소
  const idb = new Promise((resolve, reject) => {
    const r = indexedDB.open('aocr-preview', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('files');
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  const tx = async (mode, fn) => {
    const store = (await idb).transaction('files', mode).objectStore('files');
    return new Promise((resolve, reject) => {
      const r = fn(store);
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
  };
  const ready = (async () => {
    const keys = await tx('readonly', (s) => s.getAllKeys());
    const blobs = await tx('readonly', (s) => s.getAll());
    keys.forEach((k, i) => (urls[k] = URL.createObjectURL(blobs[i])));
  })().catch(() => {});

  function removeFile(id) {
    delete db.files[id];
    if (urls[id]) URL.revokeObjectURL(urls[id]);
    delete urls[id];
    tx('readwrite', (s) => s.delete(id)).catch(() => {});
  }

  const MIME = { pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', txt: 'text/plain', md: 'text/plain', markdown: 'text/plain' };

  async function upload(file, onProgress) {
    if (file.size === 0) fail('빈 파일은 업로드할 수 없습니다.');
    if (file.size > MAX_UPLOAD_MB * 1024 * 1024) fail(`미리보기 모드에서는 ${MAX_UPLOAD_MB}MB 이하만 가능합니다.`);
    const ext = (file.name.split('.').pop() || '').toLowerCase();
    const mime = MIME[ext] || 'application/octet-stream';
    const buf = await file.arrayBuffer();
    let sha256 = '(미리보기 모드에서는 계산하지 않음)';
    if (crypto.subtle) {
      sha256 = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', buf)), (b) => b.toString(16).padStart(2, '0')).join('');
    }
    const id = newId();
    const blob = new Blob([buf], { type: mime });
    await tx('readwrite', (s) => s.put(blob, id));
    urls[id] = URL.createObjectURL(blob);
    db.files[id] = { name: file.name, size: file.size, mime, sha256, createdAt: nowIso() };
    save();
    if (onProgress) onProgress(1);
    return viewFile(id);
  }

  // ---------------------------------------------------------- 조회용 변환 (server.js 와 동일)
  const isAdmin = () => sessionStorage.getItem(ADMIN_KEY) === '1';
  const viewFile = (id) => {
    const f = db.files[id];
    return f ? { id, name: f.name, size: f.size, mime: f.mime, sha256: f.sha256 } : null;
  };
  const viewVersion = (v) => ({ id: v.id, rev: v.rev, version: v.version, type: v.type, url: v.url || null, note: v.note, author: v.author, createdAt: v.createdAt, file: v.fileId ? viewFile(v.fileId) : null, attachments: v.attachments.map(viewFile).filter(Boolean) });
  const currentVersion = (g) => g.versions.find((v) => v.id === g.currentVersionId) || null;
  const viewGuide = (g, admin) => {
    const cur = currentVersion(g);
    const out = { id: g.id, title: g.title, category: g.category, description: g.description, updatedAt: g.updatedAt, current: cur ? viewVersion(cur) : null };
    if (admin) Object.assign(out, { rev: g.rev, versionCount: g.versions.length, hidden: !!g.hidden });
    return out;
  };
  const noticeStatus = (n) => {
    const now = Date.now();
    if (n.startAt && Date.parse(n.startAt) > now) return 'scheduled';
    if (n.endAt && Date.parse(n.endAt) < now) return 'ended';
    return 'active';
  };
  const noticeVisible = (n) => noticeStatus(n) === 'active' || (noticeStatus(n) === 'ended' && !!n.archive);
  const viewSheet = ({ history, ...s }) => s;
  const viewNotice = (n) => ({ ...n, status: noticeStatus(n), attachments: n.attachments.map(viewFile).filter(Boolean) });

  const text = (v, label, max, required) => {
    const s = typeof v === 'string' ? v.trim() : '';
    if (required && !s) fail(`${label}을(를) 입력하세요.`);
    if (s.length > max) fail(`${label}은(는) ${max}자 이내여야 합니다.`);
    return s;
  };
  const httpUrl = (v, label) => {
    const s = text(v, label, 2000, true);
    let u;
    try {
      u = new URL(s);
    } catch {
      fail(`${label} 형식이 올바르지 않습니다. (http:// 또는 https:// 로 시작)`);
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') fail(`${label}: http 또는 https 주소만 가능합니다.`);
    return u.href;
  };
  const findGuide = (id) => db.guides.find((g) => g.id === id) || fail('가이드를 찾을 수 없습니다.');
  const guideFields = (b) => ({
    title: text(b.title, '제목', 100, true),
    category: b.category === 'dev' ? 'dev' : 'user',
    description: text(b.description, '설명', 500),
    hidden: b.hidden === true,
  });
  const linkFields = (b) => {
    const title = text(b.title, '사이트 이름', 100, true);
    if (!b.sites.length) fail('주소를 하나 이상 입력하세요.');
    const sites = b.sites.map((x) => ({ env: x.env, url: httpUrl(x.url, '주소'), note: text(x.note, '메모', 300) }));
    return { title, url: sites[0].url, sites, description: text(b.description, '설명', 300) };
  };
  const noticeFields = (b) => {
    const startAt = b.startAt || null;
    const endAt = b.endAt === 'now' ? new Date(Date.now() - 1).toISOString() : b.endAt || null;
    if (startAt && endAt && startAt > endAt) fail('게시 종료일이 시작일보다 빠릅니다.');
    const attachments = attachmentIds(b.attachments, 10);
    return { title: text(b.title, '제목', 100, true), body: text(b.body, '내용', 10000), startAt, endAt, popup: b.popup !== false, archive: b.archive !== false, attachments };
  };

  // 문의·개선 의견
  const cleanCode = (v) => String(v || '').toUpperCase().replace(/[^0-9A-Z]/g, '').replace(/(.{4})(?=.)/g, '$1-');
  const viewInquiry = ({ id, rev, memo, ...q }) => q;
  const viewInquiryAdmin = ({ code, ...q }) => q;
  function inquiryApi(key, body) {
    const at = nowIso();
    if (key === 'POST /api/inquiries/lookup') {
      const codes = body.codes.map(cleanCode);
      return { items: db.inquiries.filter((q) => codes.includes(q.code)).map(viewInquiry).reverse() };
    }
    if (key === 'POST /api/inquiries/reply') {
      const message = text(body.text, '내용', 3000, true);
      const q = db.inquiries.find((x) => x.code === cleanCode(body.code)) || fail('접수번호에 맞는 문의가 없습니다. 번호를 다시 확인하세요.');
      q.messages.push({ from: 'user', text: message, at });
      return viewInquiry(Object.assign(q, { status: 'new', updatedAt: at, rev: q.rev + 1 }));
    }
    const title = text(body.title, '제목', 100, true);
    const message = text(body.body, '내용', 3000, true);
    const g = db.guides.find((x) => x.id === body.guideId);
    db.inquirySeq = (db.inquirySeq || 0) + 1;
    const q = { id: newId(), no: db.inquirySeq, code: cleanCode((newId() + newId()).slice(0, 12)), kind: body.kind, title, guideId: g ? g.id : null, guideTitle: g ? g.title : '', status: 'new', memo: '', rev: 1, createdAt: at, updatedAt: at, messages: [{ from: 'user', text: message, at }] };
    db.inquiries.push(q);
    return viewInquiry(q);
  }

  // ---------------------------------------------------------- API
  async function api(method, url, body = {}) {
    await ready;
    const key = `${method} ${url}`;
    let m;

    if (key === 'GET /api/bootstrap' || key === 'GET /api/bootstrap?view=user') {
      const asUser = key.endsWith('view=user');
      const admin = isAdmin() && !asUser;
      return {
        app: { version: (window.AOCR_BUILD || {}).version, builtAt: (window.AOCR_BUILD || {}).builtAt, deployedAt: null },
        admin,
        previewing: asUser && isAdmin(),
        guides: db.guides.filter((g) => admin || (currentVersion(g) && !g.hidden)).map((g) => viewGuide(g, admin)),
        links: db.links,
        envColors: db.envColors,
        menus: db.menus,
        sheets: db.sheets.filter((s) => admin || s.public).map(viewSheet),
        notices: db.notices.filter((n) => admin || noticeVisible(n)).map(viewNotice).sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
        contacts: db.contacts,
        faqs: db.faqs,
        newInquiries: admin ? db.inquiries.filter((q) => q.status === 'new').length : 0,
        maxUploadMb: MAX_UPLOAD_MB,
      };
    }
    if (key.startsWith('POST /api/inquiries')) {
      const out = inquiryApi(key, body);
      save();
      return JSON.parse(JSON.stringify(out));
    }
    if (key === 'POST /api/admin/login') {
      text(body.name, '작업자 이름', 30, true);
      if (body.password !== PASSWORD) fail('비밀번호가 올바르지 않습니다.');
      sessionStorage.setItem(ADMIN_KEY, '1');
      return { ok: true };
    }
    if (key === 'POST /api/admin/logout') {
      sessionStorage.removeItem(ADMIN_KEY);
      return { ok: true };
    }
    if (!isAdmin()) fail('관리자 로그인이 필요합니다.');

    try {
      if (key === 'PUT /api/admin/password') fail('미리보기 모드에서는 비밀번호를 바꿀 수 없습니다.');
      if (key === 'PUT /api/admin/order') {
        const list = db[body.kind];
        const sorted = body.ids.map((id) => list.find((x) => x.id === id));
        if (sorted.length !== list.length || sorted.includes(undefined)) fail('그 사이 목록이 바뀌었습니다. 새로고침한 뒤 다시 시도하세요.');
        db[body.kind] = sorted;
        return { ok: true };
      }
      // --- 가이드
      if (key === 'POST /api/admin/guides') {
        const g = { id: newId(), rev: 1, ...guideFields(body), currentVersionId: null, versions: [], history: [], createdAt: nowIso(), updatedAt: nowIso() };
        db.guides.push(g);
        return viewGuide(g, true);
      }
      if ((m = /^(PUT|DELETE) \/api\/admin\/guides\/(\w+)$/.exec(key))) {
        const g = findGuide(m[2]);
        if (m[1] === 'PUT') return viewGuide(Object.assign(g, guideFields(body), { rev: nextRev(body, g) }), true);
        db.guides = db.guides.filter((x) => x !== g);
        moveToTrash('guide', g, g.title);
        return { ok: true };
      }
      if ((m = /^GET \/api\/admin\/guides\/(\w+)\/versions$/.exec(key))) {
        const g = findGuide(m[1]);
        return { currentVersionId: g.currentVersionId, versions: g.versions.map(viewVersion).reverse(), history: g.history.slice().reverse() };
      }
      if ((m = /^POST \/api\/admin\/guides\/(\w+)\/versions$/.exec(key))) {
        const g = findGuide(m[1]);
        const version = text(body.version, '버전', 30, true);
        if (g.versions.some((v) => v.version.toLowerCase() === version.toLowerCase())) fail(`이미 등록된 버전입니다: ${version}`);
        const v = { id: newId(), rev: 1, version, type: body.type === 'url' ? 'url' : 'file', fileId: null, url: null, attachments: attachmentIds(body.attachments, 20), note: text(body.note, '변경 내용', 1000), author: text(body.author, '작성자', 50), createdAt: nowIso() };
        if (v.type === 'url') v.url = httpUrl(body.url, '링크 주소');
        else if (!db.files[body.fileId]) fail('업로드된 파일을 찾을 수 없습니다.');
        else v.fileId = body.fileId;
        const prev = currentVersion(g);
        g.versions.push(v);
        g.currentVersionId = v.id;
        g.updatedAt = v.createdAt;
        g.history.push({ at: v.createdAt, action: 'publish', version, from: prev ? prev.version : null, author: v.author });
        // 새 버전과 직전 버전만 남기고 그보다 오래된 버전은 휴지통으로 옮긴다
        const old = g.versions.filter((x) => x !== v && x !== prev);
        g.versions = g.versions.filter((x) => !old.includes(x));
        for (const x of old) {
          moveToTrash('version', x, `${g.title} ${x.version}`, { guideId: g.id });
          g.history.push({ at: v.createdAt, action: 'delete', version: x.version, from: null, author: '' });
        }
        const removed = old.map((x) => x.version);
        return { guide: viewGuide(g, true), version: viewVersion(v), previous: prev ? prev.version : null, removed };
      }
      if ((m = /^(PUT|DELETE) \/api\/admin\/guides\/(\w+)\/versions\/(\w+)$/.exec(key))) {
        const g = findGuide(m[2]);
        const v = g.versions.find((x) => x.id === m[3]) || fail('버전을 찾을 수 없습니다.');
        if (m[1] === 'PUT') {
          const version = text(body.version, '버전', 30, true);
          if (g.versions.some((x) => x !== v && x.version.toLowerCase() === version.toLowerCase())) fail(`이미 등록된 버전입니다: ${version}`);
          const attachments = attachmentIds(body.attachments, 20);
          const note = text(body.note, '변경 내용', 1000);
          const author = text(body.author, '작성자', 50);
          const type = body.type === 'url' || body.type === 'file' ? body.type : v.type;
          const url = type === 'url' ? httpUrl(body.url, '링크 주소') : null;
          const fileId = type === 'file' ? body.fileId || v.fileId : null;
          if (type === 'file' && !db.files[fileId]) fail('본문 파일을 선택하세요.');
          const before = versionFileIds(v);
          if (type !== v.type || fileId !== v.fileId || url !== v.url) g.history.push({ at: nowIso(), action: 'replace', version, from: null, author });
          Object.assign(v, { rev: nextRev(body, v), version, note, author, type, fileId, url, attachments });
          const removed = before.filter((id) => !versionFileIds(v).includes(id));
          removed.forEach(removeFile);
          if (v.id === g.currentVersionId) g.updatedAt = nowIso();
          return { guide: viewGuide(g, true), version: viewVersion(v) };
        }
        g.versions = g.versions.filter((x) => x !== v);
        moveToTrash('version', v, `${g.title} ${v.version}`, { guideId: g.id });
        const entry = { at: nowIso(), action: 'delete', version: v.version, from: null, author: '' };
        if (g.currentVersionId === v.id) {
          const next = g.versions[g.versions.length - 1] || null;
          g.currentVersionId = next ? next.id : null;
          g.updatedAt = entry.at;
          entry.from = next ? next.version : null;
        }
        g.history.push(entry);
        return { guide: viewGuide(g, true) };
      }
      if ((m = /^POST \/api\/admin\/guides\/(\w+)\/rollback$/.exec(key))) {
        const g = findGuide(m[1]);
        const target = g.versions.find((v) => v.id === body.versionId) || fail('버전을 찾을 수 없습니다.');
        if (target.id === g.currentVersionId) fail('이미 현재 버전입니다.');
        const author = text(body.author, '작업자', 50);
        const prev = currentVersion(g);
        g.currentVersionId = target.id;
        g.updatedAt = nowIso();
        g.history.push({ at: g.updatedAt, action: 'rollback', version: target.version, from: prev ? prev.version : null, author });
        return { guide: viewGuide(g, true) };
      }
      // --- 관련 사이트
      if (key === 'PUT /api/admin/menus') return (db.menus = { rev: nextRev(body, db.menus), items: body.items });
      if (key === 'PUT /api/admin/env-colors') return (db.envColors = { rev: nextRev(body, db.envColors), prod: body.prod, dev: body.dev, stg: body.stg });
      if (key === 'POST /api/admin/links') {
        const link = { id: newId(), rev: 1, ...linkFields(body) };
        db.links.push(link);
        return link;
      }
      if ((m = /^(PUT|DELETE) \/api\/admin\/links\/(\w+)$/.exec(key))) {
        const link = db.links.find((x) => x.id === m[2]) || fail('찾을 수 없습니다.');
        if (m[1] === 'PUT') return Object.assign(link, linkFields(body), { rev: nextRev(body, link) });
        db.links = db.links.filter((x) => x !== link);
        moveToTrash('link', link, link.title);
        return { ok: true };
      }
      // --- 설정값 표
      const sheetFields = (own) => {
        const title = text(body.title, '탭 이름', 50, true);
        if (db.sheets.some((s) => s !== own && s.title.toLowerCase() === title.toLowerCase())) fail(`같은 이름의 탭이 있습니다: ${title}`);
        return { title, public: body.public === true };
      };
      const sheetTable = (columns, rows) => {
        if (!columns.length) fail('열은 1개 이상 있어야 합니다.');
        const names = columns.map((c, i) => text(c, `${i + 1}번째 열 이름`, 50, true));
        const dup = names.find((c, i) => names.findIndex((x) => x.toLowerCase() === c.toLowerCase()) !== i);
        if (dup) fail(`열 이름이 겹칩니다: ${dup}`);
        return { columns: names, rows: rows.map((r) => r.map((v) => text(v, '값', 2000))).filter((r) => r.some(Boolean)) };
      };
      if (key === 'POST /api/admin/sheets') {
        const s = { id: newId(), ...sheetFields(null), ...sheetTable(body.columns, []), rev: 1, updatedAt: nowIso() };
        db.sheets.push(s);
        return s;
      }
      if ((m = /^GET \/api\/admin\/sheets\/(\w+)\/history$/.exec(key))) return { history: (db.sheets.find((x) => x.id === m[1]) || fail('설정값 탭을 찾을 수 없습니다.')).history || [] };
      if ((m = /^(PUT|DELETE) \/api\/admin\/sheets\/(\w+)(\/table)?$/.exec(key))) {
        const s = db.sheets.find((x) => x.id === m[2]) || fail('설정값 탭을 찾을 수 없습니다.');
        if (m[1] === 'DELETE') {
          db.sheets = db.sheets.filter((x) => x !== s);
          moveToTrash('sheet', s, s.title);
        }
        else if (m[3]) {
          const next = sheetTable(body.columns, body.rows);
          const same = !s.rows.length || JSON.stringify([s.columns, s.rows]) === JSON.stringify([next.columns, next.rows]);
          const history = same ? s.history || [] : [{ at: s.updatedAt, columns: s.columns, rows: s.rows }, ...(s.history || [])].slice(0, 10);
          Object.assign(s, next, { history, rev: s.rev + 1, updatedAt: nowIso() });
        }
        else Object.assign(s, sheetFields(s));
        return viewSheet(s);
      }
      // --- 공지
      if (key === 'POST /api/admin/notices') {
        const n = { id: newId(), rev: 1, ...noticeFields(body), createdAt: nowIso(), updatedAt: nowIso() };
        db.notices.push(n);
        return viewNotice(n);
      }
      if ((m = /^(PUT|DELETE) \/api\/admin\/notices\/(\w+)$/.exec(key))) {
        const n = db.notices.find((x) => x.id === m[2]) || fail('찾을 수 없습니다.');
        const before = n.attachments;
        if (m[1] === 'PUT') {
          Object.assign(n, noticeFields(body), { rev: nextRev(body, n), updatedAt: nowIso() });
          before.filter((id) => !n.attachments.includes(id)).forEach(removeFile);
          return viewNotice(n);
        }
        db.notices = db.notices.filter((x) => x !== n);
        moveToTrash('notice', n, n.title);
        return { ok: true };
      }
      // --- 문의 · 자주 묻는 질문
      if (key === 'GET /api/admin/inquiries') return JSON.parse(JSON.stringify({ keepDays: 365, items: db.inquiries.map(viewInquiryAdmin).reverse() }));
      if ((m = /^(PUT|DELETE) \/api\/admin\/inquiries\/(\w+)$/.exec(key))) {
        const q = db.inquiries.find((x) => x.id === m[2]) || fail('문의를 찾을 수 없습니다. 새로고침한 뒤 확인하세요.');
        if (m[1] === 'DELETE') {
          db.inquiries = db.inquiries.filter((x) => x !== q);
          moveToTrash('inquiry', q, '문의 #' + q.no);
          return { ok: true };
        }
        const reply = text(body.reply, '답변', 3000);
        const memo = text(body.memo, '관리자 메모', 1000);
        const rev = nextRev(body, q);
        if (reply) q.messages.push({ from: 'admin', text: reply, at: nowIso() });
        if (reply || body.status !== q.status) q.updatedAt = nowIso();
        Object.assign(q, { status: body.status, memo, rev });
        audit(reply ? '문의 답변' : '문의 처리', '문의 #' + q.no);
        return viewInquiryAdmin(q);
      }
      const faqFields = () => ({ question: text(body.question, '질문', 200, true), answer: text(body.answer, '답변', 5000, true) });
      if (key === 'POST /api/admin/faqs') {
        const f = { id: newId(), rev: 1, ...faqFields() };
        db.faqs.push(f);
        return f;
      }
      if ((m = /^(PUT|DELETE) \/api\/admin\/faqs\/(\w+)$/.exec(key))) {
        const f = db.faqs.find((x) => x.id === m[2]) || fail('질문을 찾을 수 없습니다. 새로고침한 뒤 확인하세요.');
        if (m[1] === 'PUT') return Object.assign(f, faqFields(), { rev: nextRev(body, f) });
        db.faqs = db.faqs.filter((x) => x !== f);
        moveToTrash('faq', f, f.question);
        return { ok: true };
      }
      // --- 담당자 · 이용 현황
      if (key === 'PUT /api/admin/contacts') {
        const items = body.items.map((c) => ({ team: text(c.team, '팀', 50), name: text(c.name, '이름', 30), phone: text(c.phone, '전화번호', 40) })).filter((c) => c.team || c.name || c.phone);
        if (items.some((c) => !c.team || !c.name || !c.phone)) fail('팀, 이름, 전화번호를 모두 입력하세요.');
        if (items.length > 20) fail('담당자는 20명까지 등록할 수 있습니다.');
        db.contacts = { rev: nextRev(body, db.contacts), items };
        audit('담당자 수정', '', `${items.length}명`);
        return db.contacts;
      }
      if (key === 'GET /api/admin/stats') return { since: nowIso(), days: 30, guides: db.guides.map((g) => ({ id: g.id, recentViews: 0, recentDownloads: 0, views: 0, downloads: 0, lastAt: null })) };
      // --- 휴지통 · 작업 기록 · 백업
      if (key === 'GET /api/admin/trash')
        return { keepDays: 30, items: db.deleted.map((t) => ({ id: t.id, kind: t.kind, title: t.title, at: t.at, expiresAt: new Date(Date.parse(t.at) + 30 * 86400000).toISOString(), size: deletedFileIds(t).reduce((sum, id) => sum + (db.files[id] ? db.files[id].size : 0), 0) })).reverse() };
      if (key === 'DELETE /api/admin/trash') {
        audit('휴지통 비우기', '', `${db.deleted.length}건 영구 삭제`);
        db.deleted.slice().forEach(purgeDeleted);
        return { ok: true };
      }
      if ((m = /^(POST|DELETE) \/api\/admin\/trash\/(\w+)(\/restore)?$/.exec(key))) {
        const t = db.deleted.find((x) => x.id === m[2]) || fail('휴지통에 없는 항목입니다. 새로고침한 뒤 확인하세요.');
        if (m[1] === 'DELETE') {
          purgeDeleted(t);
          audit('영구 삭제', t.title);
          return { ok: true };
        }
        const item = t.item;
        if (t.kind === 'version') {
          const g = db.guides.find((x) => x.id === t.guideId) || fail('이 버전의 가이드도 삭제되어 있습니다. 가이드를 먼저 복원하세요.');
          if (g.versions.some((v) => v.version.toLowerCase() === item.version.toLowerCase())) fail(`「${g.title}」에 같은 이름의 버전(${item.version})이 있습니다. 그 버전의 이름을 바꾼 뒤 다시 복원하세요.`);
          g.versions.push(item);
          g.versions.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
          if (!currentVersion(g)) Object.assign(g, { currentVersionId: item.id, updatedAt: nowIso() });
          g.history.push({ at: nowIso(), action: 'restore', version: item.version, from: null, author: '' });
        } else if (t.kind === 'sheet') {
          const base = item.title;
          for (let i = 1; db.sheets.some((s) => s.title.toLowerCase() === item.title.toLowerCase()); i++) item.title = `${base.slice(0, 40)} (복원${i > 1 ? i : ''})`;
          db.sheets.push(item);
        } else db[{ guide: 'guides', notice: 'notices', link: 'links', faq: 'faqs', inquiry: 'inquiries' }[t.kind]].push(item);
        db.deleted = db.deleted.filter((x) => x !== t);
        audit('휴지통 복원', t.title);
        return { ok: true };
      }
      if (key === 'GET /api/admin/audit' || key === 'GET /api/admin/audit?all=1') return { total: db.audit.length, items: db.audit };
      if (key === 'GET /api/admin/backups') {
        const sizes = Object.values(db.files).map((f) => f.size);
        return { snapshots: [], keepDays: 14, lastBackupAt: null, files: sizes.length, size: sizes.reduce((a, b) => a + b, 0), deploys: [] };
      }
      fail('미리보기 모드에서 지원하지 않는 요청입니다.');
    } finally {
      save();
    }
  }

  window.AOCR_MOCK = { api, upload, fileUrl: (f) => urls[f.id] || '#', password: PASSWORD };
})();
