'use strict';
/* Agentic OCR Enterprise 가이드 센터 - 화면 로직 (빌드 과정 없이 그대로 동작) */

const state = { app: null, admin: false, previewing: false, guides: [], links: [], sheets: [], notices: [], contacts: { rev: 1, items: [] }, maxUploadMb: 200 };
const CATEGORY = { user: '사용자 가이드', dev: '개발자 가이드' };
const TABS = [
  ['home', '홈'],
  ['user', '사용자 가이드'],
  ['dev', '개발자 가이드'],
  ['notices', '공지사항'],
  ['links', '관련 사이트'],
  ['settings', '설정값'],
];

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

function uploadFile(file, onProgress) {
  if (MOCK) return MOCK.upload(file, onProgress);
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/admin/uploads?name=' + encodeURIComponent(file.name));
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress && onProgress(e.loaded / e.total);
    xhr.onload = () => {
      let data = {};
      try {
        data = JSON.parse(xhr.responseText);
      } catch {}
      if (xhr.status >= 200 && xhr.status < 300) resolve(data);
      else {
        const err = new Error(failMessage(xhr.status, data, '업로드에 실패했습니다.'));
        if (xhr.status === 401) {
          err.handled = true;
          sessionExpired();
        }
        reject(err);
      }
    };
    xhr.onerror = () => reject(new Error('업로드 중 연결이 끊어졌습니다. 서버 상태나 파일 크기 제한을 확인한 뒤 다시 시도하세요.'));
    xhr.send(file);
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
  return JSON.stringify(g ? [state.admin, g] : [state.admin, state.guides, state.links, state.sheets, state.notices]);
};
async function refresh(minAge) {
  if (document.hidden || modals.length || !loadedAt || Date.now() - loadedAt < minAge) return;
  loadedAt = Date.now();
  const seq = loadSeq;
  const data = await fetchState().catch(() => null); // 잠깐 끊긴 것이면 다음 기회에 다시 확인한다
  if (!data || seq !== loadSeq || modals.length) return;
  const before = { key: screenKey(), admin: state.admin || state.previewing, guide: openGuide() };
  Object.assign(state, data);
  drawAppInfo();
  drawContacts();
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
      history.replaceState(null, '', '#/home');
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
  return { name: parts[0] || 'home', id: parts[1] };
}

