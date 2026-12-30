'use strict';
/* Agentic OCR 가이드 센터 - 화면 로직 (빌드 과정 없이 그대로 동작) */

const state = { app: null, admin: false, previewing: false, guides: [], links: [], sheets: [], notices: [], contacts: { rev: 1, items: [] }, faqs: [], envColors: {}, menus: { rev: 1, items: {} }, linkPairs: [], me: '', newInquiries: 0, idleMinutes: 0, maxUploadMb: 500 };
// 메뉴의 기본 이름과 설명. 관리자가 「메뉴 이름」에서 바꾸면 state.menus 의 값을 쓴다
const MENUS = {
  user: ['사용자 가이드', '서비스 사용 방법과 업무별 활용 안내를 제공합니다.'],
  dev: ['개발자 가이드', 'API 연동, 배포, 운영에 필요한 기술 문서를 제공합니다.'],
  notices: ['공지사항', '서비스 변경, 점검 등 주요 소식을 안내합니다.'],
  links: ['관련 사이트', '함께 사용하는 서비스와 참고 사이트로 바로 이동합니다.'],
  settings: ['설정값', '서비스별 경로와 코드를 확인합니다.'],
  support: ['문의·개선', '궁금한 점, 불편한 점, 있었으면 하는 기능을 알려 주세요. 로그인 없이 보내고 답변을 받을 수 있습니다.'],
};
const menuName = (key) => (state.menus.items[key] || {}).name || MENUS[key][0];
const menuDesc = (key) => (state.menus.items[key] || {}).desc || MENUS[key][1];
// 안내 문구 속 「메뉴」 이름도 바꾼 이름으로 보여준다
const menuText = (text) => Object.keys(MENUS).reduce((s, key) => s.replaceAll(`「${MENUS[key][0]}」`, `「\0${key}」`), text).replace(/\0(\w+)/g, (_, key) => menuName(key));
const CATEGORY = {
  get user() {
    return menuName('user');
  },
  get dev() {
    return menuName('dev');
  },
};

// 서버 없이 여는 미리보기 HTML 에서는 mock-api.js 가 서버 역할을 대신한다
const MOCK = window.AOCR_MOCK || null;
const SITE_TITLE = document.title;

// ------------------------------------------------------------ 공통 도구
function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else if (k === 'checked' || k === 'disabled' || k === 'required' || k === 'multiple') el[k] = !!v;
    else el.setAttribute(k, v);
  }
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c.nodeType ? c : document.createTextNode(String(c)));
  }
  return el;
}

// 서버(또는 앞단 프록시)가 알려준 이유가 없을 때 상태 코드로 안내한다
function failMessage(status, data, fallback) {
  if (data.error) return data.error;
  if (status === 413) return '파일이 서버의 업로드 용량 제한을 넘었습니다. 운영 담당자에게 문의하세요.';
  if (status === 502 || status === 503 || status === 504) return '서버가 응답하지 않습니다. 잠시 후 다시 시도하세요.';
  return `${fallback} (${status})`;
}

async function api(method, url, body) {
  if (MOCK) return MOCK.api(method, url, body);
  const res = await fetch(url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
  }).catch(() => {
    throw new Error('서버에 연결하지 못했습니다. 잠시 후 다시 시도하세요.');
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(failMessage(res.status, data, '요청에 실패했습니다.'));
    if (res.status === 401 && url !== '/api/admin/login') {
      err.handled = true; // 로그인 창이 대신 안내한다
      sessionExpired();
    }
    throw err;
  }
  return data;
}

// 한 조각 보내기. 연결 문제는 status 0 으로 돌려준다
function sendPart(url, blob, onLoaded) {
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url);
    xhr.timeout = 180000;
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.upload.onprogress = (e) => onLoaded(e.loaded);
    xhr.onload = () => {
      let data = {};
      try {
        data = JSON.parse(xhr.responseText);
      } catch {}
      resolve({ status: xhr.status, data });
    };
    xhr.onerror = xhr.ontimeout = () => resolve({ status: 0, data: {} });
    xhr.send(blob);
  });
}

// 큰 파일은 나누어 보내고, 끊기면 멈춘 곳부터 이어서 보낸다
// begin: 처음(또는 처음부터 다시) 시작할 때 부른다, url(offset): 조각을 보낼 주소, accept(data): 응답을 받아 다 끝났으면 결과를 돌려준다
const PART_SIZE = 8 * 1024 * 1024;
const RETRY_WAITS = [1000, 2000, 4000, 8000, 15000];
async function sendInParts(file, onProgress, { begin, url, accept }) {
  let step = PART_SIZE;
  let tries = 0;
  let restarts = 0;
  let offset = 0;
  await begin();
  for (;;) {
    const from = offset;
    // 고른 뒤에 파일이 지워지거나 바뀌면 읽을 수 없다. 연결 문제와 구분해 알린다
    const part = await file.slice(from, from + step).arrayBuffer().catch(() => {
      throw new Error('파일을 읽지 못했습니다. 파일을 옮기거나 고쳤다면 다시 선택해 주세요.');
    });
    const { status, data } = await sendPart(url(from), part, (n) => onProgress && onProgress(Math.min(1, (from + n) / file.size)));
    if (status === 200) {
      const result = accept(data);
      if (result) return result;
      if (data.received > offset) tries = 0;
      offset = data.received;
      continue;
    }
    if (status === 401) {
      sessionExpired();
      throw Object.assign(new Error(''), { handled: true });
    }
    if (status === 413 && !data.error && step > 256 * 1024) {
      step /= 2; // 앞단 프록시의 크기 제한에 걸린 것이므로 더 작게 나눈다
      continue;
    }
    if (status === 410 && restarts++ < 2) {
      await begin();
      offset = 0;
      continue;
    }
    if (![0, 408, 429, 500, 502, 503, 504].includes(status) || tries >= RETRY_WAITS.length) {
      const where = ' (' + fmtSize(offset) + ' / ' + fmtSize(file.size) + '까지 올림' + (status ? ', 오류 ' + status : '') + ')';
      throw new Error((status ? failMessage(status, data, '업로드에 실패했습니다.') : '업로드 중 연결이 끊어졌습니다. 네트워크 상태를 확인한 뒤 다시 시도하세요.') + where);
    }
    await new Promise((r) => setTimeout(r, RETRY_WAITS[tries++]));
  }
}

async function uploadFile(file, onProgress) {
  if (MOCK) return MOCK.upload(file, onProgress);
  let id;
  return sendInParts(file, onProgress, {
    begin: async () => ({ id } = await api('POST', '/api/admin/uploads/start', { name: file.name, size: file.size })),
    url: (offset) => '/api/admin/uploads/' + id + '/part?offset=' + offset,
    accept: (data) => data.file,
  });
}

const fmtDate = (iso) => {
  if (!iso) return '';
  const d = new Date(iso);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};
const fmtSize = (n) => {
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  if (n < 1024 ** 3) return (n / 1024 / 1024).toFixed(1) + ' MB';
  return (n / 1024 ** 3).toFixed(1) + ' GB';
};
// datetime-local 입력값 <-> ISO
const toLocalInput = (iso) => {
  if (!iso) return '';
  const d = new Date(iso);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
};
const fromLocalInput = (v) => (v ? new Date(v).toISOString() : null);

// 주소를 http:// 없이 입력해도 받아 준다
const fullUrl = (s) => {
  const v = s.trim();
  return v && !/^[a-z][a-z0-9+.-]*:\/\//i.test(v) && !/^[a-z]+:(?!\d)/i.test(v) ? 'http://' + v : v;
};

function toast(msg, isError) {
  // 창이 열려 있으면 오류를 그 창 안에 남긴다 (잠깐 떴다 사라지면 놓치기 쉽다)
  const top = modals[modals.length - 1];
  if (isError && top) return top.showError(msg);
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.className = 'toast show' + (isError ? ' error' : '');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => (el.className = 'toast'), isError ? 6000 : 3500);
}

// 제목 -> 문서 안 링크(#제목)에 쓰는 이름. GitHub 과 같은 규칙
const slugify = (s) =>
  s
    .normalize('NFC')
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, '')
    .replace(/\s/g, '-');
const safeDecode = (s) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

