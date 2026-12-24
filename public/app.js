'use strict';
/* Agentic OCR 가이드 센터 - 화면 로직 (빌드 과정 없이 그대로 동작) */

const state = { admin: false, guides: [], links: [], notices: [], maxUploadMb: 200 };
const CATEGORY = { user: '사용자 가이드', dev: '개발자 가이드' };
const TABS = [
  ['user', '사용자 가이드'],
  ['dev', '개발자 가이드'],
  ['notices', '공지사항'],
  ['links', '관련 사이트'],
];

// 서버 없이 여는 미리보기 HTML 에서는 mock-api.js 가 서버 역할을 대신한다
const MOCK = window.AOCR_MOCK || null;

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

async function api(method, url, body) {
  if (MOCK) return MOCK.api(method, url, body);
  const res = await fetch(url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && state.admin) {
      state.admin = false;
      render();
    }
    throw new Error(data.error || `요청에 실패했습니다. (${res.status})`);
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
      else reject(new Error(data.error || `업로드에 실패했습니다. (${xhr.status})`));
    };
    xhr.onerror = () => reject(new Error('업로드 중 연결이 끊어졌습니다. 파일 크기 제한을 확인하세요.'));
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
  return (n / 1024 / 1024).toFixed(1) + ' MB';
};
// datetime-local 입력값 <-> ISO
const toLocalInput = (iso) => {
  if (!iso) return '';
  const d = new Date(iso);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
};
const fromLocalInput = (v) => (v ? new Date(v).toISOString() : null);

function toast(msg, isError) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.className = 'toast show' + (isError ? ' error' : '');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => (el.className = 'toast'), 3500);
}

function markdown(text) {
  const box = h('div', { class: 'md' });
  box.innerHTML = DOMPurify.sanitize(marked.parse(text || '', { gfm: true, breaks: true }));
  box.querySelectorAll('a[href]').forEach((a) => {
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
  });
  return box;
}

const fileUrl = (f, download) => (MOCK ? MOCK.fileUrl(f) : `/files/${f.id}${download ? '?download=1' : ''}`);
// 미리보기 모드의 blob 주소는 서버처럼 다운로드를 강제할 수 없어 download 속성으로 파일명을 지정한다
const dlName = (f) => (MOCK ? f.name : null);
const fileKind = (f) => {
  const ext = (f.name.split('.').pop() || '').toLowerCase();
  if (ext === 'pdf') return 'pdf';
  if (ext === 'md' || ext === 'markdown') return 'md';
  if (ext === 'txt') return 'txt';
  if (['png', 'jpg', 'jpeg', 'gif', 'webp'].includes(ext)) return 'img';
  return 'other';
};