// keepScroll: 저장·삭제 뒤 다시 그릴 때는 보던 위치를 유지하고, 화면을 옮길 때만 맨 위로 간다
function render(keepScroll) {
  drawAppInfo();
  drawContacts();
  const scroll = keepScroll ? window.scrollY : 0;
  const r = currentRoute();
  const guide = r.name === 'guide' ? state.guides.find((g) => g.id === r.id) : null;
  const activeTab = guide ? guide.category : r.name;
  const menu = [...TABS, state.admin && ['admin', '관리']].filter(Boolean);

  document.getElementById('tabs').replaceChildren(
    ...menu.map(([key, label]) => h('a', { href: '#/' + key, class: 'tab' + (key === activeTab ? ' active' : ''), 'aria-current': key === activeTab ? 'page' : null }, label))
  );
  document.getElementById('adminArea').replaceChildren(
    h('button', { class: 'btn small ghost', onclick: helpDialog }, '도움말'),
    state.previewing
      ? h('div', { class: 'admin-on' }, h('span', { class: 'badge version' }, '사용자 화면 보는 중'), h('button', { class: 'btn small primary', onclick: () => viewAsUser(false) }, '관리자 모드로 돌아가기'))
      : state.admin
      ? h('div', { class: 'admin-on' }, h('span', { class: 'badge admin' }, '관리자 모드'), h('button', { class: 'btn small', onclick: () => viewAsUser(true) }, '사용자 화면 보기'), h('button', { class: 'btn small', onclick: logout }, '로그아웃'))
      : h('button', { class: 'btn small ghost', onclick: () => loginDialog() }, '관리자')
  );

  const view = document.getElementById('view');
  let content;
  if (r.name === 'guide') content = guide ? guideDetail(guide) : emptyBox('가이드를 찾을 수 없습니다.', '삭제되었거나 주소가 잘못되었습니다.');
  else if (r.name === 'notices') content = noticesPage();
  else if (r.name === 'links') content = linksPage();
  else if (r.name === 'settings') content = settingsPage(r.id);
  else if (r.name === 'admin') content = state.admin ? adminPage(r.id) : emptyBox('관리자 전용 화면입니다.', '오른쪽 위 「관리자」로 로그인하세요.');
  else if (r.name === 'user' || r.name === 'dev') content = guideList(r.name);
  else content = homePage();
  view.classList.toggle('wide-view', r.name === 'settings'); // 열이 많은 표는 화면을 넓게 쓴다
  view.replaceChildren(content);
  window.scrollTo(0, scroll);
  if (guide && !keepScroll) countView(guide);
  if (r.name === 'notices' && r.id && !keepScroll) {
    const target = document.querySelector(`[data-notice="${CSS.escape(r.id)}"]`);
    if (target) target.scrollIntoView();
  }

  const tabs = document.getElementById('tabs');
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

// ------------------------------------------------------------ 홈 (통합 검색, 최근 소식)
let homeQuery = '';
const searchWords = (q) => q.normalize('NFC').toLowerCase().split(/\s+/).filter(Boolean);
const hasWords = (words, ...texts) => {
  const text = texts.join('\n').normalize('NFC').toLowerCase();
  return words.every((w) => text.includes(w));
};
const fileNames = (v) => (v ? [v.file, ...v.attachments].filter(Boolean).map((f) => f.name) : []);
const HOME_MAX = 5;

function homeRow(attrs, title, badges, meta) {
  return h('li', {}, h('a', attrs, h('span', { class: 'row-title' }, h('b', {}, title), badges), h('span', { class: 'row-meta' }, meta)));
}
const guideRow = (g) => homeRow({ href: '#/guide/' + g.id }, g.title, [g.current ? h('span', { class: 'badge version' }, g.current.version) : h('span', { class: 'badge warn' }, '미게시'), newBadge(g.current && g.current.createdAt), g.hidden && h('span', { class: 'badge' }, '비공개')], [CATEGORY[g.category], g.current && fmtDate(g.current.createdAt).slice(0, 10)].filter(Boolean).join(' · '));
const noticeRow = (n) => homeRow({ href: '#/notices/' + n.id, onclick: () => noticeOpen.set(n.id, true) }, n.title, [n.status !== 'active' && h('span', { class: 'badge ' + STATUS[n.status][1] }, STATUS[n.status][0]), newBadge(n.status === 'active' && (n.startAt || n.createdAt))], fmtDate(n.startAt || n.createdAt).slice(0, 10));
const homeBox = (title, more, rows, empty) =>
  h('section', { class: 'home-box' }, h('div', { class: 'home-box-head' }, h('h2', {}, title), more), rows.length ? h('ul', { class: 'rows' }, rows) : h('p', { class: 'muted home-empty' }, empty));

function homePage() {
  const count = h('p', { class: 'muted home-count', role: 'status' });
  const box = h('div', {});
  const draw = () => {
    const words = searchWords(homeQuery);
    if (!words.length) {
      count.textContent = '';
      const recent = state.guides.filter((g) => g.current && !g.hidden).sort((a, b) => b.current.createdAt.localeCompare(a.current.createdAt)).slice(0, HOME_MAX);
      const notices = state.notices.filter((n) => n.status === 'active').slice(0, HOME_MAX);
      box.replaceChildren(
        h(
          'div',
          { class: 'home-grid' },
          homeBox('최근 업데이트된 가이드', h('span', { class: 'home-more' }, h('a', { href: '#/user' }, '사용자 가이드'), h('a', { href: '#/dev' }, '개발자 가이드')), recent.map(guideRow), '아직 등록된 가이드가 없습니다.'),
          homeBox('공지사항', h('a', { class: 'home-more', href: '#/notices' }, '전체 보기'), notices.map(noticeRow), '게시 중인 공지가 없습니다.')
        )
      );
      return;
    }
    const sheetRows = state.sheets.flatMap((s) => {
      const hits = s.rows.filter((r) => hasWords(words, ...r)).length;
      return hits || hasWords(words, s.title) ? [homeRow({ href: '#/settings/' + s.id, onclick: () => (sheetQuery = hits ? homeQuery : '') }, s.title, null, hits ? `일치하는 행 ${hits}개` : '표 이름 일치')] : [];
    });
    const groups = [
      ...Object.keys(CATEGORY).map((c) => [CATEGORY[c], state.guides.filter((g) => g.category === c && hasWords(words, g.title, g.description, ...fileNames(g.current))).map(guideRow)]),
      ['공지사항', state.notices.filter((n) => hasWords(words, n.title, n.body, ...n.attachments.map((f) => f.name))).map(noticeRow)],
      ['관련 사이트', state.links.filter((l) => hasWords(words, l.title, l.description, l.url)).map((l) => homeRow({ href: l.url, target: '_blank', rel: 'noopener noreferrer' }, l.title + ' ↗', null, l.description || l.url))],
      ['설정값', sheetRows],
    ].filter(([, rows]) => rows.length);
    count.textContent = `검색 결과 ${groups.reduce((n, [, rows]) => n + rows.length, 0)}건`;
    box.replaceChildren(groups.length ? h('div', { class: 'stack' }, groups.map(([title, rows]) => homeBox(title, h('span', { class: 'muted' }, `${rows.length}건`), rows))) : emptyBox('검색 결과가 없습니다.', '단어를 줄이거나 다른 검색어로 찾아보세요. 문서 본문은 검색되지 않습니다.'));
  };
  const search = h('input', {
    type: 'search',
    placeholder: '가이드, 공지, 관련 사이트, 설정값 검색',
    'aria-label': '통합 검색',
    value: homeQuery,
    oninput: () => {
      homeQuery = search.value;
      draw();
    },
  });
  draw();
  return h(
    'div',
    {},
    h('div', { class: 'hero' }, h('h1', {}, 'Agentic OCR Enterprise 가이드 센터'), h('p', {}, '서비스 이용에 필요한 가이드와 기술 문서, 공지사항을 한곳에서 확인하세요.'), search, count),
    box
  );
}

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
  const desc = category === 'dev' ? 'API 연동, 배포, 운영에 필요한 기술 문서를 제공합니다.' : '서비스 사용 방법과 업무별 활용 안내를 제공합니다.';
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
    pageHead(CATEGORY[category], desc, state.admin && h('button', { class: 'btn primary', onclick: () => guideForm(null, category) }, '+ 가이드 추가')),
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
        !MOCK && h('button', { class: 'btn small', type: 'button', title: '이 가이드의 주소를 복사해 메신저나 메일로 알려줄 수 있습니다', onclick: () => copyText(location.href) }, '주소 복사')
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
  return h(
    'div',
    { class: 'linkout' },
    h('p', {}, '이 파일은 화면에서 바로 볼 수 없습니다. 내려받은 뒤 해당 프로그램(한글, 워드, 엑셀 등)으로 여세요.'),
    h('a', { class: 'btn primary', href: fileUrl(f, true), download: dlName(f) }, `${f.name} 다운로드 (${fmtSize(f.size)})`)
  );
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
  const fileField = field('가이드 본문 파일', file, `PDF·이미지·텍스트·Markdown은 화면에서 바로 열리고, 한글(hwp)·워드·엑셀 등은 내려받아 보게 됩니다. (최대 ${state.maxUploadMb}MB)`, true);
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
    curVer && h('p', { class: 'hint' }, `기존 ${curVer} 버전은 사용자 화면에서 숨겨지며, 버전 이력에서 언제든 되돌릴 수 있습니다.`),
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
              input.uploaded = input.uploaded || (await uploadFile(input.file, (p) => (progress.value = p / total)));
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

function publishResult({ guide, version, previous }) {
  const m = openModal({
    title: '게시 완료',
    body: h(
      'div',
      {},
      h('p', { class: 'ok' }, `✔ 「${guide.title}」 ${version.version} 버전이 게시되었습니다.`),
      defs([
        ['현재 버전', version.version],
        ['이전 버전', previous ? `${previous} (숨김 처리, 되돌리기 가능)` : '없음'],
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

const DELETED_KIND = { guide: '가이드', version: '가이드 버전', notice: '공지', link: '관련 사이트', sheet: '설정값 탭' };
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
    const cells = (e) => [fmtDate(e.at), e.action, e.target, e.detail, e.ip];
    const draw = () => {
      const words = query.normalize('NFC').toLowerCase().split(/\s+/).filter(Boolean);
      const list = items.filter((e) => words.every((w) => cells(e).join('\n').normalize('NFC').toLowerCase().includes(w)));
      count.textContent = words.length ? `검색 결과 ${list.length}건` : total > items.length ? `전체 ${total}건 중 최근 ${items.length}건` : `전체 ${total}건`;
      const rows = list.slice(0, shown).map((e) => h('tr', {}, cells(e).map((v, i) => h('td', { class: i === 2 || i === 3 ? null : 'nowrap' }, v || '-'))));
      box.replaceChildren(
        ...[
          rows.length ? adminTable(['시각', '한 일', '대상', '내용', '접속 IP'], rows) : emptyBox(words.length ? '검색 결과가 없습니다.' : '아직 기록이 없습니다.'),
          list.length > shown && h('p', { class: 'retry' }, h('button', { class: 'btn', onclick: () => ((shown += 200), draw()) }, `더 보기 (${list.length - shown}건 남음)`)),
        ].filter(Boolean)
      );
    };
    const search = h('input', { type: 'search', placeholder: '한 일, 대상, IP 검색', 'aria-label': '작업 기록 검색', value: query, oninput: () => ((query = search.value), (shown = 100), draw()) });
    const csv = (e) =>
      run(e.currentTarget, async () => {
        const all = await api('GET', '/api/admin/audit?all=1');
        downloadCsv({ title: '작업 기록', columns: ['시각', '한 일', '대상', '내용', '접속 IP'] }, all.items.map((x) => cells(x).map((v) => v || '')));
      });
    draw();
    return adminBlock('작업 기록', null, null, h('p', { class: 'muted block-hint' }, '비밀번호를 함께 쓰므로 사람이 아니라 접속 IP로 구분합니다.'), h('div', { class: 'list-tools' }, search, count, h('button', { class: 'btn small', type: 'button', onclick: csv }, '엑셀용 파일(CSV) 받기')), box);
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
        body: `가이드·공지·관련 사이트·설정값이 모두 ${fmtDate(s.at)} 상태로 바뀝니다. 그 뒤에 바꾼 내용은 사라집니다. 지금 내용은 「복원 직전」 보관본으로 남겨 두므로 다시 되돌릴 수 있습니다.`,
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
  const step = Math.min(32, state.maxUploadMb) * 1024 * 1024;
  let id = '';
  for (let offset = 0; offset < file.size; offset += step) {
    const res = await fetch(`/api/admin/restore/upload?offset=${offset}&id=${id}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file.slice(offset, offset + step), credentials: 'same-origin' }).catch(() => {
      throw new Error('업로드 중 연결이 끊어졌습니다. 다시 시도하세요.');
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(failMessage(res.status, data, '업로드에 실패했습니다.'));
      if (res.status === 401) {
        err.handled = true;
        sessionExpired();
      }
      throw err;
    }
    id = data.id;
    onProgress(Math.min(1, (offset + step) / file.size));
  }
  return id;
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
                    ['내용', `가이드 ${info.guides}개, 공지 ${info.notices}개, 관련 사이트 ${info.links}개, 설정값 탭 ${info.sheets}개`],
                    ['첨부파일', `${info.files}개`],
                  ]),
                  h('p', {}, '지금 사이트의 내용이 모두 이 백업으로 바뀝니다. 지금 내용은 「복원 직전」 보관본으로 남겨 둡니다. 관리자 비밀번호는 바뀌지 않습니다.'),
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
  const panel = { contacts: contactPanel, stats: statsPanel, trash: trashPanel, backup: backupPanel, log: auditPanel }[active] || contentPanel;
  return h(
    'section',
    {},
    pageHead('관리', '게시물과 담당자를 관리하고, 이용 현황·백업·작업 기록을 확인합니다.', h('button', { class: 'btn', onclick: passwordForm }, '비밀번호 변경')),
    h(
      'nav',
      { class: 'subtabs', 'aria-label': '관리 메뉴' },
      ADMIN_TABS.map(([key, label]) => h('a', { href: '#/admin' + (key && '/' + key), class: 'subtab' + (key === active ? ' active' : ''), 'aria-current': key === active ? 'page' : null }, label))
    ),
    panel()
  );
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
  const linkRows = state.links.filter((l) => match(l.title, l.url)).map((l) =>
    h(
      'tr',
      {},
      moveButtons('links', l, state.links, searching),
      h('td', {}, l.title),
      h('td', { class: 'url' }, h('a', { href: l.url, target: '_blank', rel: 'noopener noreferrer' }, l.url)),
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
function linksPage() {
  return h(
    'section',
    {},
    pageHead('관련 사이트', '함께 사용하는 서비스와 참고 사이트로 바로 이동합니다.', state.admin && h('button', { class: 'btn primary', onclick: () => linkForm(null) }, '+ 사이트 추가')),
    state.links.length
      ? h(
          'div',
          { class: 'grid' },
          state.links.map((l) =>
            h(
              'article',
              { class: 'card' },
              h('a', { class: 'card-main', href: l.url, target: '_blank', rel: 'noopener noreferrer' }, h('div', { class: 'card-top' }, h('h2', {}, l.title, ' ↗')), l.description && h('p', { class: 'card-desc' }, l.description), h('div', { class: 'card-meta url' }, l.url)),
              state.admin &&
                h('div', { class: 'admin-bar' }, h('button', { class: 'btn small', onclick: () => linkForm(l) }, '수정'), h('button', { class: 'btn small danger-text', onclick: () => deleteItem('links', l, '사이트 링크') }, '삭제'))
            )
          )
        )
      : emptyBox('등록된 사이트가 없습니다.')
  );
}

function linkForm(l) {
  const title = h('input', { type: 'text', maxlength: 100, value: l ? l.title : '' });
  const url = h('input', { type: 'url', maxlength: 2000, placeholder: 'https://', value: l ? l.url : '' });
  const desc = h('input', { type: 'text', maxlength: 300, value: l ? l.description : '' });
  const m = openModal({
    title: l ? '사이트 수정' : '사이트 추가',
    guard: true,
    body: h('form', { class: 'form', onsubmit: (e) => e.preventDefault() }, field('사이트 이름', title, null, true), field('주소', url, '주소창의 주소를 그대로 붙여 넣으세요.', true), field('설명', desc, '선택')),
    actions: [
      { label: '취소', onclick: () => void m.cancel() },
      {
        label: '저장',
        kind: 'primary',
        onclick: (btn) =>
          run(btn, async () => {
            const body = { title: title.value, url: fullUrl(url.value), description: desc.value, rev: l ? l.rev : undefined };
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

// 엑셀 클립보드(탭 구분) 해석. 줄바꿈이 든 칸은 따옴표로 묶여 오므로 한 칸으로 합친다.
function parseClipboard(text) {
  const rows = [[]];
  const re = /(?:"((?:[^"]|"")*)"(?=[\t\n]|$)|([^\t\n]*))(\t|\n|$)/gy;
  let m;
  while ((m = re.exec(text))) {
    rows[rows.length - 1].push((m[1] !== undefined ? m[1].replace(/""/g, '"').replace(/\s*\n\s*/g, ' ') : m[2]).trim());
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
  const head = pageHead('설정값', '서비스별 경로와 코드를 확인합니다.', state.admin && h('button', { class: 'btn primary', onclick: () => sheetForm(null) }, '+ 탭 추가'));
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

  // 엑셀에서 복사한 여러 칸을 붙여 넣으면 해당 칸부터 차례로 채운다
  const paste = (e, i, j) => {
    const text = e.clipboardData.getData('text/plain').replace(/\r\n?/g, '\n').replace(/\n$/, '');
    if (!/[\t\n]/.test(text)) return;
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
  const cellKey = (e, i, j) => {
    if (e.key !== 'Enter' || e.isComposing) return;
    e.preventDefault();
    if (i + 1 < rows.length) focusOn(`[data-cell="${i + 1}:${j}"]`);
    else newRow();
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
              r.map((v, j) => h('td', {}, h('input', { type: 'text', maxlength: 2000, value: v, title: v, 'aria-label': `${i + 1}번째 행 ${columns[j] || j + 1 + '번째 열'}`, 'data-cell': `${i}:${j}`, oninput: (e) => (rows[i][j] = e.target.value), onpaste: (e) => paste(e, i, j), onkeydown: (e) => cellKey(e, i, j) })))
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
      h('div', { class: 'sheet-tools' }, h('button', { class: 'btn small', type: 'button', onclick: newRow }, '+ 행 추가'), h('button', { class: 'btn small', type: 'button', onclick: newColumn }, '+ 열 추가'), h('span', { class: 'hint' }, '엑셀에서 여러 칸을 복사해 붙여 넣을 수 있습니다. 「저장」을 눌러야 반영되고, 빈 행은 저장되지 않습니다.')),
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
function noticesPage() {
  const now = state.notices.filter((n) => n.status !== 'ended');
  const past = state.notices.filter((n) => n.status === 'ended');
  const few = now.length <= 3;
  return h(
    'section',
    {},
    pageHead('공지사항', '서비스 변경, 점검 등 주요 소식을 안내합니다.', state.admin && h('button', { class: 'btn primary', onclick: () => noticeForm(null) }, '+ 공지 등록')),
    now.length ? noticeList(now, (_n, i) => few || i === 0) : emptyBox('게시 중인 공지가 없습니다.'),
    past.length > 0 && [h('h2', { class: 'past-head' }, '지난 공지', h('span', { class: 'muted' }, ` ${past.length}건`)), noticeList(past, () => false)]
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

// ------------------------------------------------------------ 도움말
function helpDialog() {
  const section = (title, rows) => h('section', { class: 'help' }, h('h3', {}, title), h('dl', {}, rows.map(([q, a]) => [h('dt', {}, q), h('dd', {}, a)])));
  const m = openModal({
    title: '도움말',
    wide: true,
    body: [
      section('가이드 보기', [
        ['찾기', '「홈」의 검색창에 단어를 입력하면 가이드, 공지, 관련 사이트, 설정값을 한 번에 찾습니다. 문서 본문은 검색되지 않습니다.'],
        ['내려받기', '가이드를 열고 「전체 다운로드」를 누르면 본문과 붙임 파일이 압축 파일(ZIP) 하나로 저장됩니다. 받은 파일을 마우스 오른쪽 버튼으로 눌러 「압축 풀기」를 한 뒤 여세요.'],
        ['받은 파일 위치', '보통 내 PC의 「다운로드」 폴더에 저장됩니다. 파일 이름은 가이드 제목으로 시작합니다.'],
        ['문서가 보이지 않을 때', '「새 창에서 열기」나 다운로드를 이용하세요. 화면 전체가 이상하면 크롬(Chrome)이나 엣지(Edge) 최신 버전으로 접속하세요.'],
        state.sheets.length > 0 && ['설정값 복사', '「설정값」 메뉴의 표에서 값 옆의 「복사」를 누르면 그대로 붙여 넣을 수 있습니다.'],
        ['다른 사람에게 알려주기', '가이드를 열고 「주소 복사」를 누른 뒤 메신저나 메일에 붙여 넣으세요.'],
        ['공지 다시 보기', '팝업을 닫았어도 「공지사항」 메뉴에서 다시 볼 수 있습니다. 기간이 끝난 공지는 아래쪽 「지난 공지」에 있습니다.'],
        state.contacts.items.length > 0 && ['문의하기', '화면 맨 아래의 「담당자」에서 연락처를 확인하세요.'],
      ].filter(Boolean)),
      state.admin &&
        section('관리자', [
          ['새 가이드 올리기', '「관리」 → 「+ 가이드 추가」에서 제목을 입력하고 파일을 고른 뒤 「게시」를 누르세요.'],
          ['내용이 바뀌었을 때', '「새 버전」으로 새 파일을 올리세요. 이전 파일은 사용자에게 보이지 않지만 보관됩니다.'],
          ['잘못 올렸을 때', '「버전 관리」에서 이전 버전의 「이 버전으로 되돌리기」를 누르면 바로 바뀝니다.'],
          ['담당자 바꾸기', '「관리」 → 「담당자」에서 팀, 이름, 전화번호를 여러 명 등록하고 순서를 바꿀 수 있습니다. 모든 화면 맨 아래에 표시됩니다.'],
          ['얼마나 쓰는지 확인하기', '「관리」 → 「이용 현황」에서 가이드별 조회·다운로드 수를 볼 수 있습니다.'],
          ['잠시 숨기기', '「수정」에서 「사용자 화면에 공개」를 끄세요.'],
          ['잘못 삭제했을 때', '「관리」 → 「휴지통」에서 「복원」을 누르세요. 삭제한 지 30일이 지나면 자동으로 지워집니다.'],
          ['백업하기', '「관리」 → 「백업·배포」에서 「전체 백업 받기」를 누르고, 받은 파일을 다른 곳에 보관하세요. 한 달에 한 번 이상 권합니다.'],
          ['누가 바꿨는지 확인하기', '「관리」 → 「작업 기록」에서 시각과 접속 IP를 볼 수 있습니다.'],
          ['설정값 관리하기', '「설정값」 → 「표 수정」에서 행(서비스)과 열(항목)을 추가하세요. 엑셀에서 복사해 붙여 넣을 수도 있습니다.'],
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
  const m = openModal({
    title: '관리자 로그인',
    onClose: () => (loginOpen = false),
    body: h(
      'form',
      { class: 'form', onsubmit: (e) => e.preventDefault() },
      message && h('p', {}, message),
      field('관리자 비밀번호', pw, MOCK ? `미리보기 모드 비밀번호: ${MOCK.password}` : '가이드·공지·사이트 링크를 등록하고 관리할 수 있습니다.'),
      showPassword(pw)
    ),
    actions: [
      { label: '취소', onclick: () => void m.cancel() },
      {
        label: '로그인',
        kind: 'primary',
        onclick: (btn) =>
          run(btn, async () => {
            await api('POST', '/api/admin/login', { password: pw.value });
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
    if (currentRoute().name === 'admin') location.hash = '#/home';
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
    .then(showPopups)
    .catch((err) => document.getElementById('view').replaceChildren(emptyBox('불러오지 못했습니다.', err.message), h('p', { class: 'retry' }, h('button', { class: 'btn', onclick: start }, '다시 시도'))));
}
start();