// files: 문서에 딸린 붙임 파일. 본문의 상대 경로 이미지·링크를 파일명으로 찾아 연결한다.
function markdown(text, files = []) {
  const box = h('div', { class: 'md' });
  // SANITIZE_NAMED_PROPS: 본문의 id 가 화면 요소의 id 와 겹치지 않도록 접두사를 붙인다
  box.innerHTML = DOMPurify.sanitize(marked.parse(text || '', { gfm: true, breaks: true }), { SANITIZE_NAMED_PROPS: true });

  const seen = {};
  box.querySelectorAll('h1, h2, h3, h4, h5, h6').forEach((el) => {
    const slug = slugify(el.textContent);
    const n = seen[slug] || 0;
    seen[slug] = n + 1;
    el.dataset.anchor = n ? `${slug}-${n}` : slug;
  });
  const findAnchor = (name) => {
    const all = [...box.querySelectorAll('[data-anchor], [id], [name]')];
    return all.find((el) => el.dataset.anchor === name || el.id === 'user-content-' + name || el.getAttribute('name') === 'user-content-' + name) || all.find((el) => el.dataset.anchor === slugify(name));
  };
  const attached = (ref) => {
    if (/^([a-z][a-z0-9+.-]*:|\/|#)/i.test(ref)) return null;
    const name = safeDecode(ref.split(/[?#]/)[0]).split(/[\\/]/).pop().normalize('NFC').toLowerCase();
    return files.find((f) => f.name.normalize('NFC').toLowerCase() === name) || null;
  };

  box.querySelectorAll('a[href]').forEach((a) => {
    const href = a.getAttribute('href');
    if (href.startsWith('#/')) return; // 이 사이트 안의 다른 화면
    if (href.startsWith('#')) {
      a.addEventListener('click', (e) => {
        e.preventDefault();
        const target = findAnchor(safeDecode(href.slice(1)).normalize('NFC'));
        if (target) target.scrollIntoView();
        else toast('문서에서 해당 위치를 찾지 못했습니다.', true);
      });
      return;
    }
    const f = attached(href);
    if (f) {
      a.href = fileUrl(f, true);
      if (dlName(f)) a.download = dlName(f);
      return;
    }
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
  });
  box.querySelectorAll('pre').forEach((el) => (el.tabIndex = 0)); // 긴 코드를 키보드로도 옆으로 넘겨 볼 수 있게
  box.querySelectorAll('img').forEach((img) => {
    const src = img.getAttribute('src') || '';
    img.addEventListener('error', () => img.replaceWith(h('span', { class: 'img-missing' }, `이미지를 표시할 수 없습니다: ${img.alt || safeDecode(src.slice(0, 200))}`)));
    const f = attached(src);
    if (f) img.src = fileUrl(f);
  });
  return box;
}

// 텍스트 파일 읽기: UTF-8/UTF-16 이 아니면 메모장 ANSI(CP949)로 본다
function decodeText(buf) {
  const b = new Uint8Array(buf);
  if (b[0] === 0xff && b[1] === 0xfe) return new TextDecoder('utf-16le').decode(b);
  if (b[0] === 0xfe && b[1] === 0xff) return new TextDecoder('utf-16be').decode(b);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(b);
  } catch {
    return new TextDecoder('euc-kr').decode(b);
  }
}

// 주소 끝의 파일명은 브라우저 PDF 화면의 제목으로 쓰인다
const fileUrl = (f, download) => (MOCK ? MOCK.fileUrl(f) : `/files/${f.id}/${encodeURIComponent(f.name)}${download ? '?download=1' : ''}`);
// 미리보기 모드의 blob 주소는 서버처럼 다운로드를 강제할 수 없어 download 속성으로 파일명을 지정한다
const dlName = (f) => (MOCK ? f.name : null);
// 본문+붙임이 2개 이상일 때만 ZIP 으로 묶어 받는다 (미리보기 모드는 서버가 없어 지원하지 않는다)
const zipLink = (g, v, cls) => {
  const files = [v.file, ...v.attachments].filter(Boolean);
  if (MOCK || files.length < 2) return null;
  const size = files.reduce((sum, f) => sum + f.size, 0);
  if (size > 4 * 1024 ** 3 - 2 * 1024 ** 2) return null; // 서버의 ZIP 한계(4GB)
  return h('a', { class: 'btn small ' + cls, href: `/files/zip/${g.id}/${v.id}`, title: '본문과 붙임 파일을 ZIP 하나로 받습니다' }, `전체 다운로드 (${files.length}개, ${fmtSize(size)})`);
};
const fileKind = (f) => {
  const ext = (f.name.split('.').pop() || '').toLowerCase();
  if (ext === 'pdf') return 'pdf';
  if (ext === 'md' || ext === 'markdown') return 'md';
  if (ext === 'txt') return 'txt';
  if (ext === 'docx') return 'docx';
  if (['png', 'jpg', 'jpeg', 'gif', 'webp'].includes(ext)) return 'img';
  return 'other';
};

// ------------------------------------------------------------ 모달
const modals = []; // 열려 있는 창 (마지막이 맨 위)

// 맨 위 창만 조작할 수 있게 나머지 화면을 비활성화한다 (Tab 이동 포함)
function syncInert() {
  const root = document.getElementById('modalRoot');
  for (const el of document.body.children) if (el !== root && el.id !== 'toast') el.inert = modals.length > 0;
  modals.forEach((m, i) => (m.overlay.inert = i < modals.length - 1));
}

// guard: 입력한 내용이 있으면 닫기 전에 확인한다
function openModal({ title, body, actions = [], wide = false, guard = false, footLeft, onClose }) {
  const root = document.getElementById('modalRoot');
  const prevFocus = document.activeElement;
  const self = { dirty: false, busy: false };
  const close = () => {
    if (!modals.includes(self)) return;
    modals.splice(modals.indexOf(self), 1);
    overlay.remove();
    document.removeEventListener('keydown', onKey);
    syncInert();
    if (prevFocus && prevFocus.isConnected) prevFocus.focus();
    if (onClose) onClose();
  };
  // 사용자가 닫으려 할 때 (✕, Esc, 취소). 저장을 마치고 닫을 때는 close 를 쓴다.
  const cancel = async () => {
    if (self.busy) return toast('처리 중입니다. 끝날 때까지 기다려 주세요.');
    if (guard && self.dirty) {
      const ok = await confirmDialog({ title: '작성 중인 내용이 있습니다', body: '저장하지 않고 닫으면 입력한 내용이 사라집니다.', okLabel: '저장하지 않고 닫기', cancelLabel: '계속 작성', danger: true });
      if (!ok) return;
    }
    close();
  };
  const footer = h('div', { class: 'modal-foot' });
  const onKey = (e) => {
    if (modals[modals.length - 1] !== self) return;
    if (e.key === 'Escape' && !e.isComposing) cancel();
    // 한 줄 입력칸에서 Enter = 기본 버튼 (한글 조합 중의 Enter 는 제외)
    if (e.key === 'Enter' && !e.isComposing && e.target.matches('.form input:not([type=file]):not([type=checkbox]):not([type=radio])')) {
      e.preventDefault();
      const primary = footer.querySelector('.btn.primary');
      if (primary) primary.click();
    }
  };
  const content = h('div', { class: 'modal-body', tabindex: 0 }, body);
  const dialog = h(
    'div',
    { class: 'modal' + (wide ? ' wide' : '') + (wide === 'xl' ? ' xl' : ''), role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
    h('div', { class: 'modal-head' }, h('h2', {}, title), h('button', { class: 'icon-btn', type: 'button', 'aria-label': '닫기', onclick: () => void cancel() }, '✕')),
    content,
    footer
  );
  const errorBox = h('p', { class: 'modal-error', role: 'alert', hidden: true });
  self.showError = (msg) => {
    errorBox.textContent = msg;
    errorBox.hidden = false;
  };
  for (const type of ['input', 'change'])
    content.addEventListener(type, () => {
      errorBox.hidden = true;
      if (guard) self.dirty = true;
    });
  footer.before(errorBox);
  const overlay = h('div', { class: 'overlay' }, dialog);
  const onAction = (a) => async (e) => {
    const focused = document.activeElement;
    errorBox.hidden = true;
    const work = a.onclick(e.currentTarget);
    if (!work || !work.then) return;
    // 업로드·저장이 끝날 때까지 입력을 막고 창을 닫지 못하게 한다
    self.busy = content.inert = true;
    try {
      await work;
    } finally {
      self.busy = content.inert = false;
      if (focused && focused.isConnected && modals[modals.length - 1] === self) focused.focus();
    }
  };
  footer.append(...[footLeft].filter(Boolean), ...actions.map((a) => h('button', { class: 'btn ' + (a.kind || ''), type: 'button', onclick: onAction(a) }, a.label)));
  Object.assign(self, { close, cancel, dialog, overlay });
  document.getElementById('toast').className = 'toast'; // 이전 알림이 새 창을 가리지 않게
  root.append(overlay);
  modals.push(self);
  document.addEventListener('keydown', onKey);
  const first = dialog.querySelector('.modal-body input:not([type=checkbox]):not([hidden]), textarea, select') || dialog.querySelector('.modal-foot .btn.primary') || dialog.querySelector('button');
  syncInert();
  if (first) first.focus();
  return self;
}

window.addEventListener('beforeunload', (e) => {
  if (modals.some((m) => m.busy || m.dirty)) e.preventDefault();
});

function confirmDialog({ title, body, okLabel = '확인', cancelLabel = '취소', danger = false }) {
  return new Promise((resolve) => {
    let result = false;
    const m = openModal({
      title,
      body: typeof body === 'string' ? h('p', {}, body) : body,
      onClose: () => resolve(result),
      actions: [
        { label: cancelLabel, onclick: () => m.close() },
        {
          label: okLabel,
          kind: danger ? 'danger' : 'primary',
          onclick: () => {
            result = true;
            m.close();
          },
        },
      ],
    });
  });
}

// 버튼 한 개에 대한 비동기 작업 실행 (중복 클릭 방지 + 오류 안내)
async function run(btn, fn) {
  if (btn) btn.disabled = true;
  try {
    return await fn();
  } catch (err) {
    if (!err.handled) toast(err.message, true);
  } finally {
    if (btn) btn.disabled = false;
  }
}

const REQUIRED = () => h('span', { class: 'required' }, '필수');
const field = (label, control, hint, required) => h('label', { class: 'field' }, h('span', { class: 'field-label' }, label, required && REQUIRED()), control, hint && h('span', { class: 'hint' }, hint));
const defs = (rows) => h('dl', { class: 'defs' }, rows.filter(Boolean).map(([k, v]) => [h('dt', {}, k), h('dd', {}, v)]));

// ------------------------------------------------------------ 데이터 로드
let loadSeq = 0;
let loadedAt = 0;
const fetchState = () => api('GET', '/api/bootstrap' + (sessionStorage.getItem(VIEW_KEY) === 'user' ? '?view=user' : ''));

// 화면 맨 아래: 버전과 최종 배포일
function drawAppInfo() {
  const { version, deployedAt, builtAt } = state.app || {};
  if (!version) return;
  const date = deployedAt || builtAt;
  const parts = [h('span', {}, 'v' + version), date && h('span', { title: builtAt ? `빌드 ${fmtDate(builtAt)}` : null }, `${deployedAt ? '최종 배포' : '빌드'} ${fmtDate(date)}`)];
  document.getElementById('appInfo').replaceChildren(...parts.filter(Boolean));
}

// 화면 맨 아래: 담당자
const telHref = (phone) => {
  const m = /^[\s]*(\+?[\d\s().-]*\d)/.exec(phone);
  const digits = m ? m[1].replace(/[^\d+]/g, '') : '';
  return digits.length >= 7 ? 'tel:' + digits : null; // 내선번호만 있으면 걸 수 있는 주소가 아니다
};
function drawContacts() {
  const { items } = state.contacts;
  const edit = state.admin && h('button', { class: 'btn small', type: 'button', onclick: contactForm }, items.length ? '담당자 수정' : '+ 담당자 등록');
  document.getElementById('contacts').replaceChildren(
    ...(items.length || edit
      ? [
          h('div', { class: 'contacts-head' }, h('h2', {}, '담당자'), edit),
          items.length > 0 &&
            h(
              'ul',
              { class: 'contacts' },
              items.map((c) => {
                const tel = telHref(c.phone);
                return h('li', {}, h('span', { class: 'contact-team' }, c.team), h('b', {}, c.name), tel ? h('a', { href: tel }, c.phone) : h('span', {}, c.phone));
              })
            ),
        ].filter(Boolean)
      : [])
  );
}

async function load() {
  loadSeq++;
  Object.assign(state, await fetchState());
  loadedAt = Date.now();
  if (!state.previewing) sessionStorage.removeItem(VIEW_KEY); // 로그인이 풀렸으면 평소 사용자 화면으로
  render(true);
}

// 화면을 켜 둔 채로 있어도 최신 내용을 보게 한다 (이전 버전 파일은 새 버전이 게시되면 열리지 않는다).
// 보고 있는 내용이 바뀐 경우에만 다시 그려서, 읽던 위치나 PDF 화면이 이유 없이 초기화되지 않게 한다.
const openGuide = () => {
  const r = currentRoute();
  return r.name === 'guide' ? state.guides.find((g) => g.id === r.id) : null;
};
const screenKey = () => {
  const g = openGuide();
  return JSON.stringify(g ? [state.admin, state.menus, g] : [state.admin, state.guides, state.links, state.envColors, state.menus, state.sheets, state.notices, state.faqs, state.admin && state.newInquiries]);
};
async function refresh(minAge) {
  if (document.hidden || modals.length || !loadedAt || Date.now() - loadedAt < minAge) return;
  loadedAt = Date.now();
  const seq = loadSeq;
  const data = await fetchState().catch(() => null); // 잠깐 끊긴 것이면 다음 기회에 다시 확인한다
  if (!data || seq !== loadSeq || modals.length) return;
  // 새 버전이 배포됐으면 화면 코드도 새로 받는다. 옛 화면으로 저장하면 서버와 맞지 않을 수 있다
  if (state.app && data.app.version && (data.app.version !== state.app.version || data.app.builtAt !== state.app.builtAt)) {
    sessionStorage.setItem('aocr-updated', data.app.version);
    return location.reload();
  }
  const before = { key: screenKey(), admin: state.admin || state.previewing, guide: openGuide() };
  Object.assign(state, data);
  drawAppInfo();
  drawContacts();
  // 답변이 왔는지 확인한다. 문의 화면을 보고 있으면 바로 보여준다
  loadMine().then(
    () => currentRoute().name === 'support' && !modals.length && freshInquiries().length && render(true),
    () => {}
  );
  if (!state.previewing) sessionStorage.removeItem(VIEW_KEY);
  if (screenKey() !== before.key || before.admin !== (state.admin || state.previewing)) {
    const el = document.activeElement;
    const caret = el && el.matches('#view input[type=search]') ? el.selectionStart : null;
    render(true);
    const search = caret === null ? null : document.querySelector('#view input[type=search]');
    if (search) {
      search.focus();
      search.setSelectionRange(caret, caret);
    }
    const now = openGuide();
    if (before.admin && !state.admin && !state.previewing) toast('관리자 로그인이 만료되었습니다. 다시 로그인하세요.');
    else if (before.guide && now && before.guide.current && now.current && before.guide.current.id !== now.current.id) toast(`「${now.title}」이(가) ${now.current.version} 버전으로 바뀌어 새 내용을 표시합니다.`);
  }
  if (!state.admin) showPopups(true);
}

// 관리자가 로그인한 채로 일반 사용자 화면을 확인한다. 새로고침해도 유지되고, 이 브라우저 탭에만 적용된다.
const VIEW_KEY = 'aocr-view';
let adminHash = ''; // 돌아올 때 다시 열 관리자 화면
async function viewAsUser(on) {
  await run(null, async () => {
    if (on) sessionStorage.setItem(VIEW_KEY, 'user');
    else sessionStorage.removeItem(VIEW_KEY);
    if (on && currentRoute().name === 'admin') {
      adminHash = location.hash;
      history.replaceState(null, '', '#/user');
    } else if (on) adminHash = '';
    else if (adminHash) history.replaceState(null, '', adminHash);
    await load();
    window.scrollTo(0, 0);
    if (on) {
      toast('일반 사용자에게 보이는 화면입니다. 오른쪽 위 버튼으로 돌아갈 수 있습니다.');
      showPopups();
    }
  });
}

// ------------------------------------------------------------ 라우팅/렌더
function currentRoute() {
  const parts = location.hash.replace(/^#\/?/, '').split('/');
  // 첫 화면은 사용자 가이드. 없는 주소(예전 #/home 포함)도 여기로 보낸다
  const known = ['guide', 'admin', ...Object.keys(MENUS)].includes(parts[0]);
  return { name: known ? parts[0] : 'user', id: parts[1] };
}

// keepScroll: 저장·삭제 뒤 다시 그릴 때는 보던 위치를 유지하고, 화면을 옮길 때만 맨 위로 간다
function render(keepScroll) {
  drawAppInfo();
  drawContacts();
  const scroll = keepScroll ? window.scrollY : 0;
  const r = currentRoute();
  const guide = r.name === 'guide' ? state.guides.find((g) => g.id === r.id) : null;
  const activeTab = guide ? guide.category : r.name;
  const menu = [...Object.keys(MENUS).map((key) => [key, menuName(key)]), state.admin && ['admin', '관리']].filter(Boolean);

  document.getElementById('tabs').replaceChildren(
    ...menu.map(([key, label]) => h('a', { href: '#/' + key, class: 'tab' + (key === activeTab ? ' active' : ''), 'aria-current': key === activeTab ? 'page' : null }, label))
  );
  document.getElementById('adminArea').replaceChildren(
    h('button', { class: 'btn small ghost', onclick: helpDialog }, '도움말'),
    state.previewing
      ? h('div', { class: 'admin-on' }, h('span', { class: 'badge version' }, '사용자 화면 보는 중'), h('button', { class: 'btn small primary', onclick: () => viewAsUser(false) }, '관리자 모드로 돌아가기'))
      : state.admin
      ? h('div', { class: 'admin-on' }, h('span', { class: 'badge admin', title: state.me ? `작업자: ${state.me}` : null }, '관리자 모드'), h('button', { class: 'btn small', onclick: () => viewAsUser(true) }, '사용자 화면 보기'), h('button', { class: 'btn small', onclick: logout }, '로그아웃'))
      : h('button', { class: 'btn small ghost', onclick: () => loginDialog() }, '관리자')
  );

  const view = document.getElementById('view');
  let content;
  if (r.name === 'guide') content = guide ? guideDetail(guide) : emptyBox('가이드를 찾을 수 없습니다.', '삭제되었거나 주소가 잘못되었습니다.');
  else if (r.name === 'notices') content = noticesPage();
  else if (r.name === 'links') content = linksPage();
  else if (r.name === 'settings') content = settingsPage(r.id);
  else if (r.name === 'support') content = supportPage();
  else if (r.name === 'admin') content = state.admin ? adminPage(r.id) : emptyBox('관리자 전용 화면입니다.', '오른쪽 위 「관리자」로 로그인하세요.');
  else content = guideList(r.name);
  view.classList.toggle('wide-view', r.name === 'settings'); // 열이 많은 표는 화면을 넓게 쓴다
  view.replaceChildren(content);
  window.scrollTo(0, scroll);
  if (guide && !keepScroll) countView(guide);
  if (r.name === 'notices' && r.id && !keepScroll) {
    const target = document.querySelector(`[data-notice="${CSS.escape(r.id)}"]`);
    if (target) target.scrollIntoView();
  }

  const tabs = document.getElementById('tabs');
  drawTabCounts();
  const active = tabs.querySelector('.active');
  if (active) tabs.scrollLeft = active.offsetLeft - tabs.offsetLeft - (tabs.clientWidth - active.offsetWidth) / 2;
  tabsHint();
  const tabName = menu.find(([key]) => key === activeTab);
  document.title = [guide ? guide.title : tabName && tabName[1], SITE_TITLE].filter(Boolean).join(' · ');
}

// 메뉴가 화면보다 길면 가려진 쪽 끝을 흐리게 해 옆으로 더 있음을 알린다
function tabsHint() {
  const tabs = document.getElementById('tabs');
  tabs.classList.toggle('more-left', tabs.scrollLeft > 4);
  tabs.classList.toggle('more-right', tabs.scrollLeft + tabs.clientWidth < tabs.scrollWidth - 4);
}

// 이용 현황: 같은 브라우저 탭에서 같은 버전은 하루 한 번만 센다 (새로고침으로 부풀지 않게)
function countView(g) {
  if (MOCK || state.admin || state.previewing || !g.current) return;
  const key = 'aocr-view-' + g.id;
  const mark = `${new Date().toDateString()}|${g.current.id}`;
  if (sessionStorage.getItem(key) === mark) return;
  sessionStorage.setItem(key, mark);
  fetch(`/api/guides/${g.id}/view`, { method: 'POST' }).catch(() => {}); // 세지 못해도 보는 데 지장이 없다
}

// 최근 7일 안에 올라온 것 표시
const newBadge = (iso) => iso && Date.now() - Date.parse(iso) < 7 * 24 * 60 * 60 * 1000 && h('span', { class: 'badge new', title: '최근 7일 안에 올라왔습니다' }, 'NEW');

const emptyBox = (title, desc) => h('div', { class: 'empty' }, h('strong', {}, title), desc && h('p', {}, desc));

const pageHead = (title, desc, action) =>
  h('div', { class: 'page-head' }, h('div', {}, h('h1', {}, title), desc && h('p', { class: 'muted' }, desc)), action);

// ------------------------------------------------------------ 가이드 목록
const listView = { q: '', sort: 'default' }; // 탭을 옮겨도 유지되는 검색어·정렬
const SORTS = { default: '기본순', recent: '최근 게시순', title: '이름순' };

function searchGuides(category) {
  const words = listView.q.normalize('NFC').toLowerCase().split(/\s+/).filter(Boolean);
  const list = state.guides.filter((g) => {
    if (g.category !== category) return false;
    const cur = g.current;
    const names = cur ? [cur.file, ...cur.attachments].filter(Boolean).map((f) => f.name) : [];
    const text = [g.title, g.description, ...names].join(' ').normalize('NFC').toLowerCase();
    return words.every((w) => text.includes(w));
  });
  if (listView.sort === 'title') list.sort((a, b) => a.title.localeCompare(b.title, 'ko', { numeric: true }));
  if (listView.sort === 'recent') list.sort((a, b) => ((b.current && b.current.createdAt) || '').localeCompare((a.current && a.current.createdAt) || ''));
  return list;
}

function guideList(category) {
  const total = state.guides.filter((g) => g.category === category).length;
  const other = category === 'dev' ? 'user' : 'dev';
  const count = h('span', { class: 'muted', role: 'status' });
  const results = h('div', {});
  const draw = () => {
    const found = searchGuides(category);
    const searching = !!listView.q.trim();
    const elsewhere = searching ? searchGuides(other).length : 0;
    count.textContent = searching ? `검색 결과 ${found.length}건` : `전체 ${total}건`;
    results.replaceChildren(
      ...[
        found.length
          ? h('div', { class: 'grid' }, found.map(guideCard))
          : searching
            ? emptyBox('검색 결과가 없습니다.', '다른 검색어로 찾아보세요.')
            : emptyBox('등록된 가이드가 없습니다.', state.admin ? '「가이드 추가」로 첫 가이드를 올려보세요.' : '가이드가 등록되면 이곳에 표시됩니다.'),
        elsewhere > 0 && h('p', { class: 'elsewhere' }, h('a', { href: '#/' + other }, `${CATEGORY[other]}에서도 ${elsewhere}건을 찾았습니다 →`)),
      ].filter(Boolean)
    );
  };
  const search = h('input', {
    type: 'search',
    placeholder: '제목, 설명, 파일명 검색',
    'aria-label': '가이드 검색',
    value: listView.q,
    oninput: () => {
      listView.q = search.value;
      draw();
    },
  });
  const sort = h('select', { 'aria-label': '정렬' }, Object.entries(SORTS).map(([k, v]) => h('option', { value: k }, v)));
  sort.value = listView.sort;
  sort.onchange = () => {
    listView.sort = sort.value;
    draw();
  };
  draw();
  return h(
    'section',
    {},
    pageHead(menuName(category), menuDesc(category), state.admin && h('button', { class: 'btn primary', onclick: () => guideForm(null, category) }, '+ 가이드 추가')),
    (total > 0 || listView.q) && h('div', { class: 'list-tools' }, search, sort, count),
    results
  );
}

function guideCard(g) {
  const cur = g.current;
  return h(
    'article',
    { class: 'card' },
    h(
      'a',
      { class: 'card-main', href: '#/guide/' + g.id },
      h('div', { class: 'card-top' }, h('h2', {}, g.title), newBadge(cur && cur.createdAt), g.hidden && h('span', { class: 'badge' }, '비공개'), cur ? h('span', { class: 'badge version' }, cur.version) : h('span', { class: 'badge warn' }, '미게시')),
      g.description && h('p', { class: 'card-desc' }, g.description),
      h('div', { class: 'card-meta' }, cur ? `${cur.type === 'url' ? '외부 링크' : cur.file ? cur.file.name : ''}${cur.attachments.length ? ` · 붙임 ${cur.attachments.length}개` : ''} · ${fmtDate(cur.createdAt)} 게시` : '업로드된 버전이 없어 일반 사용자에게 보이지 않습니다.')
    ),
    state.admin && guideAdminBar(g)
  );
}

function guideAdminBar(g) {
  return h(
    'div',
    { class: 'admin-bar' },
    h('button', { class: 'btn small primary', onclick: () => versionForm(g) }, '새 버전 업로드'),
    h('button', { class: 'btn small', onclick: () => historyDialog(g) }, `버전 관리 (${g.versionCount || 0})`),
    h('button', { class: 'btn small', onclick: () => guideForm(g) }, '정보 수정'),
    h('button', { class: 'btn small danger-text', onclick: () => deleteGuide(g) }, '삭제')
  );
}

// ------------------------------------------------------------ 가이드 상세
function guideDetail(g) {
  const cur = g.current;
  const head = h(
    'div',
    { class: 'detail-head' },
    h('a', { class: 'back', href: '#/' + g.category }, '← ' + CATEGORY[g.category]),
    h('div', { class: 'detail-title' }, h('h1', {}, g.title), cur && h('span', { class: 'badge version' }, cur.version), g.hidden && h('span', { class: 'badge' }, '비공개')),
    g.description && h('p', { class: 'muted' }, g.description),
    cur &&
      h(
        'div',
        { class: 'detail-meta' },
        h('span', {}, `게시 ${fmtDate(cur.createdAt)}`),
        cur.author && h('span', {}, `작성 ${cur.author}`),
        cur.file && h('span', {}, `${cur.file.name} (${fmtSize(cur.file.size)})`)
      ),
    cur &&
      h(
        'div',
        { class: 'detail-actions' },
        zipLink(g, cur, 'primary'),
        cur.file && h('a', { class: 'btn small', href: fileUrl(cur.file, true), download: dlName(cur.file) }, cur.attachments.length ? '본문만 다운로드' : '다운로드'),
        cur.file && fileKind(cur.file) === 'pdf' && h('a', { class: 'btn small', href: fileUrl(cur.file), target: '_blank', rel: 'noopener' }, '새 창에서 열기'),
        !MOCK && h('button', { class: 'btn small', type: 'button', title: '이 가이드의 주소를 복사해 메신저나 메일로 알려줄 수 있습니다', onclick: () => copyText(location.href) }, '주소 복사'),
        h('button', { class: 'btn small', type: 'button', onclick: () => inquiryForm(g) }, '이 가이드 문의하기')
      ),
    cur && cur.note && h('div', { class: 'note' }, h('b', {}, '이번 버전 변경 내용'), h('p', {}, cur.note)),
    cur && cur.attachments.length > 0 && h('div', { class: 'attach-box' }, h('b', {}, `붙임 파일 (${cur.attachments.length})`), attachmentList(cur.attachments)),
    state.admin && guideAdminBar(g)
  );
  return h('section', {}, head, h('div', { class: 'viewer' }, cur ? guideBody(cur) : emptyBox('게시된 버전이 없습니다.', '새 버전을 업로드하면 표시됩니다.')));
}

// 긴 문서 옆에 붙는 목차. 제목이 3개 이상일 때만 만든다
function docContents(content) {
  const heads = [...content.querySelectorAll('h1, h2, h3')].filter((el) => el.textContent.trim());
  if (heads.length < 3) return null;
  const top = Math.min(...heads.map((el) => Number(el.tagName[1])));
  return h(
    'nav',
    { class: 'doc-contents', 'aria-label': '문서 목차' },
    h('b', {}, '목차'),
    h('ul', {}, heads.map((el) => h('li', { class: 'level-' + (Number(el.tagName[1]) - top) }, h('button', { type: 'button', onclick: () => el.scrollIntoView() }, el.textContent.trim()))))
  );
}

// 워드 문서를 그리는 라이브러리는 무거워서 처음 필요할 때만 받는다 (미리보기 HTML 에는 들어 있다)
let docxReady = null;
const loadScript = (src) =>
  new Promise((resolve, reject) => {
    const el = h('script', { src });
    el.onload = resolve;
    el.onerror = () => (el.remove(), reject(new Error('문서 보기 기능을 불러오지 못했습니다.')));
    document.head.append(el);
  });
function docxLibrary() {
  if (window.docx) return Promise.resolve(window.docx);
  docxReady = docxReady || loadScript('vendor/jszip.min.js').then(() => loadScript('vendor/docx-preview.min.js')).then(() => window.docx);
  docxReady.catch(() => (docxReady = null));
  return docxReady;
}

const DOCX_MAX = 50 * 1024 * 1024;
function docxView(f) {
  const box = h('div', { class: 'docx-box', tabindex: 0, role: 'region', 'aria-label': f.name }, h('p', { class: 'muted' }, '문서를 여는 중…'));
  const hint = h('p', { class: 'hint viewer-hint' }, '워드에서 볼 때와 글꼴이나 쪽 나눔이 조금 다를 수 있습니다. 정확한 모양은 내려받아 확인하세요.');
  const view = h('div', {}, hint, box);
  const draw = async () => {
    const res = await fetch(fileUrl(f), { credentials: 'same-origin' });
    if (!res.ok) throw new Error('문서를 불러오지 못했습니다.');
    const buf = await res.arrayBuffer();
    const head = new Uint8Array(buf, 0, Math.min(2, buf.byteLength));
    if (head[0] !== 0x50 || head[1] !== 0x4b) throw new Error('암호나 문서보안(DRM)이 걸려 있어 화면에 표시할 수 없습니다.');
    const lib = await docxLibrary();
    // 문서의 서식과 사이트의 서식이 섞이지 않게 따로 떼어 놓은 영역에 그린다
    const host = h('div', {});
    const root = host.attachShadow({ mode: 'open' });
    const styles = h('div', {});
    const page = h('div', {});
    root.append(styles, h('style', {}, '.docx-wrapper { background: none !important; padding: 0 !important; } .docx-wrapper > section.docx { max-width: none; margin: 0 auto 16px !important; box-shadow: 0 1px 4px rgba(20, 35, 60, .25) !important; } table { max-width: 100%; }'), page);
    await lib.renderAsync(buf, page, styles, { useBase64URL: true, ignoreFonts: true, renderAltChunks: false, renderComments: false, renderChanges: false });
    if (!page.querySelector('section')) throw new Error('문서 내용을 읽지 못했습니다.');
    page.querySelectorAll('a').forEach((a) => {
      const href = a.getAttribute('href') || '';
      if (href.startsWith('#')) {
        // 문서 안 이동: 주소를 바꾸면 사이트의 다른 화면으로 넘어가므로 직접 옮긴다
        const name = safeDecode(href.slice(1));
        a.addEventListener('click', (e) => {
          e.preventDefault();
          const target = [...page.querySelectorAll('[id]')].find((el) => el.id === name);
          if (target) target.scrollIntoView();
        });
      } else if (/^(https?|mailto):/i.test(href)) {
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
      } else a.removeAttribute('href');
    });
    box.replaceChildren(host);
  };
  draw().catch((err) => {
    console.error(err);
    const known = /[가-힣]/.test(err.message);
    view.replaceChildren(downloadBox(f, known ? err.message : '이 문서는 화면에 표시할 수 없습니다.'));
  });
  return view;
}

const downloadBox = (f, reason) =>
  h(
    'div',
    { class: 'linkout' },
    h('p', {}, reason + ' 내려받은 뒤 해당 프로그램(한글, 워드, 엑셀 등)으로 여세요.'),
    h('a', { class: 'btn primary', href: fileUrl(f, true), download: dlName(f) }, f.name + ' 다운로드 (' + fmtSize(f.size) + ')')
  );

function guideBody(v) {
  if (v.type === 'url') {
    return h(
      'div',
      { class: 'linkout' },
      h('p', {}, '이 가이드는 외부 사이트에서 제공됩니다.'),
      h('a', { class: 'btn primary', href: v.url, target: '_blank', rel: 'noopener noreferrer' }, '가이드 사이트 열기 ↗'),
      h('p', { class: 'muted url' }, v.url)
    );
  }
  const f = v.file;
  if (!f) return emptyBox('파일을 찾을 수 없습니다.');
  const kind = fileKind(f);
  if (kind === 'pdf') return [h('p', { class: 'hint viewer-hint' }, '문서가 보이지 않으면 위의 「새 창에서 열기」를 누르거나 내려받아 확인하세요.'), h('iframe', { class: 'pdf', src: fileUrl(f), title: f.name })];
  if (kind === 'img') return h('img', { class: 'guide-img', src: fileUrl(f), alt: f.name });
  if (kind === 'docx') return f.size > DOCX_MAX ? downloadBox(f, '문서가 커서 화면에 바로 표시하지 않습니다.') : docxView(f);
  // 아주 큰 텍스트를 화면에 그리면 브라우저가 멈춘다
  if ((kind === 'md' || kind === 'txt') && f.size > 5 * 1024 * 1024) return emptyBox('문서가 커서 화면에 바로 표시하지 않습니다.', `위의 「다운로드」로 받아 확인하세요. (${fmtSize(f.size)})`);
  if (kind === 'md' || kind === 'txt') {
    const box = h('div', { class: 'doc' }, h('p', { class: 'muted' }, '불러오는 중…'));
    const layout = h('div', {}, box);
    fetch(fileUrl(f), { credentials: 'same-origin' })
      .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error('문서를 불러오지 못했습니다.'))))
      .then(decodeText)
      .then((text) => {
        const content = kind === 'md' ? markdown(text, v.attachments) : h('pre', { class: 'plain' }, text);
        box.replaceChildren(content);
        const contents = kind === 'md' && docContents(content);
        if (contents) {
          layout.className = 'doc-layout';
          layout.append(contents);
        }
      })
      .catch((err) => box.replaceChildren(emptyBox(err.message, '새로고침(F5)한 뒤에도 같으면 관리자에게 알려 주세요.')));
    return layout;
  }
  return downloadBox(f, '이 파일은 화면에서 바로 볼 수 없습니다.');
}

// ------------------------------------------------------------ 가이드 관리
function guideForm(g, category) {
  const title = h('input', { type: 'text', maxlength: 100, required: true, value: g ? g.title : '' });
  const cat = h('select', {}, Object.entries(CATEGORY).map(([k, v]) => h('option', { value: k }, v)));
  cat.value = g ? g.category : category;
  const desc = h('textarea', { rows: 3, maxlength: 500 }, g ? g.description : '');
  const open = h('input', { type: 'checkbox', checked: g ? !g.hidden : true });
  const m = openModal({
    title: g ? '가이드 정보 수정' : '가이드 추가',
    guard: true,
    body: h('form', { class: 'form', onsubmit: (e) => e.preventDefault() }, field('제목', title, null, true), field('구분', cat), field('설명', desc, '목록에 함께 표시되는 한두 줄 소개 (선택)'), h('div', { class: 'field' }, h('label', { class: 'check' }, open, ' 사용자 화면에 공개'), h('span', { class: 'hint' }, '끄면 삭제하지 않고 숨깁니다. 관리자에게만 보입니다.'))),
    actions: [
      { label: '취소', onclick: () => void m.cancel() },
      {
        label: g ? '저장' : '추가하고 파일 올리기',
        kind: 'primary',
        onclick: (btn) =>
          run(btn, async () => {
            const body = { title: title.value, category: cat.value, description: desc.value, hidden: !open.checked, rev: g ? g.rev : undefined };
            const saved = g ? await api('PUT', '/api/admin/guides/' + g.id, body) : await api('POST', '/api/admin/guides', body);
            m.close();
            await load();
            if (g) toast('저장했습니다.');
            else versionForm(saved);
          }),
      },
    ],
  });
}

const TRASH_NOTE = '30일 안에는 「관리」 → 「휴지통」에서 복원할 수 있습니다.';
async function deleteGuide(g) {
  const ok = await confirmDialog({
    title: '가이드 삭제',
    body: `「${g.title}」 가이드와 모든 버전(${g.versionCount || 0}개)의 본문·붙임 파일을 삭제합니다. ${TRASH_NOTE}`,
    okLabel: '삭제',
    danger: true,
  });
  if (!ok) return;
  await run(null, async () => {
    await api('DELETE', '/api/admin/guides/' + g.id);
    if (currentRoute().name === 'guide') location.hash = '#/' + g.category;
    await load();
    toast('삭제했습니다.');
  });
}

// v1.2 -> v1.3 처럼 마지막 숫자를 올려 다음 버전을 제안
function suggestVersion(cur) {
  if (!cur) return 'v1.0';
  const m = /^(.*?)(\d+)(\D*)$/.exec(cur);
  return m ? m[1] + (Number(m[2]) + 1) + m[3] : cur + '-2';
}

const MAX_ATTACH = 20;

// 붙임 파일 입력: 기존 파일 유지/제거 + 새 파일 추가. ids() 가 새 파일을 올리고 최종 id 목록을 돌려준다.
function attachmentPicker(existing = [], { label = '붙임 파일', max = MAX_ATTACH, hint = '엑셀·텍스트, Markdown 본문에 넣은 이미지 등 함께 제공할 파일 (선택)' } = {}) {
  let kept = existing.slice(); // 서버에 올라가 있는 파일
  let pending = []; // 아직 올리지 않은 파일
  const input = h('input', { type: 'file', multiple: true, hidden: true });
  const list = h('ul', { class: 'attachments' });
  const changed = () => {
    draw();
    node.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const row = (f, isNew, onRemove) =>
    h('li', {}, '📎 ' + f.name, h('span', { class: 'muted' }, ` ${fmtSize(f.size)} `), isNew && h('span', { class: 'badge ok' }, '추가'), ' ', h('button', { class: 'btn small danger-text', type: 'button', 'aria-label': `${f.name} 제거`, onclick: () => (onRemove(), changed()) }, '제거'));
  const draw = () =>
    list.replaceChildren(
      ...kept.map((f) => row(f, false, () => (kept = kept.filter((x) => x !== f)))),
      ...pending.map((f) => row(f, true, () => (pending = pending.filter((x) => x !== f))))
    );
  // 여러 번 나눠 골라도 앞서 고른 파일이 사라지지 않게 목록에 쌓는다
  input.onchange = () => {
    for (const f of input.files) if (!pending.some((x) => x.name === f.name && x.size === f.size && x.lastModified === f.lastModified)) pending.push(f);
    input.value = '';
    changed();
  };
  const node = h(
    'div',
    { class: 'field' },
    h('span', { class: 'field-label' }, label),
    list,
    h('div', {}, h('button', { class: 'btn small', type: 'button', onclick: () => input.click() }, '+ 파일 선택'), input),
    h('span', { class: 'hint' }, `${hint ? hint + ' · ' : ''}여러 개 선택 가능 · 최대 ${max}개 · 파일당 ${state.maxUploadMb}MB`)
  );
  draw();
  return {
    node,
    pendingCount: () => pending.length,
    files: () => [...kept, ...pending],
    check() {
      if (kept.length + pending.length > max) throw new Error(`${label}은 ${max}개까지 가능합니다.`);
      const big = pending.find((x) => x.size > state.maxUploadMb * 1024 * 1024);
      if (big) throw new Error(`${big.name}: 파일은 ${state.maxUploadMb}MB 이하만 가능합니다.`);
    },
    async ids(onProgress) {
      const queue = pending.slice();
      for (const [i, f] of queue.entries()) {
        kept.push(await uploadFile(f, (p) => onProgress && onProgress((i + p) / queue.length)));
        pending = pending.filter((x) => x !== f); // 도중에 실패해 다시 시도해도 올린 파일을 또 올리지 않도록
        draw();
      }
      return kept.map((x) => x.id);
    },
  };
}

function versionForm(g) {
  const curVer = g.current ? g.current.version : null;
  const typeFile = h('input', { type: 'radio', name: 'vtype', value: 'file', checked: true });
  const typeUrl = h('input', { type: 'radio', name: 'vtype', value: 'url' });
  const file = h('input', { type: 'file' });
  const url = h('input', { type: 'url', placeholder: 'https://', maxlength: 2000 });
  const version = h('input', { type: 'text', maxlength: 30, required: true, value: suggestVersion(curVer) });
  const note = h('textarea', { rows: 3, maxlength: 1000, placeholder: '예) 3장 API 응답 예시 수정' });
  const author = h('input', { type: 'text', maxlength: 50, value: localStorage.getItem('aocr-author') || '' });
  const fileField = field('가이드 본문 파일', file, `PDF·워드(docx)·이미지·텍스트·Markdown은 화면에서 바로 열리고, 한글(hwp)·엑셀 등은 내려받아 보게 됩니다. (최대 ${state.maxUploadMb}MB)`, true);
  const urlField = field('가이드 사이트 주소', url, '다른 사이트에 있는 가이드를 연결합니다. 주소창의 주소를 그대로 붙여 넣으세요.', true);
  urlField.hidden = true;
  const attach = attachmentPicker();
  const sync = () => {
    fileField.hidden = typeUrl.checked;
    urlField.hidden = !typeUrl.checked;
  };
  typeFile.onchange = typeUrl.onchange = sync;

  const m = openModal({
    title: `새 버전 업로드 — ${g.title}`,
    guard: true,
    body: h(
      'form',
      { class: 'form', onsubmit: (e) => e.preventDefault() },
      h('div', { class: 'seg' }, h('label', {}, typeFile, ' 파일 업로드'), h('label', {}, typeUrl, ' 사이트 링크 연결')),
      fileField,
      urlField,
      attach.node,
      field('버전', version, curVer ? `지금 게시된 버전은 ${curVer} 입니다. 다음 번호를 자동으로 넣었으니 그대로 두어도 됩니다.` : '처음 올리는 것이면 그대로 두어도 됩니다.', true),
      field('변경 내용', note, '사용자 화면에 「이번 버전 변경 내용」으로 표시됩니다. (선택)'),
      field('작성자', author, '사용자 화면에 표시됩니다. (선택)')
    ),
    actions: [
      { label: '취소', onclick: () => void m.cancel() },
      {
        label: '다음: 내용 확인',
        kind: 'primary',
        onclick: () => {
          const isUrl = typeUrl.checked;
          if (!version.value.trim()) return toast('버전을 입력하세요.', true);
          url.value = fullUrl(url.value);
          if (isUrl && !/^https?:\/\/\S+/i.test(url.value)) return toast('연결할 사이트 주소를 입력하세요.', true);
          if (!isUrl && !file.files[0]) return toast('업로드할 파일을 선택하세요.', true);
          if (!isUrl && file.files[0].size > state.maxUploadMb * 1024 * 1024) return toast(`파일은 ${state.maxUploadMb}MB 이하만 가능합니다.`, true);
          try {
            attach.check();
          } catch (err) {
            return toast(err.message, true);
          }
          localStorage.setItem('aocr-author', author.value.trim());
          confirmPublish(g, {
            attach,
            isUrl,
            file: file.files[0],
            url: url.value.trim(),
            version: version.value.trim(),
            note: note.value.trim(),
            author: author.value.trim(),
          }, m);
        },
      },
    ],
  });
}

// 업로드 전 확인 -> 진행 -> 완료 결과 확인
function confirmPublish(g, input, formModal) {
  const curVer = g.current ? g.current.version : null;
  const progress = h('progress', { max: 1, value: 0, hidden: true });
  const status = h('p', { class: 'muted', hidden: true });
  const body = h(
    'div',
    {},
    h('p', {}, g.hidden ? '아래 내용으로 게시합니다. 비공개 가이드이므로 공개로 바꾸기 전까지 사용자에게 보이지 않습니다.' : '아래 내용으로 게시합니다. 게시 즉시 사용자 화면에는 새 버전만 표시됩니다.'),
    defs([
      ['가이드', `${g.title} (${CATEGORY[g.category]})`],
      ['버전', h('span', {}, curVer ? h('span', { class: 'muted' }, curVer + '  →  ') : null, h('b', {}, input.version), curVer ? '' : ' (첫 게시)')],
      input.isUrl ? ['연결 주소', input.url] : ['본문 파일', `${input.file.name} (${fmtSize(input.file.size)})`],
      input.attach.files().length > 0 && ['붙임 파일', input.attach.files().map((x) => `${x.name} (${fmtSize(x.size)})`).join('\n')],
      input.note && ['변경 내용', input.note],
      input.author && ['작성자', input.author],
    ]),
    curVer && h('p', { class: 'hint' }, `기존 ${curVer} 버전은 사용자 화면에서 숨겨지고, 「버전 관리」에서 되돌릴 수 있습니다. 직전 버전 하나만 보관하므로 그보다 오래된 버전은 휴지통으로 이동합니다.`),
    progress,
    status
  );
  const m = openModal({
    title: '업로드 확인',
    body,
    actions: [
      { label: '이전', onclick: () => void m.cancel() },
      {
        label: '게시',
        kind: 'primary',
        onclick: (btn) =>
          run(btn, async () => {
            const payload = { version: input.version, note: input.note, author: input.author, type: input.isUrl ? 'url' : 'file' };
            const extra = input.attach.pendingCount();
            const total = (input.isUrl ? 0 : 1) + extra;
            progress.hidden = status.hidden = total === 0;
            if (input.isUrl) payload.url = input.url;
            else {
              status.textContent = '본문 파일 업로드 중…';
              // 게시 단계에서 실패해 다시 시도할 때 본문 파일을 또 올리지 않도록 결과를 기억한다
              input.uploaded = input.uploaded || (await uploadFile(input.file, (p) => ((progress.value = p / total), (status.textContent = `본문 파일 업로드 중… ${Math.floor(p * 100)}% (${fmtSize(input.file.size)})`))));
              payload.fileId = input.uploaded.id;
            }
            if (extra) status.textContent = '붙임 파일 업로드 중…';
            payload.attachments = await input.attach.ids((p) => (progress.value = ((input.isUrl ? 0 : 1) + p * extra) / total));
            status.textContent = '게시 처리 중…';
            const result = await api('POST', `/api/admin/guides/${g.id}/versions`, payload);
            m.close();
            formModal.close();
            await load();
            publishResult(result);
          }).finally(() => (progress.hidden = status.hidden = true)),
      },
    ],
  });
}

function publishResult({ guide, version, previous, removed }) {
  const m = openModal({
    title: '게시 완료',
    body: h(
      'div',
      {},
      h('p', { class: 'ok' }, `✔ 「${guide.title}」 ${version.version} 버전이 게시되었습니다.`),
      defs([
        ['현재 버전', version.version],
        ['이전 버전', previous ? `${previous} (숨김 처리, 되돌리기 가능)` : '없음'],
        removed.length > 0 && ['휴지통으로 이동', removed.join(', ')],
        ['게시 시각', fmtDate(version.createdAt)],
        version.file ? ['본문 파일', `${version.file.name} (${fmtSize(version.file.size)})`] : ['연결 주소', version.url],
        version.attachments.length > 0 && ['붙임 파일', version.attachments.map((x) => x.name).join('\n')],
      ]),
      version.file && h('details', { class: 'hash-box' }, h('summary', {}, '파일 확인값 보기'), h('p', { class: 'hint' }, '올린 파일이 원본과 같은지 확인할 때 쓰는 값(SHA-256)입니다.'), h('code', { class: 'hash' }, version.file.sha256))
    ),
    actions: [
      { label: '닫기', onclick: () => m.close() },
      {
        label: '게시된 화면 보기',
        kind: 'primary',
        onclick: () => {
          m.close();
          location.hash = '#/guide/' + guide.id;
        },
      },
    ],
  });
}

async function historyDialog(g) {
  const box = h('div', {}, h('p', { class: 'muted' }, '불러오는 중…'));
  const m = openModal({ title: `버전 관리 — ${g.title}`, body: box, wide: true, actions: [{ label: '닫기', onclick: () => m.close() }] });
  const logLine = (e) => {
    if (e.action === 'rollback') return `되돌림: ${e.from || '-'} → ${e.version}`;
    if (e.action === 'replace') return `본문 교체: ${e.version}`;
    if (e.action === 'restore') return `휴지통에서 복원: ${e.version}`;
    if (e.action === 'delete') return `삭제: ${e.version}${e.from ? ` (현재 버전 → ${e.from})` : ''}`;
    return `게시: ${e.from ? e.from + ' → ' : ''}${e.version}`;
  };
  const draw = async () => {
    const data = await api('GET', `/api/admin/guides/${g.id}/versions`);
    const refresh = async () => {
      await load();
      await draw();
    };
    const rows = data.versions.map((v) => {
      const isCur = v.id === data.currentVersionId;
      return h(
        'tr',
        { class: isCur ? 'current' : '' },
        h('td', {}, h('b', {}, v.version), isCur && h('span', { class: 'badge version' }, '현재')),
        h('td', {}, fmtDate(v.createdAt), v.author && h('div', { class: 'muted' }, v.author)),
        h(
          'td',
          {},
          v.file ? h('a', { href: fileUrl(v.file, true), download: dlName(v.file) }, v.file.name) : h('a', { href: v.url, target: '_blank', rel: 'noopener noreferrer' }, '외부 링크 ↗'),
          v.note && h('div', { class: 'muted' }, v.note),
          attachmentList(v.attachments),
          v.attachments.length > 0 && h('div', { class: 'row-zip' }, zipLink(g, v, ''))
        ),
        h(
          'td',
          { class: 'right actions' },
          !isCur && h('button', { class: 'btn small', onclick: (e) => rollback(v, data, e.currentTarget) }, '이 버전으로 되돌리기'),
          h('button', { class: 'btn small', onclick: () => versionEditForm(g, v, refresh) }, '수정'),
          h('button', { class: 'btn small danger-text', onclick: (e) => remove(v, data, e.currentTarget, refresh) }, '삭제')
        )
      );
    });
    box.replaceChildren(
      data.versions.length
        ? h('div', { class: 'table-scroll' }, h('table', { class: 'table' }, h('thead', {}, h('tr', {}, ['버전', '게시', '본문 · 붙임 파일', '작업'].map((t) => h('th', { class: t === '작업' ? 'right' : null }, t)))), h('tbody', {}, rows)))
        : emptyBox('업로드된 버전이 없습니다.'),
      data.history.length > 0 && h('h3', { class: 'sub' }, '변경 기록'),
      h('ul', { class: 'log' }, data.history.map((e) => h('li', {}, h('span', { class: 'muted' }, fmtDate(e.at)), ' ', logLine(e), e.author ? ` (${e.author})` : '')))
    );
  };
  const rollback = async (v, data, btn) => {
    const cur = data.versions.find((x) => x.id === data.currentVersionId);
    const ok = await confirmDialog({
      title: '이전 버전으로 되돌리기',
      body: `사용자 화면에 표시되는 버전을 바꿉니다. (${cur ? cur.version : '-'} → ${v.version}) 다른 버전은 삭제되지 않습니다.`,
      okLabel: '되돌리기',
    });
    if (!ok) return;
    await run(btn, async () => {
      await api('POST', `/api/admin/guides/${g.id}/rollback`, { versionId: v.id, author: localStorage.getItem('aocr-author') || '' });
      toast(`${v.version} 버전으로 되돌렸습니다.`);
      await load();
      await draw();
    });
  };
  const remove = async (v, data, btn, refresh) => {
    // data.versions 는 최신순. 현재 버전을 지우면 남은 것 중 가장 최근 버전이 게시된다.
    const next = data.versions.find((x) => x.id !== v.id);
    let effect = '사용자 화면에는 영향이 없습니다.';
    if (v.id === data.currentVersionId) effect = next ? `현재 게시 중인 버전이므로, 삭제하면 사용자 화면에는 ${next.version} 버전이 표시됩니다.` : '마지막 버전이므로, 삭제하면 이 가이드는 사용자 화면에서 사라집니다.';
    const ok = await confirmDialog({
      title: '버전 삭제',
      body: `${v.version} 버전을 삭제합니다. 본문${v.attachments.length ? `과 붙임 파일 ${v.attachments.length}개` : ''}도 함께 삭제됩니다. ${effect} ${TRASH_NOTE}`,
      okLabel: `${v.version} 삭제`,
      danger: true,
    });
    if (!ok) return;
    await run(btn, async () => {
      await api('DELETE', `/api/admin/guides/${g.id}/versions/${v.id}`);
      toast(`${v.version} 버전을 삭제했습니다.`);
      await refresh();
    });
  };
  await run(null, draw);
}

// 이미 올린 버전 수정: 본문(파일 교체, 파일 <-> 링크 전환)·버전명·변경 내용·작성자·붙임 파일
function versionEditForm(g, v, onSaved) {
  const typeFile = h('input', { type: 'radio', name: 'etype', checked: v.type !== 'url' });
  const typeUrl = h('input', { type: 'radio', name: 'etype', checked: v.type === 'url' });
  const file = h('input', { type: 'file' });
  const version = h('input', { type: 'text', maxlength: 30, value: v.version });
  const url = h('input', { type: 'url', maxlength: 2000, placeholder: 'https://', value: v.url || '' });
  const note = h('textarea', { rows: 3, maxlength: 1000 }, v.note);
  const author = h('input', { type: 'text', maxlength: 50, value: v.author });
  const attach = attachmentPicker(v.attachments);
  const progress = h('progress', { max: 1, value: 0, hidden: true });
  const fileField = field(
    v.file ? '본문 파일 교체' : '본문 파일',
    file,
    v.file ? `현재 파일: ${v.file.name} (${fmtSize(v.file.size)}) · 새 파일을 고르면 저장할 때 교체되고 현재 파일은 삭제됩니다. 이전 내용을 남기려면 「새 버전 업로드」를 사용하세요.` : `최대 ${state.maxUploadMb}MB`
  );
  const urlField = field('가이드 사이트 주소', url, v.file && '저장하면 현재 본문 파일은 삭제됩니다.');
  const sync = () => {
    fileField.hidden = typeUrl.checked;
    urlField.hidden = !typeUrl.checked;
  };
  typeFile.onchange = typeUrl.onchange = sync;
  sync();
  let uploaded = null; // 저장 단계에서 실패해 다시 시도할 때 같은 파일을 또 올리지 않도록 기억한다
  const m = openModal({
    title: `버전 수정 — ${g.title} ${v.version}`,
    guard: true,
    body: h(
      'form',
      { class: 'form', onsubmit: (e) => e.preventDefault() },
      h('div', { class: 'seg' }, h('label', {}, typeFile, ' 파일'), h('label', {}, typeUrl, ' 사이트 링크')),
      fileField,
      urlField,
      attach.node,
      field('버전', version, null, true),
      field('변경 내용', note),
      field('작성자', author),
      progress
    ),
    actions: [
      { label: '취소', onclick: () => void m.cancel() },
      {
        label: '저장',
        kind: 'primary',
        onclick: (btn) =>
          run(btn, async () => {
            const isUrl = typeUrl.checked;
            const picked = isUrl ? null : file.files[0];
            if (!isUrl && !picked && !v.file) throw new Error('본문 파일을 선택하세요.');
            if (picked && picked.size > state.maxUploadMb * 1024 * 1024) throw new Error(`파일은 ${state.maxUploadMb}MB 이하만 가능합니다.`);
            attach.check();
            const extra = attach.pendingCount();
            const main = picked ? 1 : 0;
            progress.hidden = main + extra === 0;
            if (picked && (!uploaded || uploaded.from !== picked)) uploaded = { from: picked, id: (await uploadFile(picked, (p) => (progress.value = p / (main + extra)))).id };
            const attachments = await attach.ids((p) => (progress.value = (main + p * extra) / (main + extra)));
            await api('PUT', `/api/admin/guides/${g.id}/versions/${v.id}`, { rev: v.rev, type: isUrl ? 'url' : 'file', fileId: picked ? uploaded.id : undefined, version: version.value, url: fullUrl(url.value), note: note.value, author: author.value, attachments });
            m.close();
            toast('버전 정보를 저장했습니다.');
            await onSaved();
          }).finally(() => (progress.hidden = true)),
      },
    ],
  });
}

// ------------------------------------------------------------ 관리 화면 (관리자 전용)
// 같은 목록(peers) 안에서 한 칸 위·아래로, 또는 맨 앞으로('first') 옮긴다
async function moveItem(kind, item, peers, step) {
  const order = peers.filter((x) => x !== item);
  order.splice(step === 'first' ? 0 : peers.indexOf(item) + step, 0, item);
  const ids = state[kind].map((x) => (peers.includes(x) ? order.shift().id : x.id));
  await run(null, async () => {
    await api('PUT', '/api/admin/order', { kind, ids });
    await load();
    // 다시 그린 뒤에도 같은 버튼을 이어서 누를 수 있게 한다
    const again = [...document.querySelectorAll('[data-move]')].filter((b) => b.dataset.move.startsWith(item.id) && !b.disabled);
    const target = again.find((b) => b.dataset.move === `${item.id}:${step}`) || again[0];
    if (target) target.focus();
  });
}

function moveButtons(kind, item, peers, locked) {
  const i = peers.indexOf(item);
  const btn = (step, icon, label, disabled) => h('button', { class: 'btn small move', type: 'button', disabled: disabled || locked, 'data-move': `${item.id}:${step}`, 'aria-label': `${item.title} ${label}`, title: locked ? '검색 중에는 순서를 바꿀 수 없습니다' : label, onclick: () => moveItem(kind, item, peers, step) }, icon);
  return h('td', { class: 'moves' }, btn('first', '처음', '첫 번째로', i === 0), btn(-1, '▲', '위로', i === 0), btn(1, '▼', '아래로', i === peers.length - 1));
}

// 비밀번호 입력칸들을 함께 보이거나 가리는 선택란
const showPassword = (...inputs) => {
  const box = h('input', { type: 'checkbox', onchange: () => inputs.forEach((i) => (i.type = box.checked ? 'text' : 'password')) });
  return h('label', { class: 'check' }, box, ' 비밀번호 표시');
};

function passwordForm() {
  const input = (autocomplete) => h('input', { type: 'password', autocomplete, maxlength: 200 });
  const current = input('current-password');
  const next = input('new-password');
  const again = input('new-password');
  const m = openModal({
    title: '관리자 비밀번호 변경',
    guard: true,
    body: h(
      'form',
      { class: 'form', onsubmit: (e) => e.preventDefault() },
      field('현재 비밀번호', current),
      field('새 비밀번호', next, '8자 이상'),
      field('새 비밀번호 확인', again),
      showPassword(current, next, again),
      h('p', { class: 'hint' }, '바꾸면 다른 PC의 관리자 로그인은 모두 해제됩니다. 비밀번호를 함께 쓰는 관리자에게 알려 주세요.')
    ),
    actions: [
      { label: '취소', onclick: () => void m.cancel() },
      {
        label: '변경',
        kind: 'primary',
        onclick: (btn) =>
          run(btn, async () => {
            if (next.value.length < 8) throw new Error('새 비밀번호는 8자 이상이어야 합니다.');
            if (next.value !== again.value) throw new Error('새 비밀번호와 확인 값이 다릅니다.');
            await api('PUT', '/api/admin/password', { current: current.value, next: next.value });
            m.close();
            toast('비밀번호를 변경했습니다.');
          }),
      },
    ],
  });
}

// 저장 공간 안내. 확인하지 못하면 아무것도 표시하지 않는다
let storage = { at: 0 };
function storageInfo() {
  const el = h('p', { class: 'muted storage', role: 'status' });
  if (MOCK) return el;
  if (Date.now() - storage.at > 30000) storage = { at: Date.now(), data: api('GET', '/api/admin/storage').catch(() => null) };
  storage.data.then((s) => {
    if (!s || !s.total) return;
    const low = s.free / s.total < 0.1;
    el.classList.toggle('low', low);
    el.textContent = `올린 파일 ${s.files}개 (${fmtSize(s.used)}) · 저장 공간 ${fmtSize(s.total)} 중 ${fmtSize(s.free)} 남음${low ? ' — 공간이 부족합니다. 휴지통을 비우거나 운영 담당자에게 늘려 달라고 요청하세요.' : ''}`;
  });
  return el;
}

// 공지를 날짜 입력 없이 바로 내리거나 다시 올린다
async function endNotice(btn, n, end) {
  await run(btn, async () => {
    await api('PUT', '/api/admin/notices/' + n.id, { rev: n.rev, archive: !end, title: n.title, body: n.body, popup: n.popup, startAt: n.startAt, endAt: end ? 'now' : null, attachments: n.attachments.map((f) => f.id) });
    await load();
    toast(end ? '공지를 내렸습니다. 사용자에게 더 이상 보이지 않으며 「다시 게시」로 되돌릴 수 있습니다.' : '공지를 다시 게시했습니다. 직접 내릴 때까지 계속 보입니다.');
  });
}
const noticeButtons = (n) => [
  n.status === 'active' && h('button', { class: 'btn small', onclick: (e) => endNotice(e.currentTarget, n, true) }, '게시 종료'),
  n.status === 'ended' && h('button', { class: 'btn small', onclick: (e) => endNotice(e.currentTarget, n, false) }, '다시 게시'),
  h('button', { class: 'btn small', onclick: () => noticeForm(n) }, '수정'),
  h('button', { class: 'btn small danger-text', onclick: () => deleteItem('notices', n, '공지') }, '삭제'),
];

// ------------------------------------------------------------ 휴지통 · 백업 · 작업 기록 (관리 탭)
// 서버에서 따로 받아 그리는 화면. 다시 그릴 때는 직전 내용을 먼저 보여 깜빡임과 스크롤 이동을 막는다
const lazyCache = {};
function lazyBox(url, draw) {
  const box = h('div', {}, h('p', { class: 'muted', role: 'status' }, '불러오는 중…'));
  const show = (data) => box.replaceChildren(...[draw(data)].flat().filter(Boolean));
  const fetchIt = () =>
    api('GET', url).then(
      (data) => show((lazyCache[url] = data)),
      (err) => err.handled || box.replaceChildren(emptyBox('불러오지 못했습니다.', err.message), h('p', { class: 'retry' }, h('button', { class: 'btn', onclick: fetchIt }, '다시 시도')))
    );
  if (lazyCache[url]) show(lazyCache[url]);
  fetchIt();
  return box;
}
const headRow = (labels) => h('thead', {}, h('tr', {}, labels.map((t) => h('th', { class: t === '작업' ? 'right' : null, scope: 'col' }, t))));
const adminTable = (labels, rows) => h('div', { class: 'table-wrap' + (labels.length < 5 ? ' compact' : '') }, h('table', { class: 'table' }, headRow(labels), h('tbody', {}, rows)));
const adminBlock = (title, count, button, ...content) => h('div', { class: 'admin-section' }, h('div', { class: 'admin-section-head' }, h('h2', {}, title, count !== null && h('span', { class: 'muted' }, ` ${count}건`)), button), content);

const DELETED_KIND = { guide: '가이드', version: '가이드 버전', notice: '공지', link: '관련 사이트', sheet: '설정값 탭', inquiry: '문의', faq: '자주 묻는 질문' };
function trashPanel() {
  return lazyBox('/api/admin/trash', ({ items, keepDays }) => {
    const restore = async (t, btn) => {
      const effect = t.kind === 'version' ? '「버전 관리」 목록으로 돌아갑니다. 게시 중인 버전이 있으면 그대로 유지됩니다.' : '삭제하기 전 설정대로 돌아갑니다. 공개 중이던 항목은 사용자에게 바로 다시 보입니다.';
      if (!(await confirmDialog({ title: '복원', body: `「${t.title}」 을(를) 복원합니다. ${effect}`, okLabel: '복원' }))) return;
      await run(btn, async () => {
        await api('POST', `/api/admin/trash/${t.id}/restore`);
        await load();
        toast('복원했습니다.');
      });
    };
    const purge = async (t, btn) => {
      const body = t ? `「${t.title}」 을(를) 완전히 지웁니다. 되돌릴 수 없습니다.` : `휴지통에 있는 ${items.length}건을 모두 완전히 지웁니다. 되돌릴 수 없습니다.`;
      if (!(await confirmDialog({ title: t ? '영구 삭제' : '휴지통 비우기', body, okLabel: t ? '영구 삭제' : '모두 지우기', danger: true }))) return;
      await run(btn, async () => {
        await api('DELETE', '/api/admin/trash' + (t ? '/' + t.id : ''));
        await load();
        toast('완전히 지웠습니다.');
      });
    };
    const daysLeft = (t) => Math.max(0, Math.ceil((Date.parse(t.expiresAt) - Date.now()) / 86400000));
    const rows = items.map((t) =>
      h(
        'tr',
        {},
        h('td', { class: 'nowrap' }, DELETED_KIND[t.kind]),
        h('td', {}, t.title),
        h('td', { class: 'nowrap' }, t.size ? fmtSize(t.size) : '-'),
        h('td', { class: 'nowrap' }, fmtDate(t.at)),
        h('td', { class: 'nowrap' }, `${daysLeft(t)}일`),
        h('td', { class: 'right actions' }, h('button', { class: 'btn small', onclick: (e) => restore(t, e.currentTarget) }, '복원'), h('button', { class: 'btn small danger-text', onclick: (e) => purge(t, e.currentTarget) }, '영구 삭제'))
      )
    );
    return adminBlock(
      '휴지통',
      items.length,
      items.length > 0 && h('button', { class: 'btn small danger-text', onclick: (e) => purge(null, e.currentTarget) }, '휴지통 비우기'),
      h('p', { class: 'muted block-hint' }, `삭제한 항목은 ${keepDays}일 동안 보관한 뒤 자동으로 지워집니다.`),
      rows.length ? adminTable(['종류', '이름', '파일 크기', '삭제한 때', '남은 기간', '작업'], rows) : emptyBox('휴지통이 비어 있습니다.')
    );
  });
}

function auditPanel() {
  let query = '';
  let shown = 100;
  return lazyBox('/api/admin/audit', ({ items, total }) => {
    const box = h('div', {});
    const count = h('span', { class: 'muted', role: 'status' });
    const cells = (e) => [fmtDate(e.at), e.who, e.action, e.target, e.detail, e.ip];
    const draw = () => {
      const words = query.normalize('NFC').toLowerCase().split(/\s+/).filter(Boolean);
      const list = items.filter((e) => words.every((w) => cells(e).join('\n').normalize('NFC').toLowerCase().includes(w)));
      count.textContent = words.length ? `검색 결과 ${list.length}건` : total > items.length ? `전체 ${total}건 중 최근 ${items.length}건` : `전체 ${total}건`;
      const rows = list.slice(0, shown).map((e) => h('tr', {}, cells(e).map((v, i) => h('td', { class: i === 3 || i === 4 ? null : 'nowrap' }, v || '-'))));
      box.replaceChildren(
        ...[
          rows.length ? adminTable(['시각', '작업자', '한 일', '대상', '내용', '접속 IP'], rows) : emptyBox(words.length ? '검색 결과가 없습니다.' : '아직 기록이 없습니다.'),
          list.length > shown && h('p', { class: 'retry' }, h('button', { class: 'btn', onclick: () => ((shown += 200), draw()) }, `더 보기 (${list.length - shown}건 남음)`)),
        ].filter(Boolean)
      );
    };
    const search = h('input', { type: 'search', placeholder: '작업자, 한 일, 대상, IP 검색', 'aria-label': '작업 기록 검색', value: query, oninput: () => ((query = search.value), (shown = 100), draw()) });
    const csv = (e) =>
      run(e.currentTarget, async () => {
        const all = await api('GET', '/api/admin/audit?all=1');
        downloadCsv({ title: '작업 기록', columns: ['시각', '작업자', '한 일', '대상', '내용', '접속 IP'] }, all.items.map((x) => cells(x).map((v) => v || '')));
      });
    draw();
    return adminBlock('작업 기록', null, null, h('p', { class: 'muted block-hint' }, '작업자는 로그인할 때 직접 입력한 이름입니다. 본인 확인을 거친 것은 아니므로 접속 IP와 함께 보세요.'), h('div', { class: 'list-tools' }, search, count, h('button', { class: 'btn small', type: 'button', onclick: csv }, '엑셀용 파일(CSV) 받기')), box);
  });
}

const missingNote = (n) => (n ? ` 다만 첨부파일 ${n}개는 남아 있지 않아 열리지 않습니다.` : '');
function backupPanel() {
  return lazyBox('/api/admin/backups', (b) => {
    const old = !b.lastBackupAt || Date.now() - Date.parse(b.lastBackupAt) > 30 * 86400000;
    const download = (e) =>
      run(e.currentTarget, async () => {
        await api('GET', '/api/admin/backups'); // 로그인이 풀렸으면 여기서 로그인 창이 뜬다
        h('a', { href: '/api/admin/backup', download: '' }).click();
        toast('백업 파일을 만들어 내려받습니다. 끝날 때까지 브라우저를 닫지 마세요.');
      });
    const restore = async (s, btn) => {
      const ok = await confirmDialog({
        title: '보관본으로 복원',
        body: `가이드·공지·관련 사이트·설정값이 모두 ${fmtDate(s.at)} 상태로 바뀝니다. 그 뒤에 바꾼 내용은 사라지고, 문의와 답변만 남습니다. 지금 내용은 「복원 직전」 보관본으로 남겨 두므로 다시 되돌릴 수 있습니다.`,
        okLabel: '이 시점으로 복원',
        danger: true,
      });
      if (!ok) return;
      await run(btn, async () => {
        const { missing } = await api('POST', `/api/admin/backups/${s.name}/restore`);
        await load();
        toast('복원했습니다.' + missingNote(missing));
      });
    };
    const rows = b.snapshots.map((s) =>
      h(
        'tr',
        {},
        h('td', { class: 'nowrap' }, fmtDate(s.at)),
        h('td', { class: 'nowrap' }, s.kind === 'daily' ? '매일 자동' : h('span', { class: 'badge warn' }, '복원 직전')),
        h('td', { class: 'nowrap' }, fmtSize(s.size)),
        h('td', { class: 'right actions' }, h('button', { class: 'btn small', onclick: (e) => restore(s, e.currentTarget) }, '이 시점으로 복원'))
      )
    );
    const deploys = b.deploys.map((d, i) => h('tr', {}, h('td', { class: 'nowrap' }, h('span', {}, 'v' + d.version), i === 0 && h('span', { class: 'badge ok' }, '현재')), h('td', { class: 'nowrap' }, fmtDate(d.at)), h('td', { class: 'nowrap' }, d.builtAt ? fmtDate(d.builtAt) : '-')));
    return [
      adminBlock(
        '전체 백업',
        null,
        null,
        h(
          'div',
          { class: 'panel' },
          h('p', {}, '모든 내용과 첨부파일을 파일 하나(.tar)로 받습니다. 서버 저장소가 고장 나도 복구할 수 있도록 정기적으로 받아 다른 곳에 보관하세요.'),
          h('p', { class: 'muted' }, `첨부파일 ${b.files}개 (${fmtSize(b.size)}) · 마지막으로 받은 때: ${b.lastBackupAt ? fmtDate(b.lastBackupAt) : '없음'}`, old && !MOCK && h('span', { class: 'badge warn' }, '백업 필요')),
          h('div', { class: 'panel-actions' }, h('button', { class: 'btn primary', disabled: !!MOCK, onclick: download }, '전체 백업 받기'), h('button', { class: 'btn', disabled: !!MOCK, onclick: restoreDialog }, '백업 파일로 복원'))
        )
      ),
      adminBlock(
        '자동 보관',
        b.snapshots.length,
        null,
        h('p', { class: 'muted block-hint' }, `하루 한 번 내용을 자동으로 남기고 최근 ${b.keepDays}일치를 보관합니다. 잘못 수정했을 때 쓰는 용도이며, 서버와 같은 저장소에 있으므로 전체 백업을 대신하지는 않습니다.`),
        rows.length ? adminTable(['보관한 때', '구분', '크기', '작업'], rows) : emptyBox('아직 보관본이 없습니다.', MOCK ? '미리보기 모드에서는 백업을 지원하지 않습니다.' : '')
      ),
      deploys.length > 0 && adminBlock('배포 이력', deploys.length, null, adminTable(['버전', '배포한 때', '빌드한 때'], deploys)),
    ];
  });
}

// 서버 앞단의 업로드 제한에 걸리지 않도록 나누어 올린다
async function uploadBackup(file, onProgress) {
  let id = '';
  return sendInParts(file, onProgress, {
    begin: () => (id = ''),
    url: (offset) => '/api/admin/restore/upload?offset=' + offset + '&id=' + id,
    accept: (data) => {
      id = data.id;
      return data.received >= file.size && id;
    },
  });
}

function restoreDialog() {
  const input = h('input', { type: 'file', accept: '.tar' });
  const bar = h('progress', { max: 1, value: 0, hidden: true, 'aria-label': '업로드 진행률' });
  const m = openModal({
    title: '백업 파일로 복원',
    body: h('form', { class: 'form', onsubmit: (e) => e.preventDefault() }, field('백업 파일', input, '「전체 백업 받기」로 내려받은 .tar 파일을 고르세요. 다음 단계에서 내용을 확인한 뒤 복원합니다.', true), bar),
    actions: [
      { label: '취소', onclick: () => void m.cancel() },
      {
        label: '올리고 내용 확인',
        kind: 'primary',
        onclick: (btn) =>
          run(btn, async () => {
            const file = input.files[0];
            if (!file) throw new Error('백업 파일을 선택하세요.');
            if (!file.size) throw new Error('빈 파일입니다.');
            bar.hidden = false;
            try {
              const id = await uploadBackup(file, (p) => (bar.value = p));
              const info = await api('GET', '/api/admin/restore/' + id);
              const ok = await confirmDialog({
                title: '이 백업으로 복원할까요?',
                body: [
                  defs([
                    ['백업한 때', info.createdAt ? fmtDate(info.createdAt) : '알 수 없음'],
                    ['내용', `가이드 ${info.guides}개, 공지 ${info.notices}개, 관련 사이트 ${info.links}개, 설정값 탭 ${info.sheets}개, 자주 묻는 질문 ${info.faqs}개, 문의 ${info.inquiries}건`],
                    ['첨부파일', `${info.files}개`],
                  ]),
                  h('p', {}, '지금 사이트의 내용이 모두 이 백업으로 바뀝니다. 다만 그 뒤에 들어온 문의와 답변은 지우지 않고 합칩니다. 지금 내용은 「복원 직전」 보관본으로 남겨 둡니다. 관리자 비밀번호는 바뀌지 않습니다.'),
                ],
                okLabel: '복원',
                danger: true,
              });
              if (!ok) return void (await api('DELETE', '/api/admin/restore/' + id));
              const { missing } = await api('POST', `/api/admin/restore/${id}/apply`);
              m.close();
              await load();
              toast('복원했습니다.' + missingNote(missing));
            } finally {
              bar.hidden = true;
            }
          }),
      },
    ],
  });
}

const ADMIN_TABS = [
  ['', '게시물'],
  ['inquiries', '문의'],
  ['contacts', '담당자'],
  ['stats', '이용 현황'],
  ['trash', '휴지통'],
  ['backup', '백업·배포'],
  ['log', '작업 기록'],
];
let adminQuery = '';

// 오래 손대지 않은 가이드: 내용이 아직 맞는지 확인하도록 관리자에게만 알린다
const STALE_DAYS = 180;
const isStale = (g) => g.current && Date.now() - Date.parse(g.updatedAt) > STALE_DAYS * 86400000;
const staleBadge = (g) => isStale(g) && h('div', {}, h('span', { class: 'badge warn', title: '내용이 아직 맞는지 확인하세요' }, '6개월 이상 지남'));

function statsPanel() {
  return lazyBox('/api/admin/stats', ({ guides, days, since }) => {
    const byId = new Map(guides.map((s) => [s.id, s]));
    const list = state.guides.filter((g) => byId.has(g.id)).map((g) => ({ g, s: byId.get(g.id) }));
    list.sort((a, b) => b.s.recentViews - a.s.recentViews || b.s.recentDownloads - a.s.recentDownloads || b.s.views - a.s.views);
    const heads = ['가이드', '구분', `최근 ${days}일 조회`, `최근 ${days}일 다운로드`, '누적 조회', '누적 다운로드', '마지막 이용'];
    const cells = ({ g, s }) => [g.title, CATEGORY[g.category], s.recentViews, s.recentDownloads, s.views, s.downloads, s.lastAt ? fmtDate(s.lastAt) : '-'];
    const rows = list.map((x) => h('tr', {}, cells(x).map((v, i) => (i === 0 ? h('td', {}, h('a', { href: '#/guide/' + x.g.id }, v), staleBadge(x.g)) : h('td', { class: i >= 2 && i <= 5 ? 'num' : 'nowrap' }, typeof v === 'number' ? v.toLocaleString('ko-KR') : v)))));
    return adminBlock(
      '이용 현황',
      null,
      rows.length > 0 && h('button', { class: 'btn small', type: 'button', onclick: () => downloadCsv({ title: '이용 현황', columns: heads }, list.map((x) => cells(x).map(String))) }, '엑셀용 파일(CSV) 받기'),
      h('p', { class: 'muted block-hint' }, `${fmtDate(since).slice(0, 10)}부터 집계한 횟수입니다. 누가 봤는지는 기록하지 않으며, 관리자로 로그인한 상태의 이용은 빼고 셉니다.`),
      rows.length ? h('div', { class: 'table-wrap' }, h('table', { class: 'table' }, h('thead', {}, h('tr', {}, heads.map((t, i) => h('th', { scope: 'col', class: i >= 2 && i <= 5 ? 'right' : null }, t)))), h('tbody', {}, rows))) : emptyBox('등록된 가이드가 없습니다.')
    );
  });
}

function contactPanel() {
  const { items } = state.contacts;
  return adminBlock(
    ['담당자', items.length > 0 && h('span', { class: 'muted' }, ` ${items.length}명`)],
    null,
    h('button', { class: 'btn small primary', onclick: contactForm }, items.length ? '담당자 수정' : '+ 담당자 등록'),
    h('p', { class: 'muted block-hint' }, '모든 화면 맨 아래에 이 순서대로 표시됩니다. 로그인하지 않은 사용자에게도 보입니다.'),
    items.length ? h('div', { class: 'contact-table' }, adminTable(['팀', '이름', '전화번호'], items.map((c) => h('tr', {}, h('td', {}, c.team), h('td', {}, c.name), h('td', { class: 'nowrap' }, c.phone))))) : emptyBox('등록된 담당자가 없습니다.', '등록하면 사용자가 문의할 곳을 바로 찾을 수 있습니다.')
  );
}

const MAX_CONTACTS = 20;
function contactForm() {
  const { rev, items } = state.contacts;
  const rows = items.map((c) => ({ ...c }));
  if (!rows.length) rows.push({ team: '', name: '', phone: '' });
  const box = h('div', { class: 'contact-edit' });
  const focusOn = (i, key = 'team') => {
    const el = box.querySelector(`[data-contact="${i}:${key}"]`);
    if (el) el.focus();
  };
  const update = (i) => {
    draw();
    box.dispatchEvent(new Event('input', { bubbles: true })); // 작성 중으로 표시해 실수로 닫히지 않게 한다
    focusOn(i);
  };
  const swap = (a, b) => {
    [rows[a], rows[b]] = [rows[b], rows[a]];
    update(b);
  };
  const input = (i, key, label, max, extra) => field(label, h('input', { type: 'text', maxlength: max, value: rows[i][key], 'data-contact': `${i}:${key}`, oninput: (e) => (rows[i][key] = e.target.value), ...extra }));
  const tool = (icon, label, disabled, onclick, cls = '') => h('button', { class: 'btn small move' + cls, type: 'button', disabled, 'aria-label': label, title: label, onclick }, icon);
  const add = h('button', { class: 'btn small', type: 'button', onclick: () => (rows.push({ team: rows.length ? rows[rows.length - 1].team : '', name: '', phone: '' }), update(rows.length - 1), focusOn(rows.length - 1, 'name')) }, '+ 담당자 추가');
  const draw = () => {
    add.disabled = rows.length >= MAX_CONTACTS;
    box.replaceChildren(
      ...rows.map((_c, i) =>
        h(
          'div',
          { class: 'contact-row', role: 'group', 'aria-label': `${i + 1}번째 담당자` },
          input(i, 'team', '팀', 50),
          input(i, 'name', '이름', 30),
          input(i, 'phone', '전화번호', 40, { inputmode: 'tel', placeholder: '02-0000-0000' }),
          h('div', { class: 'contact-tools' }, tool('▲', `${i + 1}번째 담당자를 위로`, i === 0, () => swap(i, i - 1)), tool('▼', `${i + 1}번째 담당자를 아래로`, i === rows.length - 1, () => swap(i, i + 1)), tool('삭제', `${i + 1}번째 담당자 삭제`, false, () => (rows.splice(i, 1), update(Math.min(i, rows.length - 1))), ' danger-text'))
        )
      ),
      ...(rows.length ? [] : [h('p', { class: 'muted' }, '담당자가 없습니다. 이대로 저장하면 화면 아래에 표시되지 않습니다.')])
    );
  };
  draw();
  const m = openModal({
    title: '담당자 수정',
    wide: true,
    guard: true,
    body: [h('p', { class: 'hint' }, `모든 화면 맨 아래에 표시됩니다. ${MAX_CONTACTS}명까지 등록할 수 있습니다.`), box, add],
    actions: [
      { label: '취소', onclick: () => void m.cancel() },
      {
        label: '저장',
        kind: 'primary',
        onclick: (btn) =>
          run(btn, async () => {
            for (const [i, c] of rows.entries()) {
              const blank = ['team', 'name', 'phone'].filter((k) => !c[k].trim());
              if (!blank.length || blank.length === 3) continue;
              setTimeout(() => focusOn(i, blank[0]));
              throw new Error(`${i + 1}번째 담당자의 ${{ team: '팀을', name: '이름을', phone: '전화번호를' }[blank[0]]} 입력하세요.`);
            }
            await api('PUT', '/api/admin/contacts', { rev, items: rows });
            m.close();
            await load();
            toast('담당자를 저장했습니다.');
          }),
      },
    ],
  });
}
function adminPage(tab = '') {
  const active = ADMIN_TABS.some(([key]) => key === tab) ? tab : '';
  const panel = { inquiries: inquiryPanel, contacts: contactPanel, stats: statsPanel, trash: trashPanel, backup: backupPanel, log: auditPanel }[active] || contentPanel;
  return h(
    'section',
    {},
    pageHead('관리', '게시물, 문의, 담당자를 관리하고, 이용 현황·백업·작업 기록을 확인합니다.', h('div', { class: 'head-actions' }, h('button', { class: 'btn', onclick: menuForm }, '메뉴 이름'), h('button', { class: 'btn', onclick: passwordForm }, '비밀번호 변경'))),
    h(
      'nav',
      { class: 'subtabs', 'aria-label': '관리 메뉴' },
      ADMIN_TABS.map(([key, label]) => h('a', { href: '#/admin' + (key && '/' + key), class: 'subtab' + (key === active ? ' active' : ''), 'aria-current': key === active ? 'page' : null }, label, key === 'inquiries' && state.newInquiries > 0 && h('span', { class: 'count', title: '새 문의' }, state.newInquiries), key === 'backup' && state.backupDue && h('span', { class: 'badge warn', title: '최근 30일 안에 받은 전체 백업이 없습니다' }, '백업 필요')))
    ),
    panel()
  );
}

function menuForm() {
  const rows = Object.keys(MENUS).map((key) => {
    const x = state.menus.items[key] || {};
    const [name, desc] = MENUS[key];
    return { key, name: h('input', { type: 'text', maxlength: 20, value: x.name || '', placeholder: name }), desc: h('input', { type: 'text', maxlength: 100, value: x.desc || '', placeholder: desc }) };
  });
  const m = openModal({
    title: '메뉴 이름',
    wide: true,
    guard: true,
    body: textForm(
      h('p', { class: 'hint' }, '바꿀 칸만 입력하세요. 비워 두면 흐리게 보이는 기본값을 씁니다. 이름만 바뀌며, 등록한 내용과 주소는 그대로입니다.'),
      rows.map((r) => h('div', { class: 'row', role: 'group', 'aria-label': MENUS[r.key][0] }, field(MENUS[r.key][0] + ' → 새 이름', r.name), field('설명', r.desc)))
    ),
    actions: [
      { label: '취소', onclick: () => void m.cancel() },
      {
        label: '저장',
        kind: 'primary',
        onclick: (btn) =>
          run(btn, async () => {
            const names = ['관리', ...rows.map((r) => r.name.value.trim() || MENUS[r.key][0])].map((x) => x.toLowerCase());
            const twice = names.find((x, i) => names.indexOf(x) !== i);
            if (twice) throw new Error('메뉴 이름이 겹칩니다: ' + twice);
            // 기본값과 똑같이 적은 것은 바꾸지 않은 것으로 본다
            const own = (value, base) => (value.trim() === base ? '' : value.trim());
            const items = Object.fromEntries(rows.map((r) => [r.key, { name: own(r.name.value, MENUS[r.key][0]), desc: own(r.desc.value, MENUS[r.key][1]) }]));
            await api('PUT', '/api/admin/menus', { rev: state.menus.rev, items });
            m.close();
            await load();
            toast('메뉴 이름을 저장했습니다.');
          }),
      },
    ],
  });
}

function contentPanel() {
  const results = h('div', {});
  const draw = () => results.replaceChildren(...adminSections());
  const search = h('input', {
    type: 'search',
    placeholder: '제목, 파일명, 주소 검색',
    'aria-label': '관리 목록 검색',
    value: adminQuery,
    oninput: () => {
      adminQuery = search.value;
      draw();
    },
  });
  draw();
  const jump = (label, i) => h('button', { class: 'btn small', type: 'button', onclick: () => results.children[i].scrollIntoView() }, label);
  return h(
    'div',
    {},
    storageInfo(),
    h('div', { class: 'list-tools' }, search, h('span', { class: 'muted' }, '바로 가기'), jump(`가이드 ${state.guides.length}`, 0), jump(`공지 ${state.notices.length}`, 1), jump(`관련 사이트 ${state.links.length}`, 2)),
    results
  );
}

function adminSections() {
  const words = adminQuery.normalize('NFC').toLowerCase().split(/\s+/).filter(Boolean);
  const searching = words.length > 0;
  const match = (...texts) => {
    const text = texts.join(' ').normalize('NFC').toLowerCase();
    return words.every((w) => text.includes(w));
  };
  const section = (title, addLabel, onAdd, headers, rows, emptyText) =>
    h(
      'div',
      { class: 'admin-section' },
      h('div', { class: 'admin-section-head' }, h('h2', {}, title, h('span', { class: 'muted' }, ` ${rows.length}건`)), h('button', { class: 'btn small primary', onclick: onAdd }, addLabel)),
      rows.length
        ? h('div', { class: 'table-wrap' }, h('table', { class: 'table' }, h('thead', {}, h('tr', {}, headers.map((t) => h('th', { class: t === '작업' ? 'right' : null }, t)))), h('tbody', {}, rows)))
        : emptyBox(searching ? '검색 결과가 없습니다.' : emptyText)
    );
  const byCategory = Object.keys(CATEGORY).map((c) => state.guides.filter((g) => g.category === c));
  const fileNames = (v) => (v ? [v.file, ...v.attachments].filter(Boolean).map((f) => f.name) : []);
  const guideRows = byCategory.flat().filter((g) => match(g.title, g.description, ...fileNames(g.current))).map((g) => {
    const cur = g.current;
    return h(
      'tr',
      {},
      moveButtons('guides', g, byCategory.find((list) => list.includes(g)), searching),
      h('td', { class: 'nowrap' }, CATEGORY[g.category]),
      h('td', { class: 'title-cell' }, h('a', { href: '#/guide/' + g.id }, g.title)),
      h('td', {}, cur ? h('span', { class: 'badge version' }, cur.version) : h('span', { class: 'badge warn' }, '미게시'), g.hidden && h('span', { class: 'badge' }, '비공개')),
      h('td', {}, cur ? (cur.file ? cur.file.name : '외부 링크') : '-', cur && cur.attachments.length > 0 && h('div', { class: 'muted' }, `붙임 ${cur.attachments.length}개`)),
      h('td', {}, fmtDate(g.updatedAt), staleBadge(g)),
      h(
        'td',
        { class: 'right actions' },
        h('button', { class: 'btn small', onclick: () => versionForm(g) }, '새 버전'),
        h('button', { class: 'btn small', onclick: () => historyDialog(g) }, `버전 관리 (${g.versionCount || 0})`),
        h('button', { class: 'btn small', onclick: () => guideForm(g) }, '수정'),
        h('button', { class: 'btn small danger-text', onclick: () => deleteGuide(g) }, '삭제')
      )
    );
  });
  const noticeRows = state.notices.filter((n) => match(n.title, ...n.attachments.map((f) => f.name))).map((n) =>
    h(
      'tr',
      {},
      h('td', {}, n.title),
      h('td', {}, h('span', { class: 'badge ' + STATUS[n.status][1] }, STATUS[n.status][0]), n.popup && h('span', { class: 'badge' }, '팝업')),
      h('td', {}, period(n)),
      h('td', {}, n.attachments.length ? `${n.attachments.length}개` : '-'),
      h('td', { class: 'right actions' }, noticeButtons(n))
    )
  );
  const linkRows = state.links.filter((l) => match(...siteText(l))).map((l) =>
    h(
      'tr',
      {},
      moveButtons('links', l, state.links, searching),
      h('td', {}, l.title),
      h('td', { class: 'url' }, l.sites.map((x) => h('div', { class: 'site-url' }, envBadge(x.env), h('a', { href: x.url, target: '_blank', rel: 'noopener noreferrer' }, x.url)))),
      h('td', { class: 'right actions' }, h('button', { class: 'btn small', onclick: () => linkForm(l) }, '수정'), h('button', { class: 'btn small danger-text', onclick: () => deleteItem('links', l, '사이트 링크') }, '삭제'))
    )
  );
  return [
    section('가이드', '+ 가이드 추가', () => guideForm(null, 'user'), ['순서', '구분', '제목', '현재 버전', '본문 파일', '최근 변경', '작업'], guideRows, '등록된 가이드가 없습니다.'),
    section('공지', '+ 공지 등록', () => noticeForm(null), ['제목', '상태', '게시 기간', '첨부', '작업'], noticeRows, '등록된 공지가 없습니다.'),
    section('관련 사이트', '+ 사이트 추가', () => linkForm(null), ['순서', '이름', '주소', '작업'], linkRows, '등록된 사이트가 없습니다.'),
  ];
}

// ------------------------------------------------------------ 관련 사이트
// 서비스 하나가 한 줄. 운영·개발 주소를 늘 같은 자리에 나란히 두고 환경마다 색을 달리한다
const ENV = { prod: '운영', dev: '개발', stg: '검증', '': '구분 없음' };
const ENV_COLOR = { red: '빨강', orange: '주황', green: '초록', blue: '파랑', purple: '보라', gray: '회색' };
const envClass = (env) => 'env-' + (state.envColors[env] || 'gray');
const envBadge = (env) => env && h('span', { class: 'env-badge ' + envClass(env) }, ENV[env]);
const siteText = (l) => [l.title, l.description, ...l.sites.flatMap((x) => [x.url, x.note, ENV[x.env]])];

function linksPage() {
  const pairs = state.admin ? state.linkPairs || [] : [];
  // 검증은 쓰는 서비스가 있을 때만 자리를 만든다
  const columns = ['prod', 'dev', ...(state.links.some((l) => l.sites.some((x) => x.env === 'stg')) ? ['stg'] : [])];
  const tile = (l, x) =>
    h(
      'a',
      { class: 'site ' + (x.env ? envClass(x.env) : 'env-none'), href: x.url, target: '_blank', rel: 'noopener noreferrer', 'aria-label': [l.title, x.env && ENV[x.env], '새 창에서 열기'].filter(Boolean).join(' ') },
      h('span', { class: 'site-top' }, envBadge(x.env), h('b', {}, '열기 ↗')),
      h('span', { class: 'url' }, x.url),
      x.note && h('span', { class: 'site-note' }, x.note)
    );
  const row = (l) => {
    const plain = l.sites.find((x) => x.env === '');
    const envs = l.sites.some((x) => x.env);
    return h(
      'article',
      { class: 'card site-row' },
      h(
        'div',
        { class: 'site-line' },
        h('div', { class: 'site-name' }, h('h2', {}, l.title), l.description && h('p', { class: 'card-desc' }, l.description)),
        h(
          'div',
          { class: 'sites', style: '--columns: ' + columns.length },
          envs &&
            columns.map((env) => {
              const x = l.sites.find((s) => s.env === env);
              return x ? tile(l, x) : h('div', { class: 'site empty-site' }, ENV[env] + ' 주소 없음');
            }),
          plain && tile(l, plain)
        )
      ),
      state.admin &&
        h('div', { class: 'admin-bar' }, h('button', { class: 'btn small', onclick: () => linkForm(l) }, '수정'), h('button', { class: 'btn small danger-text', onclick: () => deleteItem('links', l, '사이트 링크') }, '삭제'))
    );
  };
  return h(
    'section',
    {},
    pageHead(
      menuName('links'),
      menuDesc('links'),
      state.admin && h('div', { class: 'head-actions' }, h('button', { class: 'btn', onclick: envColorForm }, '환경 색상'), h('button', { class: 'btn primary', onclick: () => linkForm(null) }, '+ 사이트 추가'))
    ),
    pairs.length > 0 && h('div', { class: 'note pair-note' }, h('span', {}, '이름이 같은 운영·개발 사이트가 따로 등록되어 있습니다. (' + pairs.map((p) => p.title).join(', ') + ')'), h('button', { class: 'btn small', onclick: () => pairLinks(pairs) }, '한 줄로 묶기')),
    state.links.length ? h('div', { class: 'stack' }, state.links.map(row)) : emptyBox('등록된 사이트가 없습니다.')
  );
}

async function pairLinks(pairs) {
  const ok = await confirmDialog({
    title: '운영·개발 사이트 묶기',
    body: [
      h('p', {}, '아래 사이트를 서비스 하나로 합칩니다. 기존 설명은 환경별 메모로 옮기고, 원래 항목은 휴지통에 30일 동안 남습니다.'),
      defs(pairs.map((p) => [p.title, p.items.map((x) => ENV[x.env] + ': ' + x.title).join('\n')])),
    ],
    okLabel: '묶기',
  });
  if (!ok) return;
  await run(null, async () => {
    await api('POST', '/api/admin/links/pair', {});
    await load();
    toast('운영·개발 사이트를 한 줄로 묶었습니다.');
  });
}

function envColorForm() {
  const picked = { ...state.envColors };
  const line = (env) => {
    const preview = h('span', {});
    const show = () => ((preview.className = 'env-badge env-' + picked[env]), (preview.textContent = ENV[env]));
    show();
    return h(
      'fieldset',
      { class: 'swatches' },
      h('legend', {}, preview),
      Object.entries(ENV_COLOR).map(([key, label]) => h('label', { class: 'swatch' }, h('input', { type: 'radio', name: 'color-' + env, value: key, checked: picked[env] === key, onchange: () => ((picked[env] = key), show()) }), h('span', { class: 'dot env-' + key }), label))
    );
  };
  const m = openModal({
    title: '환경 색상',
    guard: true,
    body: textForm(h('p', { class: 'hint' }, '관련 사이트의 모든 서비스에 같은 색을 씁니다. 색만으로 헷갈리지 않도록 환경 이름은 항상 함께 표시됩니다.'), ['prod', 'dev', 'stg'].map(line)),
    actions: [
      { label: '취소', onclick: () => void m.cancel() },
      {
        label: '저장',
        kind: 'primary',
        onclick: (btn) =>
          run(btn, async () => {
            if (new Set([picked.prod, picked.dev, picked.stg]).size < 3) throw new Error('환경마다 다른 색을 고르세요.');
            await api('PUT', '/api/admin/env-colors', picked);
            m.close();
            await load();
            toast('환경 색상을 바꿨습니다.');
          }),
      },
    ],
  });
}

function linkForm(l) {
  const title = h('input', { type: 'text', maxlength: 100, placeholder: '예: RDI 사이트', value: l ? l.title : '' });
  const desc = h('input', { type: 'text', maxlength: 300, value: l ? l.description : '' });
  const inputs = Object.keys(ENV).map((env) => {
    const x = (l && l.sites.find((s) => s.env === env)) || { url: '', note: '' };
    return { env, url: h('input', { type: 'url', maxlength: 2000, placeholder: 'https://', value: x.url }), note: h('input', { type: 'text', maxlength: 300, value: x.note }) };
  });
  const m = openModal({
    title: l ? '사이트 수정' : '사이트 추가',
    guard: true,
    wide: true,
    body: textForm(
      field('사이트 이름', title, '「운영」, 「개발」은 빼고 서비스 이름만 적으세요.', true),
      field('설명', desc, '운영과 개발에 공통인 내용 (선택)'),
      h('p', { class: 'hint' }, '아래 주소는 하나 이상 입력하세요. 운영·개발 구분이 없는 사이트는 「구분 없음」에 적습니다.'),
      inputs.map((x) => h('div', { class: 'row', role: 'group', 'aria-label': ENV[x.env] }, field([envBadge(x.env) || ENV[''], ' 주소'], x.url), field([envBadge(x.env) || ENV[''], ' 메모'], x.note)))
    ),
    actions: [
      { label: '취소', onclick: () => void m.cancel() },
      {
        label: '저장',
        kind: 'primary',
        onclick: (btn) =>
          run(btn, async () => {
            const lost = inputs.find((x) => x.note.value.trim() && !x.url.value.trim());
            if (lost) throw new Error(ENV[lost.env] + ' 메모를 저장하려면 주소도 입력하세요.');
            const sites = inputs.filter((x) => x.url.value.trim()).map((x) => ({ env: x.env, url: fullUrl(x.url.value), note: x.note.value }));
            const body = { title: title.value, sites, description: desc.value, rev: l ? l.rev : undefined };
            await (l ? api('PUT', '/api/admin/links/' + l.id, body) : api('POST', '/api/admin/links', body));
            m.close();
            await load();
            toast('저장했습니다.');
          }),
      },
    ],
  });
}

async function deleteItem(kind, item, label) {
  const ok = await confirmDialog({ title: `${label} 삭제`, body: `「${item.title}」 을(를) 삭제합니다. ${TRASH_NOTE}`, okLabel: '삭제', danger: true });
  if (!ok) return;
  await run(null, async () => {
    await api('DELETE', `/api/admin/${kind}/${item.id}`);
    await load();
    toast('삭제했습니다.');
  });
}

// ------------------------------------------------------------ 설정값 (탭마다 표 하나)
const DEFAULT_COLUMNS = ['서비스명', 'FOS 이미지 경로', '결과파일 경로', '서비스코드'];
const MAX_COLUMNS = 30;
const MAX_ROWS = 1000;
let sheetQuery = '';

// HTTP 접속에서는 navigator.clipboard 를 쓸 수 없어 예전 방식으로 대신한다
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const area = h('textarea', { class: 'offscreen', value: text });
    document.body.append(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    if (!ok) return toast('복사하지 못했습니다. 값을 직접 선택해 복사하세요.', true);
  }
  toast('복사했습니다.');
}

// 엑셀 클립보드(탭 구분) 해석. 줄바꿈이 든 칸은 따옴표로 묶여 오며, 줄바꿈을 그대로 둔 채 한 칸에 넣는다.
function parseClipboard(text) {
  const rows = [[]];
  const re = /(?:"((?:[^"]|"")*)"(?=[\t\n]|$)|([^\t\n]*))(\t|\n|$)/gy;
  let m;
  while ((m = re.exec(text))) {
    rows[rows.length - 1].push((m[1] !== undefined ? m[1].replace(/""/g, '"') : m[2]).trim());
    if (m[3] === '') break;
    if (m[3] === '\n') rows.push([]);
  }
  return rows;
}

// 엑셀이 0012 를 12 로, 긴 숫자를 지수로, = 나 - 로 시작하는 값을 수식으로 바꾸지 않도록 문자로 지정한다
const excelText = (v) => (v.length <= 250 && (/^0\d+$/.test(v) || /^\d{12,}$/.test(v) || /^[=+\-@]/.test(v)) ? `="${v.replace(/"/g, '""')}"` : v);

function downloadCsv(s, rows) {
  const line = (cells) => cells.map(excelText).map((v) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v)).join(',');
  // 맨 앞 BOM: 엑셀에서 한글이 깨지지 않게 한다
  const blob = new Blob(['\ufeff' + [s.columns, ...rows].map(line).join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const a = h('a', { href: URL.createObjectURL(blob), download: `${s.title.replace(/[\\/:*?"<>|]/g, '_')}_${fmtDate(new Date().toISOString()).slice(0, 10)}.csv` });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  toast('다운로드를 시작했습니다. 엑셀에서 열 수 있습니다.');
}

function settingsPage(id) {
  const s = state.sheets.find((x) => x.id === id) || state.sheets[0];
  const head = pageHead(menuName('settings'), menuDesc('settings'), state.admin && h('button', { class: 'btn primary', onclick: () => sheetForm(null) }, '+ 탭 추가'));
  if (!s && !state.admin)
    return h(
      'section',
      {},
      head,
      h('div', { class: 'empty' }, h('strong', {}, '관리자 로그인이 필요합니다.'), h('p', {}, '지금은 모두에게 공개된 설정값이 없습니다. 관리자로 로그인하면 표를 보고 수정할 수 있습니다.'), h('p', { class: 'retry' }, h('button', { class: 'btn primary', onclick: () => (state.previewing ? viewAsUser(false) : loginDialog()) }, state.previewing ? '관리자 모드로 돌아가기' : '관리자 로그인')))
    );
  if (!s) return h('section', {}, head, emptyBox('등록된 설정값이 없습니다.', '「탭 추가」로 첫 표를 만들어 보세요.'));

  const tabs = h(
    'nav',
    { class: 'subtabs', 'aria-label': '설정값 탭' },
    state.sheets.map((x) => h('a', { href: '#/settings/' + x.id, class: 'subtab' + (x === s ? ' active' : ''), 'aria-current': x === s ? 'page' : null }, x.title, state.admin && !x.public && h('span', { class: 'badge' }, '비공개')))
  );
  const i = state.sheets.indexOf(s);
  const move = (step, icon, label, disabled) => h('button', { class: 'btn small', type: 'button', disabled, 'data-move': `${s.id}:${step}`, 'aria-label': `${s.title} 탭 ${label}`, onclick: () => moveItem('sheets', s, state.sheets, step) }, icon);
  const bar =
    state.admin &&
    h(
      'div',
      { class: 'admin-bar sheet-bar' },
      h('button', { class: 'btn small primary', onclick: () => sheetEditor(s) }, '표 수정 (행·열 추가)'),
      h('button', { class: 'btn small', onclick: () => sheetForm(s) }, '탭 이름·공개 설정'),
      h('button', { class: 'btn small', onclick: () => sheetHistory(s) }, '이전 내용'),
      move(-1, '◀ 탭 앞으로', '앞으로', i === 0),
      move(1, '탭 뒤로 ▶', '뒤로', i === state.sheets.length - 1),
      h('button', { class: 'btn small danger-text', onclick: () => deleteSheet(s) }, '탭 삭제')
    );

  const count = h('span', { class: 'muted', role: 'status' });
  const box = h('div', {});
  let shown = s.rows;
  const draw = () => {
    // 값이 없는 탭에는 검색창이 없으므로 다른 탭에서 입력한 검색어를 적용하지 않는다
    const words = (s.rows.length ? sheetQuery : '').normalize('NFC').toLowerCase().split(/\s+/).filter(Boolean);
    shown = s.rows.filter((r) => words.every((w) => r.join('\n').normalize('NFC').toLowerCase().includes(w)));
    count.textContent = words.length ? `검색 결과 ${shown.length}건` : `전체 ${s.rows.length}건`;
    box.replaceChildren(
      shown.length
        ? h(
            'div',
            { class: 'table-wrap sheet', tabindex: 0, role: 'region', 'aria-label': `${s.title} 표` },
            h(
              'table',
              { class: 'table' },
              h('thead', {}, h('tr', {}, s.columns.map((c) => h('th', { scope: 'col' }, c)))),
              h('tbody', {}, shown.map((r) => h('tr', {}, r.map((v, j) => h('td', {}, v ? h('div', { class: 'cell' }, h('span', {}, v), h('button', { class: 'copy', type: 'button', 'aria-label': `${s.columns[j]} 복사`, title: '복사', onclick: () => copyText(v) }, '복사')) : h('span', { class: 'muted' }, '-'))))))
            )
          )
        : words.length
          ? emptyBox('검색 결과가 없습니다.', '다른 검색어로 찾아보세요.')
          : emptyBox('아직 입력된 값이 없습니다.', state.admin ? '「표 수정」을 눌러 서비스를 추가하세요. 엑셀에서 복사해 붙여 넣을 수도 있습니다.' : '')
    );
  };
  const search = h('input', {
    type: 'search',
    placeholder: '서비스명, 경로, 코드 검색',
    'aria-label': '설정값 검색',
    value: sheetQuery,
    oninput: () => {
      sheetQuery = search.value;
      draw();
    },
  });
  draw();
  return h(
    'section',
    {},
    head,
    tabs,
    bar,
    s.rows.length > 0 && h('div', { class: 'list-tools' }, search, count, h('button', { class: 'btn small', type: 'button', onclick: () => downloadCsv(s, shown) }, '엑셀용 파일(CSV) 받기')),
    box,
    h('p', { class: 'muted sheet-date' }, `최근 수정 ${fmtDate(s.updatedAt)}`)
  );
}

function sheetForm(s) {
  const title = h('input', { type: 'text', maxlength: 50, value: s ? s.title : '' });
  const open = h('input', { type: 'checkbox', checked: s ? s.public : false });
  const m = openModal({
    title: s ? '탭 이름·공개 설정' : '설정값 탭 추가',
    guard: true,
    body: h(
      'form',
      { class: 'form', onsubmit: (e) => e.preventDefault() },
      field('탭 이름', title, '예) 서비스 설정, 운영 서버, 개발 서버', true),
      h('div', { class: 'field' }, h('label', { class: 'check' }, open, ' 사용자 화면에 공개'), h('span', { class: 'hint' }, '끄면 관리자에게만 보입니다. 공개하면 접속하는 누구나 볼 수 있으니 비밀번호나 인증키는 적지 마세요.')),
      !s && h('p', { class: 'hint' }, `처음에는 ${DEFAULT_COLUMNS.join(', ')} 열로 만들어지고, 다음 화면에서 바로 바꿀 수 있습니다.`)
    ),
    actions: [
      { label: '취소', onclick: () => void m.cancel() },
      {
        label: s ? '저장' : '추가하고 표 작성하기',
        kind: 'primary',
        onclick: (btn) =>
          run(btn, async () => {
            const body = { title: title.value, public: open.checked };
            const saved = await (s ? api('PUT', '/api/admin/sheets/' + s.id, body) : api('POST', '/api/admin/sheets', { ...body, columns: DEFAULT_COLUMNS }));
            m.close();
            sheetQuery = '';
            if (!s) history.replaceState(null, '', '#/settings/' + saved.id);
            await load();
            if (s) toast('저장했습니다.');
            else sheetEditor(saved);
          }),
      },
    ],
  });
}

async function deleteSheet(s) {
  const ok = await confirmDialog({ title: '설정값 탭 삭제', body: `「${s.title}」 탭과 안에 있는 ${s.rows.length}개 행을 모두 삭제합니다. ${TRASH_NOTE}`, okLabel: '삭제', danger: true });
  if (!ok) return;
  await run(null, async () => {
    await api('DELETE', '/api/admin/sheets/' + s.id);
    await load();
    toast('삭제했습니다.');
  });
}

// 저장하기 전 내용 목록. 고르면 편집 창에 불러오고, 확인한 뒤 저장해야 반영된다
async function sheetHistory(s) {
  await run(null, async () => {
    const { history } = await api('GET', `/api/admin/sheets/${s.id}/history`);
    const m = openModal({
      title: `이전 내용 — ${s.title}`,
      wide: true,
      body: history.length
        ? [
            h('p', { class: 'muted' }, '표를 저장할 때마다 바뀌기 전 내용을 최근 10개까지 보관합니다. 불러온 뒤 내용을 확인하고 「저장」을 눌러야 되돌려집니다.'),
            h('table', { class: 'table' }, h('thead', {}, h('tr', {}, h('th', {}, '저장했던 때'), h('th', {}, '크기'), h('th', {}, '첫 번째 행'), h('th', { class: 'right' }, '작업'))), h('tbody', {}, history.map((x) => h('tr', {}, h('td', { class: 'nowrap' }, fmtDate(x.at)), h('td', { class: 'nowrap' }, `${x.rows.length}행 · ${x.columns.length}열`), h('td', {}, x.rows[0].filter(Boolean).slice(0, 2).join(' · ').slice(0, 80)), h('td', { class: 'right actions' }, h('button', { class: 'btn small', onclick: () => (m.close(), sheetEditor(s, x)) }, '불러오기')))))),
          ]
        : emptyBox('보관된 이전 내용이 없습니다.', '표를 수정해 저장하면 바뀌기 전 내용이 여기에 남습니다.'),
      actions: [{ label: '닫기', onclick: () => m.close() }],
    });
  });
}

// 표 편집: 열·행 추가/삭제/순서 변경과 값 입력을 한 창에서 하고, 저장을 눌러야 반영된다
function sheetEditor(s, old) {
  const columns = (old || s).columns.slice();
  const rows = (old || s).rows.map((r) => r.slice());
  const addRow = () => rows.push(columns.map(() => ''));
  if (!rows.length) addRow();
  const box = h('div', { class: 'sheet-edit' });
  const changed = () => box.dispatchEvent(new Event('input', { bubbles: true }));
  const focusOn = (sel) => {
    const el = box.querySelector(sel);
    if (el) el.focus();
  };
  const swap = (list, a, b) => ([list[a], list[b]] = [list[b], list[a]]);
  const update = (sel) => {
    draw();
    changed();
    if (sel) focusOn(sel);
  };
  const tool = (icon, label, disabled, onclick, extra = {}) => h('button', { class: 'btn small move', type: 'button', 'aria-label': label, title: label, disabled, onclick, ...extra }, icon);

  const newColumn = () => {
    if (columns.length >= MAX_COLUMNS) return toast(`열은 ${MAX_COLUMNS}개까지 만들 수 있습니다.`, true);
    columns.push('');
    rows.forEach((r) => r.push(''));
    update(`[data-col="${columns.length - 1}"]`);
  };
  const newRow = () => {
    if (rows.length >= MAX_ROWS) return toast(`행은 ${MAX_ROWS}개까지 만들 수 있습니다.`, true);
    addRow();
    update(`[data-cell="${rows.length - 1}:0"]`);
  };
  const moveColumn = (j, step) => {
    swap(columns, j, j + step);
    rows.forEach((r) => swap(r, j, j + step));
    update(`[data-col="${j + step}"]`);
  };
  const removeColumn = async (j) => {
    if (columns.length === 1) return toast('열은 1개 이상 있어야 합니다.', true);
    const used = rows.filter((r) => r[j].trim()).length;
    if (used && !(await confirmDialog({ title: '열 삭제', body: `「${columns[j] || '이름 없는 열'}」 열과 입력된 값 ${used}개를 지웁니다. 저장한 뒤에는 「이전 내용」에서 되돌릴 수 있습니다.`, okLabel: '열 삭제', danger: true }))) return;
    columns.splice(j, 1);
    rows.forEach((r) => r.splice(j, 1));
    update(`[data-col="${Math.min(j, columns.length - 1)}"]`);
  };

  // 엑셀에서 복사한 여러 칸을 붙여 넣으면 해당 칸부터 차례로 채운다.
  // 표가 아닌 여러 줄 글(메모장 등)은 나누지 않고 그 칸에 줄바꿈째 넣는다
  const paste = (e, i, j) => {
    const text = e.clipboardData.getData('text/plain').replace(/\r\n?/g, '\n').replace(/\n$/, '');
    if (!text.includes('\t') && !(text.includes('\n') && /<table/i.test(e.clipboardData.getData('text/html')))) return;
    e.preventDefault();
    let cut = false;
    parseClipboard(text).forEach((line, y) => {
      if (i + y >= MAX_ROWS) return (cut = true);
      while (rows.length <= i + y) addRow();
      line.forEach((v, x) => {
        if (j + x < columns.length) rows[i + y][j + x] = v;
        else if (v) cut = true;
      });
    });
    update(`[data-cell="${i}:${j}"]`);
    if (cut) toast('표보다 큰 내용은 넣지 못했습니다. 열을 먼저 추가한 뒤 다시 붙여 넣으세요.', true);
  };
  // Enter 는 칸 안에서 줄바꿈, Ctrl+Enter 는 아래 행으로 이동
  const cellKey = (e, i, j) => {
    if (e.key !== 'Enter' || !(e.ctrlKey || e.metaKey) || e.isComposing) return;
    e.preventDefault();
    if (i + 1 < rows.length) focusOn(`[data-cell="${i + 1}:${j}"]`);
    else newRow();
  };

  const lineCount = (v) => v.split('\n').length;
  const typeCell = (e, i, j) => {
    rows[i][j] = e.target.value;
    e.target.rows = lineCount(e.target.value); // 줄 수만큼 칸을 늘린다
  };

  const draw = () => {
    const left = box.scrollLeft;
    const top = box.scrollTop;
    box.replaceChildren(
      h(
        'table',
        { class: 'table' },
        h(
          'thead',
          {},
          h(
            'tr',
            {},
            h('th', { class: 'row-tools' }, '행'),
            columns.map((c, j) =>
              h(
                'th',
                {},
                h('input', { type: 'text', maxlength: 50, value: c, placeholder: '열 이름', 'aria-label': `${j + 1}번째 열 이름`, 'data-col': j, oninput: (e) => (columns[j] = e.target.value) }),
                h('div', { class: 'col-tools' }, tool('◀', '열을 왼쪽으로', j === 0, () => moveColumn(j, -1)), tool('▶', '열을 오른쪽으로', j === columns.length - 1, () => moveColumn(j, 1)), tool('삭제', `${c || '이름 없는'} 열 삭제`, false, () => removeColumn(j), { class: 'btn small move danger-text' }))
              )
            )
          )
        ),
        h(
          'tbody',
          {},
          rows.map((r, i) =>
            h(
              'tr',
              {},
              h(
                'td',
                { class: 'row-tools' },
                h('span', { class: 'muted' }, i + 1),
                tool('▲', `${i + 1}번째 행을 위로`, i === 0, () => (swap(rows, i, i - 1), update(`[data-cell="${i - 1}:0"]`))),
                tool('▼', `${i + 1}번째 행을 아래로`, i === rows.length - 1, () => (swap(rows, i, i + 1), update(`[data-cell="${i + 1}:0"]`))),
                tool('삭제', `${i + 1}번째 행 삭제`, false, () => (rows.splice(i, 1), rows.length || addRow(), update(`[data-cell="${Math.min(i, rows.length - 1)}:0"]`)), { class: 'btn small move danger-text' })
              ),
              r.map((v, j) => h('td', {}, h('textarea', { rows: lineCount(v), wrap: 'off', maxlength: 2000, value: v, title: v, 'aria-label': `${i + 1}번째 행 ${columns[j] || j + 1 + '번째 열'}`, 'data-cell': `${i}:${j}`, oninput: (e) => typeCell(e, i, j), onpaste: (e) => paste(e, i, j), onkeydown: (e) => cellKey(e, i, j) })))
            )
          )
        )
      )
    );
    box.scrollLeft = left;
    box.scrollTop = top;
  };
  draw();

  const m = openModal({
    title: old ? `이전 내용 불러오기 — ${s.title} (${fmtDate(old.at)})` : `표 수정 — ${s.title}`,
    wide: 'xl',
    guard: true,
    body: [
      h('div', { class: 'sheet-tools' }, h('button', { class: 'btn small', type: 'button', onclick: newRow }, '+ 행 추가'), h('button', { class: 'btn small', type: 'button', onclick: newColumn }, '+ 열 추가'), h('span', { class: 'hint' }, '칸 안에서 Enter를 누르면 줄이 바뀌고, Ctrl+Enter를 누르면 아래 행으로 이동합니다. 엑셀에서 여러 칸을 복사해 붙여 넣을 수 있습니다. 「저장」을 눌러야 반영되고, 빈 행은 저장되지 않습니다.')),
      box,
    ],
    actions: [
      { label: '취소', onclick: () => void m.cancel() },
      {
        label: '저장',
        kind: 'primary',
        onclick: (btn) =>
          run(btn, async () => {
            const blank = columns.findIndex((c) => !c.trim());
            if (blank >= 0) {
              setTimeout(() => focusOn(`[data-col="${blank}"]`));
              throw new Error(`${blank + 1}번째 열의 이름을 입력하세요.`);
            }
            await api('PUT', `/api/admin/sheets/${s.id}/table`, { rev: s.rev, columns, rows });
            m.close();
            await load();
            toast('저장했습니다.');
          }),
      },
    ],
  });
  if (old) m.dirty = true; // 저장하지 않고 닫으면 확인한다
  focusOn('[data-cell="0:0"]');
}

// ------------------------------------------------------------ 공지
const STATUS = { active: ['게시중', 'ok'], scheduled: ['예정', 'warn'], ended: ['종료', 'off'] };
const period = (n) => (n.startAt || n.endAt ? `${n.startAt ? fmtDate(n.startAt) : '즉시'} ~ ${n.endAt ? fmtDate(n.endAt) : '계속'}` : '상시 게시');

const attachmentList = (files) =>
  files.length > 0 &&
  h('ul', { class: 'attachments' }, files.map((f) => h('li', {}, h('a', { href: fileUrl(f, true), download: dlName(f) }, f.name), h('span', { class: 'muted' }, ' ' + fmtSize(f.size)))));

const noticeOpen = new Map(); // 펼치거나 접은 상태를 다시 그린 뒤에도 유지한다
let noticeQuery = '';
function noticesPage() {
  const box = h('div', {});
  const draw = () => {
    const words = (state.notices.length ? noticeQuery : '').normalize('NFC').toLowerCase().split(/\s+/).filter(Boolean);
    const list = state.notices.filter((n) => words.every((w) => [n.title, n.body, ...n.attachments.map((f) => f.name)].join('\n').normalize('NFC').toLowerCase().includes(w)));
    const now = list.filter((n) => n.status !== 'ended');
    const past = list.filter((n) => n.status === 'ended');
    const few = now.length <= 3;
    box.replaceChildren(
      ...[
        now.length ? noticeList(now, (_n, i) => few || i === 0) : words.length ? !past.length && emptyBox('검색 결과가 없습니다.', '다른 검색어로 찾아보세요.') : emptyBox('게시 중인 공지가 없습니다.'),
        past.length > 0 && h('h2', { class: 'past-head' }, '지난 공지', h('span', { class: 'muted' }, ` ${past.length}건`)),
        past.length > 0 && noticeList(past, () => false),
      ].filter(Boolean)
    );
  };
  const search = h('input', { type: 'search', placeholder: '제목, 내용, 첨부파일명 검색', 'aria-label': '공지 검색', value: noticeQuery, oninput: () => ((noticeQuery = search.value), draw()) });
  draw();
  return h(
    'section',
    {},
    pageHead(menuName('notices'), menuDesc('notices'), state.admin && h('button', { class: 'btn primary', onclick: () => noticeForm(null) }, '+ 공지 등록')),
    state.notices.length > 0 && h('div', { class: 'list-tools' }, search),
    box
  );
}

const noticeList = (list, openFirst) =>
        h(
          'div',
          { class: 'stack' },
          list.map((n, i) =>
            h(
              'article',
              { class: 'card notice', 'data-notice': n.id },
              h(
                'details',
                { class: 'card-main', open: (noticeOpen.has(n.id) ? noticeOpen.get(n.id) : openFirst(n, i)) ? '' : null, ontoggle: (e) => noticeOpen.set(n.id, e.currentTarget.open) },
                h(
                  'summary',
                  {},
                  h('div', { class: 'card-top' },
                  h('h2', {}, n.title),
                  newBadge(n.status === 'active' && (n.startAt || n.createdAt)),
                  state.admin && h('span', { class: 'badge ' + STATUS[n.status][1] }, STATUS[n.status][0]),
                  state.admin && n.popup && h('span', { class: 'badge' }, '팝업'),
                  state.admin && n.status === 'ended' && !n.archive && h('span', { class: 'badge' }, '사용자에게 숨김')
                  ),
                  h('div', { class: 'card-meta' }, state.admin ? `게시 기간: ${period(n)}` : `${fmtDate(n.startAt || n.createdAt)} 게시`, n.attachments.length > 0 && ` · 첨부 ${n.attachments.length}개`)
                ),
                markdown(n.body, n.attachments),
                attachmentList(n.attachments)
              ),
              state.admin &&
                h('div', { class: 'admin-bar' }, noticeButtons(n))
            )
          )
        );

// 공지 내용 입력: 문법을 몰라도 쓸 수 있게 버튼과 미리보기를 둔다
function noticeEditor(area, files) {
  area.setAttribute('aria-label', '내용');
  const wrap = (before, after, sample) => {
    const { selectionStart: a, selectionEnd: b, value } = area;
    const text = value.slice(a, b) || sample;
    area.setRangeText(before + text + after, a, b);
    area.focus();
    area.setSelectionRange(a + before.length, a + before.length + text.length);
    area.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const list = () => {
    const { selectionStart: a, selectionEnd: b, value } = area;
    const from = value.lastIndexOf('\n', a - 1) + 1;
    const lines = value.slice(from, b) || '항목';
    const text = lines.split('\n').map((l) => '- ' + l).join('\n');
    area.setRangeText(text, from, Math.max(b, from), 'end');
    area.focus();
    area.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const preview = h('div', { class: 'notice-preview', hidden: true });
  const tool = (label, onclick) => h('button', { class: 'btn small', type: 'button', onclick }, label);
  const tools = [tool('굵게', () => wrap('**', '**', '굵은 글자')), tool('목록', list), tool('링크', () => wrap('[', '](https://)', '표시할 글자'))];
  const toggle = tool('미리보기', () => {
    const show = preview.hidden;
    if (show) preview.replaceChildren(area.value.trim() ? markdown(area.value, files()) : h('p', { class: 'muted' }, '입력한 내용이 없습니다.'));
    preview.hidden = !show;
    area.hidden = show;
    tools.forEach((b) => (b.disabled = show));
    toggle.textContent = show ? '계속 입력' : '미리보기';
  });
  return h('div', { class: 'field' }, h('span', { class: 'field-label' }, '내용'), h('div', { class: 'editor-tools' }, tools, toggle), area, preview, h('span', { class: 'hint' }, '글자를 선택하고 버튼을 누르면 꾸밀 수 있습니다. 줄바꿈은 입력한 대로 표시됩니다.'));
}

function noticeForm(n) {
  const title = h('input', { type: 'text', maxlength: 100, value: n ? n.title : '' });
  const body = h('textarea', { rows: 7, maxlength: 10000 }, n ? n.body : '');
  const files = () => attach.files().filter((f) => f.id);
  const startAt = h('input', { type: 'datetime-local', value: n ? toLocalInput(n.startAt) : '' });
  const endAt = h('input', { type: 'datetime-local', value: n ? toLocalInput(n.endAt) : '' });
  const popup = h('input', { type: 'checkbox', checked: n ? n.popup : true });
  const archive = h('input', { type: 'checkbox', checked: n ? n.archive : true });
  const attach = attachmentPicker(n ? n.attachments : [], { label: '첨부파일', max: 10, hint: '' });
  const progress = h('progress', { max: 1, value: 0, hidden: true });

  const m = openModal({
    title: n ? '공지 수정' : '공지 등록',
    guard: true,
    wide: true,
    body: h(
      'form',
      { class: 'form', onsubmit: (e) => e.preventDefault() },
      field('제목', title, null, true),
      noticeEditor(body, files),
      h('div', { class: 'row' }, field('게시 시작', startAt, '비우면 즉시 게시'), field('게시 종료', endAt, '비우면 계속 게시')),
      h('label', { class: 'check' }, popup, ' 접속 시 팝업으로 띄우기 (게시 기간 동안)'),
      h('label', { class: 'check' }, archive, ' 게시 기간이 끝나도 「지난 공지」에 남기기'),
      attach.node,
      progress
    ),
    actions: [
      { label: '취소', onclick: () => void m.cancel() },
      {
        label: '저장',
        kind: 'primary',
        onclick: (btn) =>
          run(btn, async () => {
            if (!title.value.trim()) throw new Error('제목을 입력하세요.');
            attach.check();
            progress.hidden = attach.pendingCount() === 0;
            const ids = await attach.ids((p) => (progress.value = p));
            const payload = { title: title.value, body: body.value, startAt: fromLocalInput(startAt.value), endAt: fromLocalInput(endAt.value), popup: popup.checked, archive: archive.checked, attachments: ids, rev: n ? n.rev : undefined };
            await (n ? api('PUT', '/api/admin/notices/' + n.id, payload) : api('POST', '/api/admin/notices', payload));
            m.close();
            await load();
            toast('공지를 저장했습니다.');
          }).finally(() => (progress.hidden = true)),
      },
    ],
  });
}

// 접속 시 팝업: 게시 기간 중이고 '오늘 하루 보지 않기'를 누르지 않은 공지를 한 창에 모아 표시
const shownPopups = new Set(); // 이 화면에서 이미 띄운 공지
function showPopups(onlyNew) {
  const today = new Date().toDateString();
  const hiddenKey = (n) => `aocr-notice-hide-${n.id}`;
  const mark = (n) => `${today}|${n.updatedAt}`; // 공지가 수정되면 오늘 숨겼어도 다시 보인다
  const list = state.notices.filter((n) => n.popup && n.status === 'active' && localStorage.getItem(hiddenKey(n)) !== mark(n) && !(onlyNew && shownPopups.has(n.id + n.updatedAt)));
  if (!list.length) return;
  list.forEach((n) => shownPopups.add(n.id + n.updatedAt));
  const many = list.length > 1;
  const skip = h('input', { type: 'checkbox' });
  const m = openModal({
    title: many ? `공지사항 ${list.length}건` : `공지 · ${list[0].title}`,
    wide: many,
    body: list.map((n) => h('section', { class: 'popup-notice' }, many && h('h3', {}, n.title), markdown(n.body, n.attachments), attachmentList(n.attachments))),
    footLeft: h('label', { class: 'check foot-left' }, skip, ' 오늘 하루 보지 않기'),
    onClose: () => {
      if (skip.checked) list.forEach((n) => localStorage.setItem(hiddenKey(n), mark(n)));
    },
    actions: [{ label: '닫기', kind: 'primary', onclick: () => m.close() }],
  });
}

// ------------------------------------------------------------ 문의·개선 의견
const INQUIRY_KIND = { question: '문의', improve: '개선 의견', bug: '오류 신고' };
const INQUIRY_STATUS = { new: ['접수', 'warn'], progress: ['확인 중', 'version'], done: ['완료', 'ok'] };
const PRIVACY_NOTE = '고객 이름, 주민등록번호, 계좌·카드번호 같은 개인정보는 적지 마세요.';

// 로그인이 없으므로 이 브라우저에서 보낸 문의의 접수번호를 기억해 두고 답변을 보여준다
const INQUIRY_KEY = 'aocr-inquiries'; // [{ code, seen: 마지막으로 확인한 updatedAt }]
let mine = []; // 서버에서 받은 내 문의
const savedInquiries = () => {
  try {
    const list = JSON.parse(localStorage.getItem(INQUIRY_KEY) || '[]');
    return Array.isArray(list) ? list.filter((x) => x && typeof x.code === 'string') : [];
  } catch {
    return [];
  }
};
const saveInquiries = (list) => localStorage.setItem(INQUIRY_KEY, JSON.stringify(list.slice(0, 50)));
const rememberInquiry = (q) => saveInquiries([{ code: q.code, seen: q.updatedAt }, ...savedInquiries().filter((x) => x.code !== q.code)]);
const freshInquiries = () => {
  const seen = new Map(savedInquiries().map((x) => [x.code, x.seen]));
  return mine.filter((q) => seen.has(q.code) && seen.get(q.code) !== q.updatedAt);
};
async function loadMine() {
  const codes = savedInquiries().map((x) => x.code);
  mine = codes.length ? (await api('POST', '/api/inquiries/lookup', { codes })).items : [];
  drawTabCounts();
}

// 메뉴 옆 숫자: 사용자에게는 확인하지 않은 답변, 관리자에게는 처리하지 않은 문의
function drawTabCounts() {
  const set = (href, n, label) => {
    const a = document.querySelector('#tabs a[href="' + href + '"]');
    if (!a) return;
    a.querySelectorAll('.count').forEach((el) => el.remove());
    if (n > 0) a.append(h('span', { class: 'count', title: label }, n > 99 ? '99+' : n, h('span', { class: 'sr-only' }, ' ' + label)));
  };
  set('#/support', freshInquiries().length, '새 답변');
  set('#/admin', state.admin ? state.newInquiries : 0, '새 문의');
}

const messageList = (q) =>
  h(
    'ol',
    { class: 'messages' },
    q.messages.map((x) => h('li', { class: x.from }, h('div', { class: 'message-head' }, h('b', {}, x.from === 'admin' ? '답변' : '문의'), h('span', { class: 'muted' }, fmtDate(x.at))), h('p', {}, x.text)))
  );
const statusBadge = (q) => h('span', { class: 'badge ' + INQUIRY_STATUS[q.status][1] }, INQUIRY_STATUS[q.status][0]);

let faqQuery = '';
const openItems = new Map(); // 펼친 문의·질문. 다시 그린 뒤에도 유지한다
const foldable = (key, open, summary, ...content) => h('details', { class: 'card-main', open: (openItems.has(key) ? openItems.get(key) : open) ? '' : null, ontoggle: (e) => openItems.set(key, e.currentTarget.open) }, h('summary', {}, summary), content);

function supportPage() {
  const mineBox = h('div', {});
  let fresh = new Set();
  const drawMine = () => {
    const known = new Set(savedInquiries().map((x) => x.code));
    const list = mine.filter((q) => known.has(q.code));
    mineBox.replaceChildren(
      list.length
        ? h(
            'div',
            { class: 'stack' },
            list.map((q) =>
              h(
                'article',
                { class: 'card notice' },
                foldable(
                  'q' + q.code,
                  fresh.has(q.code),
                  [
                    h('div', { class: 'card-top' }, h('h2', {}, q.title), fresh.has(q.code) && h('span', { class: 'badge new' }, '새 소식'), statusBadge(q)),
                    h('div', { class: 'card-meta' }, [INQUIRY_KIND[q.kind], q.guideTitle, fmtDate(q.createdAt) + ' 접수'].filter(Boolean).join(' · ')),
                  ],
                  messageList(q),
                  h('div', { class: 'message-tools' }, h('span', { class: 'muted' }, '접수번호 ', h('b', {}, q.code)), h('button', { class: 'btn small', type: 'button', onclick: () => copyText(q.code) }, '번호 복사'), h('button', { class: 'btn small', type: 'button', onclick: () => followUp(q) }, '이어서 쓰기'))
                )
              )
            )
          )
        : emptyBox('이 브라우저에서 보낸 문의가 없습니다.', '다른 PC에서 보낸 문의는 아래에 접수번호를 넣어 확인하세요.')
    );
  };
  // 새 답변을 표시한 뒤 확인한 것으로 바꾼다
  const update = () => {
    fresh = new Set(freshInquiries().map((q) => q.code));
    drawMine();
    const now = new Map(mine.map((q) => [q.code, q.updatedAt]));
    saveInquiries(savedInquiries().map((x) => ({ ...x, seen: now.get(x.code) || x.seen })));
    drawTabCounts();
  };
  update();
  loadMine().then(() => {
    if (!mineBox.isConnected) return;
    if (freshInquiries().length || mineBox.querySelectorAll('article').length !== mine.length) update();
  }, (err) => mineBox.isConnected && toast(err.message, true));

  const code = h('input', { type: 'text', maxlength: 20, placeholder: '예: ABCD-EFGH-JKMN', 'aria-label': '접수번호', autocomplete: 'off' });
  const find = h('button', { class: 'btn', type: 'submit' }, '조회');
  const lookup = h(
    'form',
    {
      class: 'list-tools lookup',
      onsubmit: (e) => {
        e.preventDefault();
        run(find, async () => {
          if (!code.value.trim()) throw new Error('접수번호를 입력하세요.');
          const [q] = (await api('POST', '/api/inquiries/lookup', { codes: [code.value] })).items;
          if (!q) throw new Error('접수번호에 맞는 문의가 없습니다. 번호를 다시 확인하세요.');
          rememberInquiry(q);
          openItems.set('q' + q.code, true);
          await loadMine();
          update();
          code.value = '';
          toast('문의를 찾았습니다.');
        });
      },
    },
    h('span', { class: 'muted' }, '다른 PC에서 보낸 문의'),
    code,
    find
  );

  const faqBox = h('div', {});
  const drawFaqs = () => {
    const words = faqQuery.normalize('NFC').toLowerCase().split(/\s+/).filter(Boolean);
    const list = state.faqs.filter((f) => words.every((w) => (f.question + '\n' + f.answer).normalize('NFC').toLowerCase().includes(w)));
    faqBox.replaceChildren(
      list.length
        ? h(
            'div',
            { class: 'stack' },
            list.map((f) =>
              h(
                'article',
                { class: 'card notice' },
                foldable('f' + f.id, false, h('div', { class: 'card-top' }, h('h2', {}, f.question)), markdown(f.answer)),
                state.admin &&
                  h(
                    'div',
                    { class: 'admin-bar' },
                    !words.length && [[-1, '▲', '위로'], [1, '▼', '아래로']].map(([step, icon, label]) => h('button', { class: 'btn small move', type: 'button', 'data-move': f.id + ':' + step, 'aria-label': '「' + f.question + '」 ' + label, title: label, disabled: !state.faqs[state.faqs.indexOf(f) + step], onclick: () => moveItem('faqs', f, state.faqs, step) }, icon)),
                    h('button', { class: 'btn small', onclick: () => faqForm(f) }, '수정'),
                    h('button', { class: 'btn small danger-text', onclick: () => deleteItem('faqs', { ...f, title: f.question }, '자주 묻는 질문') }, '삭제')
                  )
              )
            )
          )
        : emptyBox(words.length ? '검색 결과가 없습니다.' : '등록된 질문이 없습니다.', words.length ? '찾는 내용이 없으면 「문의 남기기」로 알려 주세요.' : '')
    );
  };
  const search = h('input', { type: 'search', placeholder: '질문, 답변 검색', 'aria-label': '자주 묻는 질문 검색', value: faqQuery, oninput: () => ((faqQuery = search.value), drawFaqs()) });
  if (!state.faqs.length) faqQuery = '';
  drawFaqs();

  return h(
    'section',
    {},
    pageHead(menuName('support'), menuDesc('support'), h('button', { class: 'btn primary', onclick: () => inquiryForm() }, '+ 문의 남기기')),
    state.admin && h('p', { class: 'note' }, h('a', { href: '#/admin/inquiries' }, '접수된 문의 처리하기' + (state.newInquiries ? ' (새 문의 ' + state.newInquiries + '건)' : '') + ' →')),
    (state.faqs.length > 0 || state.admin) && [
      h('div', { class: 'admin-section-head' }, h('h2', {}, '자주 묻는 질문'), state.admin && h('button', { class: 'btn small', onclick: () => faqForm(null) }, '+ 질문 추가')),
      state.faqs.length > 0 && h('div', { class: 'list-tools' }, search),
      faqBox,
    ],
    h('h2', { class: 'past-head' }, '내 문의'),
    mineBox,
    lookup
  );
}

const textForm = (...rows) => h('form', { class: 'form', onsubmit: (e) => e.preventDefault() }, rows);

// guide: 가이드 화면에서 열면 그 가이드를 미리 골라 둔다
function inquiryForm(guide) {
  const kind = h('select', {}, Object.entries(INQUIRY_KIND).map(([k, v]) => h('option', { value: k }, v)));
  const target = h('select', {}, h('option', { value: '' }, '선택 안 함'), Object.keys(CATEGORY).map((c) => h('optgroup', { label: CATEGORY[c] }, state.guides.filter((g) => g.category === c && g.current).map((g) => h('option', { value: g.id }, g.title)))));
  target.value = guide ? guide.id : '';
  const title = h('input', { type: 'text', maxlength: 100 });
  const body = h('textarea', { rows: 7, maxlength: 3000 });
  const m = openModal({
    title: '문의 남기기',
    guard: true,
    body: textForm(
      h('div', { class: 'row' }, field('종류', kind), field('관련 가이드', target, '선택')),
      field('제목', title, null, true),
      field('내용', body, '오류라면 어떤 화면에서 무엇을 했을 때 생겼는지 적어 주세요.', true),
      h('p', { class: 'note' }, PRIVACY_NOTE + ' 보내는 사람의 이름이나 연락처는 받지 않습니다.')
    ),
    actions: [
      { label: '취소', onclick: () => void m.cancel() },
      {
        label: '보내기',
        kind: 'primary',
        onclick: (btn) =>
          run(btn, async () => {
            const q = await api('POST', '/api/inquiries', { kind: kind.value, guideId: target.value, title: title.value, body: body.value });
            rememberInquiry(q);
            mine = [q, ...mine];
            m.close();
            inquirySent(q);
            if (state.admin) await load();
            else if (currentRoute().name === 'support') render(true);
          }),
      },
    ],
  });
}

function inquirySent(q) {
  const m = openModal({
    title: '문의를 접수했습니다',
    body: [
      defs([['접수번호', h('b', { class: 'receipt' }, q.code)], ['제목', q.title]]),
      h('p', {}, menuText('답변이 등록되면 「문의·개선」 메뉴에 숫자가 표시됩니다. 다른 PC나 브라우저에서 확인하려면 접수번호가 필요하니 따로 적어 두세요.')),
    ],
    actions: [
      { label: '번호 복사', onclick: () => void copyText(q.code) },
      { label: '확인', kind: 'primary', onclick: () => m.close() },
    ],
  });
}

function followUp(q) {
  const body = h('textarea', { rows: 6, maxlength: 3000 });
  const m = openModal({
    title: '이어서 쓰기 — ' + q.title,
    guard: true,
    body: textForm(field('내용', body, PRIVACY_NOTE, true)),
    actions: [
      { label: '취소', onclick: () => void m.cancel() },
      {
        label: '보내기',
        kind: 'primary',
        onclick: (btn) =>
          run(btn, async () => {
            const next = await api('POST', '/api/inquiries/reply', { code: q.code, text: body.value });
            rememberInquiry(next);
            mine = mine.map((x) => (x.code === next.code ? next : x));
            openItems.set('q' + q.code, true);
            m.close();
            render(true);
            toast('보냈습니다.');
          }),
      },
    ],
  });
}

function faqForm(f, preset = {}) {
  const question = h('input', { type: 'text', maxlength: 200, value: f ? f.question : preset.question || '' });
  const answer = h('textarea', { rows: 8, maxlength: 5000 }, f ? f.answer : preset.answer || '');
  const m = openModal({
    title: f ? '자주 묻는 질문 수정' : '자주 묻는 질문 추가',
    guard: true,
    body: textForm(field('질문', question, null, true), field('답변', answer, '모든 사용자에게 공개됩니다. 특정 사람이나 업무 건을 알아볼 수 있는 내용은 빼 주세요.', true)),
    actions: [
      { label: '취소', onclick: () => void m.cancel() },
      {
        label: '저장',
        kind: 'primary',
        onclick: (btn) =>
          run(btn, async () => {
            const body = { question: question.value, answer: answer.value, rev: f ? f.rev : undefined };
            await (f ? api('PUT', '/api/admin/faqs/' + f.id, body) : api('POST', '/api/admin/faqs', body));
            m.close();
            await load();
            toast('저장했습니다.');
          }),
      },
    ],
  });
  if (preset.question) m.dirty = true;
}

// 관리 탭: 접수된 문의
const inquiryView = { q: '', status: 'open' };
function inquiryPanel() {
  return lazyBox('/api/admin/inquiries', ({ items, keepDays }) => {
    const box = h('div', {});
    const count = h('span', { class: 'muted', role: 'status' });
    const filters = { open: '처리할 문의', new: '접수', progress: '확인 중', done: '완료', all: '전체' };
    let list = [];
    const draw = () => {
      const words = inquiryView.q.normalize('NFC').toLowerCase().split(/\s+/).filter(Boolean);
      list = items.filter((q) => {
        if (inquiryView.status === 'open' ? q.status === 'done' : inquiryView.status !== 'all' && q.status !== inquiryView.status) return false;
        const text = ['#' + q.no, q.title, q.guideTitle, q.memo, ...q.messages.map((x) => x.text)].join('\n').normalize('NFC').toLowerCase();
        return words.every((w) => text.includes(w));
      });
      count.textContent = list.length + '건';
      const rows = list.map((q) =>
        h(
          'tr',
          {},
          h('td', { class: 'nowrap' }, '#' + q.no),
          h('td', { class: 'nowrap' }, INQUIRY_KIND[q.kind]),
          h('td', { class: 'title-cell' }, q.title, q.guideTitle && h('div', { class: 'muted' }, q.guideTitle)),
          h('td', { class: 'nowrap' }, statusBadge(q)),
          h('td', { class: 'nowrap' }, fmtDate(q.createdAt)),
          h('td', { class: 'nowrap' }, fmtDate(q.updatedAt)),
          h('td', { class: 'right actions' }, h('button', { class: 'btn small', onclick: () => inquiryDialog(q) }, '답변·처리'), h('button', { class: 'btn small danger-text', onclick: () => deleteItem('inquiries', { ...q, title: '#' + q.no + ' ' + q.title }, '문의') }, '삭제'))
        )
      );
      box.replaceChildren(rows.length ? adminTable(['번호', '종류', '제목', '상태', '접수', '최근 변경', '작업'], rows) : emptyBox(words.length ? '검색 결과가 없습니다.' : inquiryView.status === 'open' ? '처리할 문의가 없습니다.' : '문의가 없습니다.'));
    };
    const search = h('input', { type: 'search', placeholder: '번호, 제목, 내용 검색', 'aria-label': '문의 검색', value: inquiryView.q, oninput: () => ((inquiryView.q = search.value), draw()) });
    const status = h('select', { 'aria-label': '처리 상태', onchange: () => ((inquiryView.status = status.value), draw()) }, Object.entries(filters).map(([k, v]) => h('option', { value: k }, v)));
    status.value = inquiryView.status;
    const csv = () =>
      downloadCsv(
        { title: '문의 목록', columns: ['번호', '종류', '제목', '관련 가이드', '상태', '접수', '최근 변경', '주고받은 내용', '관리자 메모'] },
        list.map((q) => ['#' + q.no, INQUIRY_KIND[q.kind], q.title, q.guideTitle, INQUIRY_STATUS[q.status][0], fmtDate(q.createdAt), fmtDate(q.updatedAt), q.messages.map((x) => '[' + (x.from === 'admin' ? '답변' : '문의') + ' ' + fmtDate(x.at) + '] ' + x.text).join('\n'), q.memo])
      );
    draw();
    return adminBlock(
      '문의',
      items.length,
      null,
      h('p', { class: 'muted block-hint' }, '보낸 사람은 접수번호로 답변을 확인합니다. 완료된 문의는 ' + keepDays + '일 뒤 자동으로 지워집니다.'),
      items.length > 0 && h('div', { class: 'list-tools' }, status, search, count, h('button', { class: 'btn small', type: 'button', onclick: csv }, '엑셀용 파일(CSV) 받기')),
      box
    );
  });
}

function inquiryDialog(q) {
  const reply = h('textarea', { rows: 5, maxlength: 3000 });
  const status = h('select', {}, Object.entries(INQUIRY_STATUS).map(([k, [v]]) => h('option', { value: k }, v)));
  status.value = q.status;
  const memo = h('textarea', { rows: 2, maxlength: 1000 }, q.memo);
  // 답변을 쓰면 완료로 바꿔 둔다. 직접 고른 상태는 건드리지 않는다
  let picked = false;
  status.addEventListener('change', () => (picked = true));
  reply.addEventListener('input', () => picked || (status.value = reply.value.trim() ? 'done' : q.status));
  const answers = q.messages.filter((x) => x.from === 'admin');
  const toFaq = () => {
    const answer = reply.value.trim() || (answers.length ? answers[answers.length - 1].text : '');
    faqForm(null, { question: q.title, answer });
  };
  const m = openModal({
    title: '문의 #' + q.no + ' — ' + q.title,
    wide: true,
    guard: true,
    body: [
      h('p', { class: 'muted' }, [INQUIRY_KIND[q.kind], q.guideTitle && '관련 가이드: ' + q.guideTitle].filter(Boolean).join(' · ')),
      messageList(q),
      textForm(field('답변', reply, '문의한 사람에게 보입니다.'), h('div', { class: 'row' }, field('처리 상태', status), field('관리자 메모', memo, '관리자에게만 보입니다.'))),
    ],
    footLeft: h('button', { class: 'btn foot-left', type: 'button', onclick: toFaq }, '자주 묻는 질문으로 등록'),
    actions: [
      { label: '취소', onclick: () => void m.cancel() },
      {
        label: '저장',
        kind: 'primary',
        onclick: (btn) =>
          run(btn, async () => {
            await api('PUT', '/api/admin/inquiries/' + q.id, { rev: q.rev, reply: reply.value, status: status.value, memo: memo.value });
            m.close();
            await load();
            toast(reply.value.trim() ? '답변을 등록했습니다.' : '저장했습니다.');
          }),
      },
    ],
  });
}

// ------------------------------------------------------------ 도움말
function helpDialog() {
  const section = (title, rows) => h('section', { class: 'help' }, h('h3', {}, title), h('dl', {}, rows.map(([q, a]) => [h('dt', {}, q), h('dd', {}, menuText(a))])));
  const m = openModal({
    title: '도움말',
    wide: true,
    body: [
      section('가이드 보기', [
        ['찾기', '가이드, 「공지사항」, 「설정값」 화면의 검색창에 단어를 입력하세요. 가이드는 제목, 설명, 파일명으로 찾으며 문서 본문은 검색되지 않습니다.'],
        ['내려받기', '가이드를 열고 「전체 다운로드」를 누르면 본문과 붙임 파일이 압축 파일(ZIP) 하나로 저장됩니다. 받은 파일을 마우스 오른쪽 버튼으로 눌러 「압축 풀기」를 한 뒤 여세요.'],
        ['받은 파일 위치', '보통 내 PC의 「다운로드」 폴더에 저장됩니다. 파일 이름은 가이드 제목으로 시작합니다.'],
        ['문서가 보이지 않을 때', '「새 창에서 열기」나 다운로드를 이용하세요. 화면 전체가 이상하면 크롬(Chrome)이나 엣지(Edge) 최신 버전으로 접속하세요.'],
        state.sheets.length > 0 && ['설정값 복사', '「설정값」 메뉴의 표에서 값 옆의 「복사」를 누르면 그대로 붙여 넣을 수 있습니다.'],
        ['다른 사람에게 알려주기', '가이드를 열고 「주소 복사」를 누른 뒤 메신저나 메일에 붙여 넣으세요.'],
        ['공지 다시 보기', '팝업을 닫았어도 「공지사항」 메뉴에서 다시 볼 수 있습니다. 기간이 끝난 공지는 아래쪽 「지난 공지」에 있습니다.'],
        ['문의하거나 개선 의견 보내기', '「문의·개선」 메뉴의 「+ 문의 남기기」나 가이드 화면의 「이 가이드 문의하기」를 누르세요. 답변도 「문의·개선」 메뉴에서 확인합니다. 다른 PC에서 볼 때는 접수번호가 필요합니다.'],
        state.contacts.items.length > 0 && ['급하게 문의할 때', '화면 맨 아래의 「담당자」에서 연락처를 확인하세요.'],
      ].filter(Boolean)),
      state.admin &&
        section('관리자', [
          ['새 가이드 올리기', '「관리」 → 「+ 가이드 추가」에서 제목을 입력하고 파일을 고른 뒤 「게시」를 누르세요.'],
          ['내용이 바뀌었을 때', '「새 버전」으로 새 파일을 올리세요. 직전 버전 하나는 되돌릴 수 있게 보관되고, 그보다 오래된 버전은 휴지통으로 이동합니다.'],
          ['잘못 올렸을 때', '「버전 관리」에서 이전 버전의 「이 버전으로 되돌리기」를 누르면 바로 바뀝니다.'],
          ['관련 사이트 등록하기', '「관련 사이트」 → 「+ 사이트 추가」에서 서비스 하나에 운영·개발·검증 주소를 함께 넣으세요. 「환경 색상」에서 환경별 색을 바꿀 수 있습니다.'],
          ['문의에 답변하기', '「관리」 → 「문의」에서 「답변·처리」를 누르세요. 여러 사람이 궁금해할 내용은 「자주 묻는 질문으로 등록」으로 공개할 수 있습니다.'],
          ['메뉴 이름 바꾸기', '「관리」 → 「메뉴 이름」에서 위쪽 메뉴의 이름과 설명을 바꿀 수 있습니다. 비워 두면 기본 이름으로 돌아갑니다.'],
          ['담당자 바꾸기', '「관리」 → 「담당자」에서 팀, 이름, 전화번호를 여러 명 등록하고 순서를 바꿀 수 있습니다. 모든 화면 맨 아래에 표시됩니다.'],
          ['얼마나 쓰는지 확인하기', '「관리」 → 「이용 현황」에서 가이드별 조회·다운로드 수를 볼 수 있습니다.'],
          ['잠시 숨기기', '「수정」에서 「사용자 화면에 공개」를 끄세요.'],
          ['잘못 삭제했을 때', '「관리」 → 「휴지통」에서 「복원」을 누르세요. 삭제한 지 30일이 지나면 자동으로 지워집니다.'],
          ['백업하기', '「관리」 → 「백업·배포」에서 「전체 백업 받기」를 누르고, 받은 파일을 다른 곳에 보관하세요. 한 달에 한 번 이상 권합니다.'],
          ['누가 바꿨는지 확인하기', '「관리」 → 「작업 기록」에서 시각, 작업자, 접속 IP를 볼 수 있습니다.'],
          ['설정값 관리하기', '「설정값」 → 「표 수정」에서 행(서비스)과 열(항목)을 추가하세요. 칸 안에서 Enter를 누르면 여러 줄로 입력할 수 있습니다. 엑셀에서 복사해 붙여 넣을 수도 있습니다.'],
          ['설정값을 잘못 저장했을 때', '「설정값」 → 「이전 내용」에서 저장하기 전 표를 불러온 뒤 「저장」을 누르세요.'],
          ['사용자 화면 확인하기', '오른쪽 위 「사용자 화면 보기」를 누르면 일반 사용자에게 보이는 그대로 볼 수 있습니다. 로그아웃하지 않아도 됩니다.'],
          ['공지 띄우기', '「+ 공지 등록」에서 기간을 정하면 그 기간에만 보입니다. 팝업으로 띄울지도 고를 수 있습니다. 바로 내리려면 「게시 종료」를 누르세요. 이때는 「지난 공지」에도 남지 않습니다.'],
        ]),
    ],
    actions: [{ label: '닫기', kind: 'primary', onclick: () => m.close() }],
  });
}

// ------------------------------------------------------------ 관리자 로그인
// 서버 재시작·시간 만료로 로그인이 풀린 경우. 작성 중이던 창은 그대로 두고 그 위에 로그인 창을 띄운다.
let loginOpen = false;
function sessionExpired() {
  if (loginOpen) return;
  state.admin = false;
  render(true);
  loginDialog('로그인이 만료되었습니다. 다시 로그인하면 작성하던 내용을 이어서 저장할 수 있습니다.');
}

function loginDialog(message) {
  loginOpen = true;
  const pw = h('input', { type: 'password', autocomplete: 'current-password' });
  const name = h('input', { type: 'text', maxlength: 30, autocomplete: 'off', value: localStorage.getItem('aocr-worker') || '' });
  const m = openModal({
    title: '관리자 로그인',
    onClose: () => (loginOpen = false),
    body: h(
      'form',
      { class: 'form', onsubmit: (e) => e.preventDefault() },
      message && h('p', {}, message),
      field('관리자 비밀번호', pw, MOCK ? `미리보기 모드 비밀번호: ${MOCK.password}` : '가이드·공지·사이트 링크를 등록하고 관리할 수 있습니다.'),
      showPassword(pw),
      field('작업자 이름', name, '누가 작업했는지 작업 기록에 남습니다.' + (state.idleMinutes ? ` ${state.idleMinutes}분 동안 쓰지 않으면 자동으로 로그아웃됩니다.` : ''), true)
    ),
    actions: [
      { label: '취소', onclick: () => void m.cancel() },
      {
        label: '로그인',
        kind: 'primary',
        onclick: (btn) =>
          run(btn, async () => {
            await api('POST', '/api/admin/login', { password: pw.value, name: name.value });
            localStorage.setItem('aocr-worker', name.value.trim());
            m.close();
            await load();
            toast(message ? '다시 로그인했습니다. 저장을 다시 눌러 주세요.' : '관리자 모드로 전환했습니다. 「관리」 탭에서 전체 목록을 관리할 수 있습니다.');
          }),
      },
    ],
  });
}

async function logout() {
  await run(null, async () => {
    await api('POST', '/api/admin/logout', {});
    if (currentRoute().name === 'admin') location.hash = '#/user';
    await load();
    toast('로그아웃했습니다.');
  });
}

// ------------------------------------------------------------ 시작
window.addEventListener('hashchange', () => {
  // 뒤로 가기 등으로 화면이 바뀌면 열린 창을 닫는다. 작성·업로드 중인 창이 있으면 그대로 둔다.
  if (!modals.some((m) => m.dirty || m.busy)) while (modals.length) modals[modals.length - 1].close();
  render();
  refresh(3000);
});
document.getElementById('tabs').addEventListener('scroll', tabsHint, { passive: true });
window.addEventListener('resize', () => {
  const active = document.querySelector('#tabs .active');
  if (active) active.parentElement.scrollLeft = active.offsetLeft - active.parentElement.offsetLeft - (active.parentElement.clientWidth - active.offsetWidth) / 2;
  tabsHint();
});
document.getElementById('skip').addEventListener('click', () => document.getElementById('view').focus());
window.addEventListener('focus', () => refresh(30000));
document.addEventListener('visibilitychange', () => refresh(30000));
setInterval(() => refresh(240000), 300000);

// 관리자가 화면을 쓰고 있는 동안에는 자동 로그아웃되지 않게 1분에 한 번 이하로 서버에 알린다 (긴 글 작성, 큰 파일 업로드)
let lastInput = 0;
for (const type of ['pointerdown', 'keydown', 'wheel']) document.addEventListener(type, () => (lastInput = Date.now()), { passive: true });
setInterval(() => {
  if (MOCK || !(state.admin || state.previewing)) return;
  if (Date.now() - lastInput < 65000 || modals.some((m) => m.busy)) fetch('/api/admin/ping', { method: 'POST' }).catch(() => {});
}, 60000);

// 내려받기를 누르면 어디에 저장되는지 알려준다
document.addEventListener('click', (e) => {
  const a = e.target.closest && e.target.closest('a[href]');
  if (!a) return;
  const href = a.getAttribute('href');
  if (href.startsWith('/files/zip/')) toast('다운로드를 시작했습니다. 받은 ZIP 파일은 압축을 푼 뒤 여세요.');
  else if (/^\/files\/.*download=1/.test(href)) toast('다운로드를 시작했습니다. 「다운로드」 폴더를 확인하세요.');
});

function start() {
  load()
    .then(() => {
      showPopups();
      if (sessionStorage.getItem('aocr-updated')) toast(`가이드 센터가 v${sessionStorage.getItem('aocr-updated')}(으)로 바뀌어 화면을 새로 열었습니다.`);
      sessionStorage.removeItem('aocr-updated');
      loadMine().catch(() => {}); // 확인하지 않은 답변 표시. 실패해도 가이드를 보는 데 지장이 없다
    })
    .catch((err) => document.getElementById('view').replaceChildren(emptyBox('불러오지 못했습니다.', err.message), h('p', { class: 'retry' }, h('button', { class: 'btn', onclick: start }, '다시 시도'))));
}
start();