// ------------------------------------------------------------ 모달
function openModal({ title, body, actions = [], wide = false, onClose }) {
  const root = document.getElementById('modalRoot');
  const prevFocus = document.activeElement;
  const close = () => {
    overlay.remove();
    document.removeEventListener('keydown', onKey);
    if (prevFocus && prevFocus.focus) prevFocus.focus();
    if (onClose) onClose();
  };
  const onKey = (e) => {
    if (e.key === 'Escape' && root.lastElementChild === overlay) close();
  };
  const footer = h('div', { class: 'modal-foot' });
  const dialog = h(
    'div',
    { class: 'modal' + (wide ? ' wide' : ''), role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
    h('div', { class: 'modal-head' }, h('h2', {}, title), h('button', { class: 'icon-btn', 'aria-label': '닫기', onclick: close }, '✕')),
    h('div', { class: 'modal-body' }, body),
    footer
  );
  const overlay = h('div', { class: 'overlay' }, dialog);
  const setActions = (list) => {
    footer.replaceChildren(
      ...list.map((a) =>
        h('button', { class: 'btn ' + (a.kind || ''), type: 'button', onclick: (e) => a.onclick(e.currentTarget) }, a.label)
      )
    );
    footer.style.display = list.length ? '' : 'none';
  };
  setActions(actions);
  root.append(overlay);
  document.addEventListener('keydown', onKey);
  const first = dialog.querySelector('input:not([type=hidden]), textarea, select') || dialog.querySelector('.modal-foot .btn.primary') || dialog.querySelector('button');
  if (first) first.focus();
  return { close, setActions, dialog };
}

function confirmDialog({ title, body, okLabel = '확인', danger = false }) {
  return new Promise((resolve) => {
    let result = false;
    const m = openModal({
      title,
      body: typeof body === 'string' ? h('p', {}, body) : body,
      onClose: () => resolve(result),
      actions: [
        { label: '취소', onclick: () => m.close() },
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
    toast(err.message, true);
  } finally {
    if (btn) btn.disabled = false;
  }
}

const field = (label, control, hint) => h('label', { class: 'field' }, h('span', { class: 'field-label' }, label), control, hint && h('span', { class: 'hint' }, hint));
const defs = (rows) => h('dl', { class: 'defs' }, rows.filter(Boolean).map(([k, v]) => [h('dt', {}, k), h('dd', {}, v)]));

// ------------------------------------------------------------ 데이터 로드
async function load() {
  Object.assign(state, await api('GET', '/api/bootstrap'));
  render();
}

// ------------------------------------------------------------ 라우팅/렌더
function currentRoute() {
  const parts = location.hash.replace(/^#\/?/, '').split('/');
  return { name: parts[0] || 'user', id: parts[1] };
}

function render() {
  const r = currentRoute();
  const guide = r.name === 'guide' ? state.guides.find((g) => g.id === r.id) : null;
  const activeTab = guide ? guide.category : r.name;

  document.getElementById('tabs').replaceChildren(
    ...(state.admin ? [...TABS, ['admin', '관리']] : TABS).map(([key, label]) => h('a', { href: '#/' + key, class: 'tab' + (key === activeTab ? ' active' : ''), 'aria-current': key === activeTab ? 'page' : null }, label))
  );
  document.getElementById('adminArea').replaceChildren(
    state.admin
      ? h('div', { class: 'admin-on' }, h('span', { class: 'badge admin' }, '관리자 모드'), h('button', { class: 'btn small', onclick: logout }, '로그아웃'))
      : h('button', { class: 'btn small ghost', onclick: loginDialog }, '관리자')
  );

  const view = document.getElementById('view');
  let content;
  if (r.name === 'guide') content = guide ? guideDetail(guide) : emptyBox('가이드를 찾을 수 없습니다.', '삭제되었거나 주소가 잘못되었습니다.');
  else if (r.name === 'notices') content = noticesPage();
  else if (r.name === 'links') content = linksPage();
  else if (r.name === 'admin') content = state.admin ? adminPage() : emptyBox('관리자 전용 화면입니다.', '오른쪽 위 「관리자」로 로그인하세요.');
  else content = guideList(r.name === 'dev' ? 'dev' : 'user');
  view.replaceChildren(content);
  window.scrollTo(0, 0);
}

const emptyBox = (title, desc) => h('div', { class: 'empty' }, h('strong', {}, title), desc && h('p', {}, desc));

const pageHead = (title, desc, action) =>
  h('div', { class: 'page-head' }, h('div', {}, h('h1', {}, title), desc && h('p', { class: 'muted' }, desc)), action);

// ------------------------------------------------------------ 가이드 목록
function guideList(category) {
  const guides = state.guides.filter((g) => g.category === category);
  const desc = category === 'dev' ? 'API 연동, 배포, 운영에 필요한 개발 문서입니다.' : 'Agentic OCR 서비스 사용 방법을 안내합니다.';
  return h(
    'section',
    {},
    pageHead(CATEGORY[category], desc, state.admin && h('button', { class: 'btn primary', onclick: () => guideForm(null, category) }, '+ 가이드 추가')),
    guides.length
      ? h('div', { class: 'grid' }, guides.map(guideCard))
      : emptyBox('등록된 가이드가 없습니다.', state.admin ? '「가이드 추가」로 첫 가이드를 올려보세요.' : '가이드가 등록되면 이곳에 표시됩니다.')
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
      h('div', { class: 'card-top' }, h('h3', {}, g.title), cur ? h('span', { class: 'badge version' }, cur.version) : h('span', { class: 'badge warn' }, '미게시')),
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
    h('div', { class: 'detail-title' }, h('h1', {}, g.title), cur && h('span', { class: 'badge version' }, cur.version)),
    g.description && h('p', { class: 'muted' }, g.description),
    cur &&
      h(
        'div',
        { class: 'detail-meta' },
        h('span', {}, `게시 ${fmtDate(cur.createdAt)}`),
        cur.author && h('span', {}, `작성 ${cur.author}`),
        cur.file && h('span', {}, `${cur.file.name} (${fmtSize(cur.file.size)})`),
        cur.file && h('a', { class: 'btn small', href: fileUrl(cur.file, true), download: dlName(cur.file) }, '다운로드'),
        cur.file && fileKind(cur.file) === 'pdf' && h('a', { class: 'btn small', href: fileUrl(cur.file), target: '_blank', rel: 'noopener' }, '새 창에서 열기')
      ),
    cur && cur.note && h('div', { class: 'note' }, h('b', {}, '이번 버전 변경 내용'), h('p', {}, cur.note)),
    cur && cur.attachments.length > 0 && h('div', { class: 'attach-box' }, h('b', {}, `붙임 파일 (${cur.attachments.length})`), attachmentList(cur.attachments)),
    state.admin && guideAdminBar(g)
  );
  return h('section', {}, head, h('div', { class: 'viewer' }, cur ? guideBody(cur) : emptyBox('게시된 버전이 없습니다.', '새 버전을 업로드하면 표시됩니다.')));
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
  if (kind === 'pdf') return h('iframe', { class: 'pdf', src: fileUrl(f), title: f.name });
  if (kind === 'img') return h('img', { class: 'guide-img', src: fileUrl(f), alt: f.name });
  if (kind === 'md' || kind === 'txt') {
    const box = h('div', { class: 'doc' }, h('p', { class: 'muted' }, '불러오는 중…'));
    fetch(fileUrl(f), { credentials: 'same-origin' })
      .then((r) => (r.ok ? r.text() : Promise.reject(new Error('문서를 불러오지 못했습니다.'))))
      .then((text) => box.replaceChildren(kind === 'md' ? markdown(text) : h('pre', { class: 'plain' }, text)))
      .catch((err) => box.replaceChildren(emptyBox(err.message)));
    return box;
  }
  return h(
    'div',
    { class: 'linkout' },
    h('p', {}, '이 형식은 화면에서 바로 볼 수 없습니다. 내려받아 확인하세요.'),
    h('a', { class: 'btn primary', href: fileUrl(f, true), download: dlName(f) }, `${f.name} 다운로드 (${fmtSize(f.size)})`)
  );
}

// ------------------------------------------------------------ 가이드 관리
function guideForm(g, category) {
  const title = h('input', { type: 'text', maxlength: 100, required: true, value: g ? g.title : '' });
  const cat = h('select', {}, Object.entries(CATEGORY).map(([k, v]) => h('option', { value: k }, v)));
  cat.value = g ? g.category : category;
  const desc = h('textarea', { rows: 3, maxlength: 500 }, g ? g.description : '');
  const m = openModal({
    title: g ? '가이드 정보 수정' : '가이드 추가',
    body: h('form', { class: 'form', onsubmit: (e) => e.preventDefault() }, field('제목', title), field('구분', cat), field('설명', desc, '목록에 함께 표시되는 한두 줄 소개 (선택)')),
    actions: [
      { label: '취소', onclick: () => m.close() },
      {
        label: g ? '저장' : '추가하고 파일 올리기',
        kind: 'primary',
        onclick: (btn) =>
          run(btn, async () => {
            const body = { title: title.value, category: cat.value, description: desc.value };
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

async function deleteGuide(g) {
  const ok = await confirmDialog({
    title: '가이드 삭제',
    body: `「${g.title}」 가이드와 모든 버전(${g.versionCount || 0}개)의 본문·붙임 파일이 삭제됩니다. 되돌릴 수 없습니다.`,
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
function attachmentPicker(existing = []) {
  let kept = existing.slice();
  const input = h('input', { type: 'file', multiple: true });
  const keptBox = h('ul', { class: 'attachments' });
  const draw = () =>
    keptBox.replaceChildren(
      ...kept.map((f) =>
        h('li', {}, '📎 ' + f.name, h('span', { class: 'muted' }, ' ' + fmtSize(f.size) + ' '), h('button', { class: 'btn small danger-text', type: 'button', onclick: () => ((kept = kept.filter((x) => x !== f)), draw()) }, '제거'))
      )
    );
  draw();
  const picked = () => [...input.files];
  return {
    node: h('div', { class: 'field' }, h('span', { class: 'field-label' }, '붙임 파일'), keptBox, input, h('span', { class: 'hint' }, `엑셀·텍스트 등 가이드와 함께 제공할 파일 (선택) · 여러 개 선택 가능 · 최대 ${MAX_ATTACH}개 · 파일당 ${state.maxUploadMb}MB`)),
    picked,
    check() {
      if (kept.length + picked().length > MAX_ATTACH) throw new Error(`붙임 파일은 ${MAX_ATTACH}개까지 가능합니다.`);
      const big = picked().find((x) => x.size > state.maxUploadMb * 1024 * 1024);
      if (big) throw new Error(`${big.name}: 파일은 ${state.maxUploadMb}MB 이하만 가능합니다.`);
    },
    async ids(onProgress) {
      const files = picked();
      for (let i = 0; i < files.length; i++) {
        kept.push(await uploadFile(files[i], (p) => onProgress && onProgress((i + p) / files.length)));
      }
      input.value = ''; // 저장이 실패해 다시 시도해도 같은 파일을 또 올리지 않도록
      draw();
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
  const fileField = field('가이드 본문 파일', file, `PDF·Markdown·이미지·텍스트는 화면에서 바로 열리고, 그 외 형식은 다운로드로 제공됩니다. (최대 ${state.maxUploadMb}MB)`);
  const urlField = field('가이드 사이트 주소', url, '다른 사이트에 있는 가이드를 연결합니다.');
  urlField.hidden = true;
  const attach = attachmentPicker();
  const sync = () => {
    fileField.hidden = typeUrl.checked;
    urlField.hidden = !typeUrl.checked;
  };
  typeFile.onchange = typeUrl.onchange = sync;

  const m = openModal({
    title: `새 버전 업로드 — ${g.title}`,
    body: h(
      'form',
      { class: 'form', onsubmit: (e) => e.preventDefault() },
      h('div', { class: 'seg' }, h('label', {}, typeFile, ' 파일 업로드'), h('label', {}, typeUrl, ' 사이트 링크 연결')),
      fileField,
      urlField,
      attach.node,
      field('버전', version, curVer ? `현재 게시 버전: ${curVer}` : '첫 버전입니다.'),
      field('변경 내용', note, '선택'),
      field('작성자', author, '선택')
    ),
    actions: [
      { label: '취소', onclick: () => m.close() },
      {
        label: '다음: 내용 확인',
        kind: 'primary',
        onclick: () => {
          const isUrl = typeUrl.checked;
          if (!version.value.trim()) return toast('버전을 입력하세요.', true);
          if (isUrl && !/^https?:\/\/\S+/i.test(url.value.trim())) return toast('http:// 또는 https:// 로 시작하는 주소를 입력하세요.', true);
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
    h('p', {}, '아래 내용으로 게시합니다. 게시 즉시 사용자 화면에는 새 버전만 표시됩니다.'),
    defs([
      ['가이드', `${g.title} (${CATEGORY[g.category]})`],
      ['버전', h('span', {}, curVer ? h('span', { class: 'muted' }, curVer + '  →  ') : null, h('b', {}, input.version), curVer ? '' : ' (첫 게시)')],
      input.isUrl ? ['연결 주소', input.url] : ['본문 파일', `${input.file.name} (${fmtSize(input.file.size)})`],
      input.attach.picked().length > 0 && ['붙임 파일', input.attach.picked().map((x) => `${x.name} (${fmtSize(x.size)})`).join('\n')],
      input.note && ['변경 내용', input.note],
      input.author && ['작성자', input.author],
    ]),
    curVer && h('p', { class: 'hint' }, `기존 ${curVer} 버전은 사용자 화면에서 숨겨지며, 버전 이력에서 언제든 원복할 수 있습니다.`),
    progress,
    status
  );
  const m = openModal({
    title: '업로드 확인',
    body,
    actions: [
      { label: '이전', onclick: () => m.close() },
      {
        label: '게시',
        kind: 'primary',
        onclick: (btn) =>
          run(btn, async () => {
            const payload = { version: input.version, note: input.note, author: input.author, type: input.isUrl ? 'url' : 'file' };
            const extra = input.attach.picked().length;
            const total = (input.isUrl ? 0 : 1) + extra;
            progress.hidden = status.hidden = total === 0;
            if (input.isUrl) payload.url = input.url;
            else {
              status.textContent = '본문 파일 업로드 중…';
              const up = await uploadFile(input.file, (p) => (progress.value = p / total));
              payload.fileId = up.id;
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
        ['이전 버전', previous ? `${previous} (숨김 처리, 원복 가능)` : '없음'],
        ['게시 시각', fmtDate(version.createdAt)],
        version.file ? ['본문 파일', `${version.file.name} (${fmtSize(version.file.size)})`] : ['연결 주소', version.url],
        version.attachments.length > 0 && ['붙임 파일', version.attachments.map((x) => x.name).join('\n')],
        version.file && ['SHA-256', h('code', { class: 'hash' }, version.file.sha256)],
      ])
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
    if (e.action === 'rollback') return `원복: ${e.from || '-'} → ${e.version}`;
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
          attachmentList(v.attachments)
        ),
        h(
          'td',
          { class: 'right actions' },
          !isCur && h('button', { class: 'btn small', onclick: (e) => rollback(v, data, e.currentTarget) }, '이 버전으로 원복'),
          h('button', { class: 'btn small', onclick: () => versionEditForm(g, v, refresh) }, '수정'),
          h('button', { class: 'btn small danger-text', onclick: (e) => remove(v, data, e.currentTarget, refresh) }, '삭제')
        )
      );
    });
    box.replaceChildren(
      data.versions.length
        ? h('table', { class: 'table' }, h('thead', {}, h('tr', {}, ['버전', '게시', '본문 · 붙임 파일', ''].map((t) => h('th', {}, t)))), h('tbody', {}, rows))
        : emptyBox('업로드된 버전이 없습니다.'),
      data.history.length > 0 && h('h3', { class: 'sub' }, '변경 기록'),
      h('ul', { class: 'log' }, data.history.map((e) => h('li', {}, h('span', { class: 'muted' }, fmtDate(e.at)), ' ', logLine(e), e.author ? ` (${e.author})` : '')))
    );
  };
  const rollback = async (v, data, btn) => {
    const cur = data.versions.find((x) => x.id === data.currentVersionId);
    const ok = await confirmDialog({
      title: '버전 원복',
      body: `사용자 화면에 표시되는 버전을 ${cur ? cur.version : '-'} 에서 ${v.version} (으)로 되돌립니다. 다른 버전은 삭제되지 않고 이력에 남습니다.`,
      okLabel: `${v.version} (으)로 원복`,
    });
    if (!ok) return;
    await run(btn, async () => {
      await api('POST', `/api/admin/guides/${g.id}/rollback`, { versionId: v.id, author: localStorage.getItem('aocr-author') || '' });
      toast(`${v.version} 버전으로 원복했습니다.`);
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
      body: `${v.version} 버전을 삭제합니다. 본문${v.attachments.length ? `과 붙임 파일 ${v.attachments.length}개` : ''}도 함께 삭제되며 되돌릴 수 없습니다. ${effect}`,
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

// 이미 올린 버전 수정: 버전명·변경 내용·작성자·붙임 파일. 본문 파일은 바꿀 수 없다.
function versionEditForm(g, v, onSaved) {
  const version = h('input', { type: 'text', maxlength: 30, value: v.version });
  const url = h('input', { type: 'url', maxlength: 2000, value: v.url || '' });
  const note = h('textarea', { rows: 3, maxlength: 1000 }, v.note);
  const author = h('input', { type: 'text', maxlength: 50, value: v.author });
  const attach = attachmentPicker(v.attachments);
  const progress = h('progress', { max: 1, value: 0, hidden: true });
  const m = openModal({
    title: `버전 수정 — ${g.title} ${v.version}`,
    body: h(
      'form',
      { class: 'form', onsubmit: (e) => e.preventDefault() },
      v.file
        ? h('div', { class: 'field' }, h('span', { class: 'field-label' }, '본문 파일'), h('span', {}, `${v.file.name} (${fmtSize(v.file.size)})`), h('span', { class: 'hint' }, '본문 파일은 바꿀 수 없습니다. 내용이 바뀌었다면 「새 버전 업로드」를 사용하세요.'))
        : field('가이드 사이트 주소', url),
      attach.node,
      field('버전', version),
      field('변경 내용', note),
      field('작성자', author),
      progress
    ),
    actions: [
      { label: '취소', onclick: () => m.close() },
      {
        label: '저장',
        kind: 'primary',
        onclick: (btn) =>
          run(btn, async () => {
            attach.check();
            progress.hidden = attach.picked().length === 0;
            const attachments = await attach.ids((p) => (progress.value = p));
            await api('PUT', `/api/admin/guides/${g.id}/versions/${v.id}`, { version: version.value, url: url.value, note: note.value, author: author.value, attachments });
            m.close();
            toast('버전 정보를 저장했습니다.');
            await onSaved();
          }).finally(() => (progress.hidden = true)),
      },
    ],
  });
}

// ------------------------------------------------------------ 관리 화면 (관리자 전용)
function adminPage() {
  const section = (title, addLabel, onAdd, headers, rows, emptyText) =>
    h(
      'div',
      { class: 'admin-section' },
      h('div', { class: 'admin-section-head' }, h('h2', {}, title, h('span', { class: 'muted' }, ` ${rows.length}건`)), h('button', { class: 'btn small primary', onclick: onAdd }, addLabel)),
      rows.length
        ? h('div', { class: 'table-wrap' }, h('table', { class: 'table' }, h('thead', {}, h('tr', {}, headers.map((t) => h('th', {}, t)))), h('tbody', {}, rows)))
        : emptyBox(emptyText)
    );
  const guideRows = state.guides.map((g) => {
    const cur = g.current;
    return h(
      'tr',
      {},
      h('td', {}, CATEGORY[g.category]),
      h('td', {}, h('a', { href: '#/guide/' + g.id }, g.title)),
      h('td', {}, cur ? h('span', { class: 'badge version' }, cur.version) : h('span', { class: 'badge warn' }, '미게시')),
      h('td', {}, cur ? (cur.file ? cur.file.name : '외부 링크') : '-', cur && cur.attachments.length > 0 && h('div', { class: 'muted' }, `붙임 ${cur.attachments.length}개`)),
      h('td', {}, fmtDate(g.updatedAt)),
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
  const noticeRows = state.notices.map((n) =>
    h(
      'tr',
      {},
      h('td', {}, n.title),
      h('td', {}, h('span', { class: 'badge ' + STATUS[n.status][1] }, STATUS[n.status][0]), n.popup && h('span', { class: 'badge' }, '팝업')),
      h('td', {}, period(n)),
      h('td', {}, n.attachments.length ? `${n.attachments.length}개` : '-'),
      h('td', { class: 'right actions' }, h('button', { class: 'btn small', onclick: () => noticeForm(n) }, '수정'), h('button', { class: 'btn small danger-text', onclick: () => deleteItem('notices', n, '공지') }, '삭제'))
    )
  );
  const linkRows = state.links.map((l) =>
    h(
      'tr',
      {},
      h('td', {}, l.title),
      h('td', { class: 'url' }, h('a', { href: l.url, target: '_blank', rel: 'noopener noreferrer' }, l.url)),
      h('td', { class: 'right actions' }, h('button', { class: 'btn small', onclick: () => linkForm(l) }, '수정'), h('button', { class: 'btn small danger-text', onclick: () => deleteItem('links', l, '사이트 링크') }, '삭제'))
    )
  );
  return h(
    'section',
    {},
    pageHead('관리', '가이드·공지·관련 사이트를 한곳에서 등록·수정·삭제합니다.'),
    section('가이드', '+ 가이드 추가', () => guideForm(null, 'user'), ['구분', '제목', '현재 버전', '본문 파일', '최근 변경', ''], guideRows, '등록된 가이드가 없습니다.'),
    section('공지', '+ 공지 등록', () => noticeForm(null), ['제목', '상태', '게시 기간', '첨부', ''], noticeRows, '등록된 공지가 없습니다.'),
    section('관련 사이트', '+ 사이트 추가', () => linkForm(null), ['이름', '주소', ''], linkRows, '등록된 사이트가 없습니다.')
  );
}

// ------------------------------------------------------------ 관련 사이트
function linksPage() {
  return h(
    'section',
    {},
    pageHead('관련 사이트', 'Agentic OCR과 연결된 서비스와 참고 사이트입니다.', state.admin && h('button', { class: 'btn primary', onclick: () => linkForm(null) }, '+ 사이트 추가')),
    state.links.length
      ? h(
          'div',
          { class: 'grid' },
          state.links.map((l) =>
            h(
              'article',
              { class: 'card' },
              h('a', { class: 'card-main', href: l.url, target: '_blank', rel: 'noopener noreferrer' }, h('div', { class: 'card-top' }, h('h3', {}, l.title, ' ↗')), l.description && h('p', { class: 'card-desc' }, l.description), h('div', { class: 'card-meta url' }, l.url)),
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
    body: h('form', { class: 'form', onsubmit: (e) => e.preventDefault() }, field('사이트 이름', title), field('주소', url), field('설명', desc, '선택')),
    actions: [
      { label: '취소', onclick: () => m.close() },
      {
        label: '저장',
        kind: 'primary',
        onclick: (btn) =>
          run(btn, async () => {
            const body = { title: title.value, url: url.value, description: desc.value };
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
  const ok = await confirmDialog({ title: `${label} 삭제`, body: `「${item.title}」 을(를) 삭제합니다. 되돌릴 수 없습니다.`, okLabel: '삭제', danger: true });
  if (!ok) return;
  await run(null, async () => {
    await api('DELETE', `/api/admin/${kind}/${item.id}`);
    await load();
    toast('삭제했습니다.');
  });
}

// ------------------------------------------------------------ 공지
const STATUS = { active: ['게시중', 'ok'], scheduled: ['예정', 'warn'], ended: ['종료', 'off'] };
const period = (n) => (n.startAt || n.endAt ? `${n.startAt ? fmtDate(n.startAt) : '즉시'} ~ ${n.endAt ? fmtDate(n.endAt) : '계속'}` : '상시 게시');

const attachmentList = (files) =>
  files.length > 0 &&
  h('ul', { class: 'attachments' }, files.map((f) => h('li', {}, h('a', { href: fileUrl(f, true), download: dlName(f) }, '📎 ' + f.name), h('span', { class: 'muted' }, ' ' + fmtSize(f.size)))));

function noticesPage() {
  return h(
    'section',
    {},
    pageHead('공지사항', null, state.admin && h('button', { class: 'btn primary', onclick: () => noticeForm(null) }, '+ 공지 등록')),
    state.notices.length
      ? h(
          'div',
          { class: 'stack' },
          state.notices.map((n) =>
            h(
              'article',
              { class: 'card notice' },
              h(
                'div',
                { class: 'card-main' },
                h(
                  'div',
                  { class: 'card-top' },
                  h('h3', {}, n.title),
                  state.admin && h('span', { class: 'badge ' + STATUS[n.status][1] }, STATUS[n.status][0]),
                  state.admin && n.popup && h('span', { class: 'badge' }, '팝업')
                ),
                h('div', { class: 'card-meta' }, state.admin ? `게시 기간: ${period(n)}` : `${fmtDate(n.startAt || n.createdAt)} 게시`),
                markdown(n.body),
                attachmentList(n.attachments)
              ),
              state.admin &&
                h('div', { class: 'admin-bar' }, h('button', { class: 'btn small', onclick: () => noticeForm(n) }, '수정'), h('button', { class: 'btn small danger-text', onclick: () => deleteItem('notices', n, '공지') }, '삭제'))
            )
          )
        )
      : emptyBox('게시 중인 공지가 없습니다.')
  );
}

function noticeForm(n) {
  const title = h('input', { type: 'text', maxlength: 100, value: n ? n.title : '' });
  const body = h('textarea', { rows: 7, maxlength: 10000 }, n ? n.body : '');
  const startAt = h('input', { type: 'datetime-local', value: n ? toLocalInput(n.startAt) : '' });
  const endAt = h('input', { type: 'datetime-local', value: n ? toLocalInput(n.endAt) : '' });
  const popup = h('input', { type: 'checkbox', checked: n ? n.popup : true });
  const files = h('input', { type: 'file', multiple: true });
  let kept = n ? n.attachments.slice() : [];
  const keptBox = h('ul', { class: 'attachments' });
  const drawKept = () =>
    keptBox.replaceChildren(
      ...kept.map((f) =>
        h('li', {}, '📎 ' + f.name, ' ', h('button', { class: 'btn small danger-text', type: 'button', onclick: () => ((kept = kept.filter((x) => x !== f)), drawKept()) }, '제거'))
      )
    );
  drawKept();
  const progress = h('progress', { max: 1, value: 0, hidden: true });

  const m = openModal({
    title: n ? '공지 수정' : '공지 등록',
    wide: true,
    body: h(
      'form',
      { class: 'form', onsubmit: (e) => e.preventDefault() },
      field('제목', title),
      field('내용', body, 'Markdown 문법을 쓸 수 있습니다.'),
      h('div', { class: 'row' }, field('게시 시작', startAt, '비우면 즉시 게시'), field('게시 종료', endAt, '비우면 계속 게시')),
      h('label', { class: 'check' }, popup, ' 접속 시 팝업으로 띄우기 (게시 기간 동안)'),
      h('div', { class: 'field' }, h('span', { class: 'field-label' }, '첨부파일'), keptBox, files, h('span', { class: 'hint' }, `여러 개 선택 가능 · 최대 10개 · 파일당 ${state.maxUploadMb}MB`)),
      progress
    ),
    actions: [
      { label: '취소', onclick: () => m.close() },
      {
        label: '저장',
        kind: 'primary',
        onclick: (btn) =>
          run(btn, async () => {
            if (!title.value.trim()) throw new Error('제목을 입력하세요.');
            const picked = [...files.files];
            if (kept.length + picked.length > 10) throw new Error('첨부파일은 10개까지 가능합니다.');
            const ids = kept.map((f) => f.id);
            progress.hidden = picked.length === 0;
            for (let i = 0; i < picked.length; i++) {
              const up = await uploadFile(picked[i], (p) => (progress.value = (i + p) / picked.length));
              ids.push(up.id);
              kept.push(up); // 저장이 실패해 다시 시도해도 같은 파일을 또 올리지 않도록
            }
            files.value = '';
            drawKept();
            const payload = { title: title.value, body: body.value, startAt: fromLocalInput(startAt.value), endAt: fromLocalInput(endAt.value), popup: popup.checked, attachments: ids };
            await (n ? api('PUT', '/api/admin/notices/' + n.id, payload) : api('POST', '/api/admin/notices', payload));
            m.close();
            await load();
            toast('공지를 저장했습니다.');
          }).finally(() => (progress.hidden = true)),
      },
    ],
  });
}

// 접속 시 팝업: 게시 기간 중이고 '오늘 하루 보지 않기'를 누르지 않은 공지를 차례로 표시
function showPopups() {
  const today = new Date().toDateString();
  const hiddenKey = (n) => `aocr-notice-hide-${n.id}`;
  const queue = state.notices.filter((n) => n.popup && n.status === 'active' && localStorage.getItem(hiddenKey(n)) !== today);
  const next = (i) => {
    const n = queue[i];
    if (!n) return;
    const skip = h('input', { type: 'checkbox' });
    const m = openModal({
      title: `공지 · ${n.title}`,
      body: h(
        'div',
        {},
        markdown(n.body),
        attachmentList(n.attachments),
        h('div', { class: 'popup-foot' }, h('label', { class: 'check' }, skip, ' 오늘 하루 보지 않기'), queue.length > 1 && h('span', { class: 'muted' }, `${i + 1} / ${queue.length}`))
      ),
      onClose: () => {
        if (skip.checked) localStorage.setItem(hiddenKey(n), today);
        next(i + 1);
      },
      actions: [{ label: i + 1 < queue.length ? '다음 공지' : '닫기', kind: 'primary', onclick: () => m.close() }],
    });
  };
  next(0);
}

// ------------------------------------------------------------ 관리자 로그인
function loginDialog() {
  const pw = h('input', { type: 'password', autocomplete: 'current-password' });
  const submit = (btn) =>
    run(btn, async () => {
      await api('POST', '/api/admin/login', { password: pw.value });
      m.close();
      await load();
      toast('관리자 모드로 전환했습니다. 「관리」 탭에서 전체 목록을 관리할 수 있습니다.');
    });
  const m = openModal({
    title: '관리자 로그인',
    body: h(
      'form',
      {
        class: 'form',
        onsubmit: (e) => {
          e.preventDefault();
          submit(null);
        },
      },
      field('관리자 비밀번호', pw, MOCK ? `미리보기 모드 비밀번호: ${MOCK.password}` : '가이드·공지·사이트 링크를 등록하고 관리할 수 있습니다.')
    ),
    actions: [
      { label: '취소', onclick: () => m.close() },
      { label: '로그인', kind: 'primary', onclick: submit },
    ],
  });
}

async function logout() {
  await api('POST', '/api/admin/logout', {});
  if (currentRoute().name === 'admin') location.hash = '#/user';
  await load();
  toast('로그아웃했습니다.');
}

// ------------------------------------------------------------ 시작
window.addEventListener('hashchange', render);
load()
  .then(showPopups)
  .catch((err) => document.getElementById('view').replaceChildren(emptyBox('불러오지 못했습니다.', err.message)));
