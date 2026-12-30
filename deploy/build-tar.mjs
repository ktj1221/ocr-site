// 배포용 tar 생성 - podman/docker 없이 동작 (Node.js 20+ 와 인터넷만 필요)
//
//   node deploy/build-tar.mjs        -> dist/agentic-ocr-guide-deploy-<버전>.tar
//
// 베이스 이미지(node:24-alpine)를 Docker Hub 에서 직접 내려받고, 그 위에 앱 파일 레이어를
// 얹어 `podman load` 가 읽을 수 있는 docker-archive 형식의 이미지 tar 를 만든다.
// Containerfile 과 같은 결과물을 만들도록 유지할 것 (복사 대상, 환경변수, 실행 명령).
// 선택 환경변수: ARCH(기본 amd64), BASE_TAG(기본 24-alpine)
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const ARCH = process.env.ARCH || 'amd64';
const BASE_REPO = 'library/node';
const BASE_TAG = process.env.BASE_TAG || '24-alpine';
const IMAGE = `localhost/agentic-ocr-guide:${VERSION}`;
const BUNDLE = `agentic-ocr-guide-deploy-${VERSION}`;
const NOW = new Date();

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

// ---------------------------------------------------------------- tar 작성 (ustar)
function tarHeader({ name, size = 0, mode, uid = 0, gid = 0, dir = false }) {
  if (Buffer.byteLength(name) > 100) throw new Error('경로가 너무 깁니다: ' + name);
  const b = Buffer.alloc(512);
  const oct = (n, len) => n.toString(8).padStart(len - 1, '0') + '\0';
  b.write(name, 0, 100, 'utf8');
  b.write(oct(mode, 8), 100);
  b.write(oct(uid, 8), 108);
  b.write(oct(gid, 8), 116);
  b.write(oct(size, 12), 124);
  b.write(oct(Math.floor(NOW.getTime() / 1000), 12), 136);
  b.write('        ', 148); // 체크섬 계산 중에는 공백
  b.write(dir ? '5' : '0', 156);
  b.write('ustar\0' + '00', 257);
  let sum = 0;
  for (const byte of b) sum += byte;
  b.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
  return b;
}
const pad = (size) => Buffer.alloc((512 - (size % 512)) % 512);
const TAR_END = Buffer.alloc(1024);

function tarBuffer(entries) {
  const parts = [];
  for (const e of entries) {
    parts.push(tarHeader({ ...e, size: e.data ? e.data.length : 0 }));
    if (e.data) parts.push(e.data, pad(e.data.length));
  }
  parts.push(TAR_END);
  return Buffer.concat(parts);
}

function writeTarFile(file, entries) {
  const fd = fs.openSync(file, 'w');
  try {
    for (const e of entries) {
      fs.writeSync(fd, tarHeader({ ...e, size: e.data ? e.data.length : 0 }));
      if (e.data) {
        fs.writeSync(fd, e.data);
        fs.writeSync(fd, pad(e.data.length));
      }
    }
    fs.writeSync(fd, TAR_END);
  } finally {
    fs.closeSync(fd);
  }
}

