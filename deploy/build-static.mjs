// 서버 없이 열리는 미리보기용 단일 HTML 생성
//
//   node deploy/build-static.mjs     -> dist/agentic-ocr-guide-preview.html
//
// 화면(public/)의 CSS·JS·라이브러리를 한 파일에 넣고, 서버 대신 public/mock-api.js 를 붙인다.
// 등록한 가이드·공지는 그 브라우저에만 저장되므로 화면 확인·시연용이다.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const pub = (rel) => fs.readFileSync(path.join(ROOT, 'public', rel), 'utf8');
// 인라인 스크립트 안의 "</script" 가 태그를 닫아버리지 않도록 처리
const js = (rel) => `<script>\n${pub(rel).replace(/<\/script/gi, '<\\/script')}\n</script>`;
const must = (html, from, to) => {
  if (!html.includes(from)) throw new Error('index.html 에서 찾지 못했습니다: ' + from);
  return html.replace(from, () => to);
};

const BANNER_CSS = `
.preview-banner { padding: 7px 16px; background: #fdf2d8; color: #6b4600; font-size: 13px; text-align: center; border-bottom: 1px solid #f0dca8; }
`;
const BANNER = `<div class="preview-banner" role="note"><b>미리보기 모드</b> · 서버에 연결되지 않은 화면입니다. 등록한 가이드와 공지는 이 브라우저에만 저장되며 다른 사람에게는 보이지 않습니다.</div>`;

let html = pub('index.html');
html = must(html, '<link rel="icon" href="favicon.svg" type="image/svg+xml">', `<link rel="icon" href="data:image/svg+xml,${encodeURIComponent(pub('favicon.svg'))}">`);
html = must(html, '<link rel="stylesheet" href="style.css">', `<style>\n${pub('style.css')}${BANNER_CSS}</style>`);
html = must(html, '<body>', `<body>\n  ${BANNER}`);
html = must(html, '<script src="vendor/purify.min.js"></script>', js('vendor/purify.min.js'));
html = must(html, '<script src="vendor/marked.umd.js"></script>', [js('vendor/marked.umd.js'), js('vendor/jszip.min.js'), js('vendor/docx-preview.min.js')].join('\n'));
html = must(html, '<script src="app.js"></script>', `<script>window.AOCR_BUILD = ${JSON.stringify({ version: VERSION, builtAt: new Date().toISOString() })};</script>\n` + js('mock-api.js') + '\n' + js('app.js'));
html = must(html, '<title>Agentic OCR 가이드 센터</title>', '<title>Agentic OCR 가이드 센터 (미리보기)</title>');

const out = path.join(ROOT, 'dist', 'agentic-ocr-guide-preview.html');
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, html);
console.log(`완료: ${path.relative(ROOT, out)} (${(html.length / 1024).toFixed(0)} KB)`);
