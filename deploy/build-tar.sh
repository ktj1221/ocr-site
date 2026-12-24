#!/bin/sh
# 배포용 tar 생성 (인터넷이 되는 Linux/WSL/Git Bash + podman 환경에서 실행)
#   ./deploy/build-tar.sh            -> dist/agentic-ocr-guide-deploy-<버전>.tar
# 선택 환경변수: PLATFORM (기본 linux/amd64)
set -eu

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

VERSION="$(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' package.json | head -n 1)"
PLATFORM="${PLATFORM:-linux/amd64}"
IMAGE="localhost/agentic-ocr-guide:$VERSION"
OUT="dist/agentic-ocr-guide-deploy-$VERSION"

echo "[1/3] 이미지 빌드: $IMAGE ($PLATFORM)"
podman build --platform "$PLATFORM" -t "$IMAGE" -f Containerfile .

echo "[2/3] 이미지 저장"
rm -rf "$OUT" "$OUT.tar"
mkdir -p "$OUT"
podman save -o "$OUT/agentic-ocr-guide-image-$VERSION.tar" "$IMAGE"
cp deploy/run.sh deploy/install-k8s.sh deploy/config.env deploy/INSTALL.txt "$OUT/"
cp -r deploy/k8s "$OUT/"
chmod +x "$OUT/run.sh" "$OUT/install-k8s.sh"
(cd "$OUT" && find . -type f ! -name config.env ! -name SHA256SUMS | sed "s#^\./##" | sort | xargs sha256sum > SHA256SUMS)

echo "[3/3] 배포 묶음 생성"
tar -C dist -cf "$OUT.tar" "agentic-ocr-guide-deploy-$VERSION"
rm -rf "$OUT"

echo
echo "완료: $OUT.tar"
echo "이 파일 하나를 폐쇄망 서버로 옮긴 뒤 INSTALL.txt 순서대로 설치하세요."