// ---------------------------------------------------------------- 앱 레이어
function appLayer() {
  const entries = [{ name: 'app/', mode: 0o755, dir: true }];
  const addFile = (rel) => entries.push({ name: 'app/' + rel, mode: 0o644, data: fs.readFileSync(path.join(ROOT, rel)) });
  const addDir = (rel) => {
    entries.push({ name: `app/${rel}/`, mode: 0o755, dir: true });
    for (const d of fs.readdirSync(path.join(ROOT, rel), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (d.isDirectory()) addDir(`${rel}/${d.name}`);
      else if (d.isFile()) addFile(`${rel}/${d.name}`);
    }
  };
  addFile('package.json');
  entries.push({ name: 'app/build.json', mode: 0o644, data: Buffer.from(JSON.stringify({ builtAt: NOW.toISOString() })) }); // 화면에 빌드 시각 표시
  addDir('server');
  addDir('public');
  // 데이터 폴더는 컨테이너 실행 계정(node, uid 1000) 소유 - 볼륨이 이 소유권을 물려받는다
  entries.push({ name: 'data/', mode: 0o755, uid: 1000, gid: 1000, dir: true });
  return { buf: tarBuffer(entries), count: entries.length };
}

// ---------------------------------------------------------------- 베이스 이미지 내려받기
const REGISTRY = 'https://registry-1.docker.io';
let token = '';

async function registry(pathname, accept) {
  const res = await fetch(`${REGISTRY}/v2/${BASE_REPO}/${pathname}`, {
    headers: { Authorization: `Bearer ${token}`, ...(accept ? { Accept: accept } : {}) },
  });
  if (!res.ok) throw new Error(`레지스트리 요청 실패 (${res.status}): ${pathname}`);
  return Buffer.from(await res.arrayBuffer());
}

async function blob(digest) {
  const buf = await registry('blobs/' + digest);
  if ('sha256:' + sha256(buf) !== digest) throw new Error('내려받은 파일의 해시가 일치하지 않습니다: ' + digest);
  return buf;
}

function decompress(buf) {
  if (buf[0] === 0x1f && buf[1] === 0x8b) return zlib.gunzipSync(buf);
  if (buf.readUInt32LE(0) === 0xfd2fb528) return zlib.zstdDecompressSync(buf);
  return buf;
}

async function pullBase() {
  const t = await fetch(`https://auth.docker.io/token?service=registry.docker.io&scope=repository:${BASE_REPO}:pull`);
  if (!t.ok) throw new Error(`레지스트리 인증 실패 (${t.status})`);
  token = (await t.json()).token;

  const types = [
    'application/vnd.oci.image.index.v1+json',
    'application/vnd.docker.distribution.manifest.list.v2+json',
    'application/vnd.oci.image.manifest.v1+json',
    'application/vnd.docker.distribution.manifest.v2+json',
  ].join(', ');
  let manifest = JSON.parse(await registry('manifests/' + BASE_TAG, types));
  if (manifest.manifests) {
    const m = manifest.manifests.find((x) => x.platform && x.platform.os === 'linux' && x.platform.architecture === ARCH);
    if (!m) throw new Error(`linux/${ARCH} 용 베이스 이미지를 찾지 못했습니다.`);
    manifest = JSON.parse(await registry('manifests/' + m.digest, types));
  }
  const config = JSON.parse(await blob(manifest.config.digest));
  const layers = [];
  for (const [i, l] of manifest.layers.entries()) {
    process.stdout.write(`      레이어 ${i + 1}/${manifest.layers.length} (${(l.size / 1024 / 1024).toFixed(1)} MB)\n`);
    const raw = decompress(await blob(l.digest));
    const id = sha256(raw);
    if (config.rootfs.diff_ids[i] !== 'sha256:' + id) throw new Error(`베이스 레이어 ${i + 1} 검증 실패`);
    layers.push({ id, buf: raw });
  }
  return { config, layers };
}

// ---------------------------------------------------------------- 조립
console.log(`[1/4] 베이스 이미지 내려받기: node:${BASE_TAG} (linux/${ARCH})`);
const base = await pullBase();

console.log('[2/4] 앱 레이어 만들기');
const app = appLayer();
const appId = sha256(app.buf);
console.log(`      파일/폴더 ${app.count}개, ${(app.buf.length / 1024).toFixed(0)} KB`);

console.log('[3/4] 이미지 조립: ' + IMAGE);
const config = base.config;
config.created = NOW.toISOString();
config.config = {
  ...config.config,
  Env: [...(config.config.Env || []), 'NODE_ENV=production', 'PORT=8080', 'DATA_DIR=/data', 'TZ=Asia/Seoul'],
  WorkingDir: '/app',
  User: 'node',
  Cmd: ['node', 'server/server.js'],
  ExposedPorts: { '8080/tcp': {} },
  Volumes: { '/data': {} },
};
config.rootfs.diff_ids.push('sha256:' + appId);
config.history = [...(config.history || []), { created: NOW.toISOString(), created_by: 'deploy/build-tar.mjs: agentic-ocr-guide ' + VERSION }];
const configBuf = Buffer.from(JSON.stringify(config));
const configName = sha256(configBuf) + '.json';
const layers = [...base.layers, { id: appId, buf: app.buf }];
const manifest = [{ Config: configName, RepoTags: [IMAGE], Layers: layers.map((l) => `${l.id}/layer.tar`) }];

const imageBuf = tarBuffer([
  { name: configName, mode: 0o644, data: configBuf },
  ...layers.flatMap((l) => [
    { name: l.id + '/', mode: 0o755, dir: true },
    { name: `${l.id}/layer.tar`, mode: 0o644, data: l.buf },
  ]),
  { name: 'manifest.json', mode: 0o644, data: Buffer.from(JSON.stringify(manifest)) },
]);

const dist = path.join(ROOT, 'dist');
fs.mkdirSync(dist, { recursive: true });
console.log('[4/4] 배포 묶음 만들기');
const lf = (rel) => Buffer.from(fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n'));
const helm = fs.readdirSync(path.join(ROOT, 'deploy/helm'), { recursive: true, withFileTypes: true })
  .map((d) => ({ dir: d.isDirectory(), rel: path.relative(path.join(ROOT, 'deploy'), path.join(d.parentPath, d.name)).split(path.sep).join('/') }));
const bundleTar = path.join(dist, BUNDLE + '.tar');
const files = [
  { name: `agentic-ocr-guide-image-${VERSION}.tar`, mode: 0o644, data: imageBuf },
  { name: 'run.sh', mode: 0o755, data: lf('deploy/run.sh') },
  { name: 'INSTALL.txt', mode: 0o644, data: lf('deploy/INSTALL.txt') },
  ...helm.filter((h) => !h.dir).map((h) => ({ name: h.rel, mode: h.rel.endsWith('.sh') ? 0o755 : 0o644, data: lf('deploy/' + h.rel) })),
];
// 옮기는 도중 손상됐는지 확인하는 목록. helm 폴더는 환경에 맞게 고쳐 쓰는 파일이라 뺀다.
const sums = files.filter((f) => !f.name.startsWith('helm/')).map((f) => `${sha256(f.data)}  ${f.name}\n`).join('');
writeTarFile(bundleTar, [
  { name: BUNDLE + '/', mode: 0o755, dir: true },
  { name: BUNDLE + '/helm/', mode: 0o755, dir: true },
  ...helm.filter((h) => h.dir).map((h) => ({ name: `${BUNDLE}/${h.rel}/`, mode: 0o755, dir: true })),
  ...[...files, { name: 'SHA256SUMS', mode: 0o644, data: Buffer.from(sums) }].map((f) => ({ ...f, name: `${BUNDLE}/${f.name}` })),
]);

const size = (fs.statSync(bundleTar).size / 1024 / 1024).toFixed(1);
console.log(`\n완료: ${path.relative(ROOT, bundleTar)} (${size} MB)`);
console.log(`      sha256 ${crypto.createHash('sha256').update(fs.readFileSync(bundleTar)).digest('hex')}`);
console.log('이 파일 하나를 폐쇄망 서버로 옮긴 뒤 INSTALL.txt 순서대로 설치하세요.');
