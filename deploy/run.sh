#!/bin/sh
# Agentic OCR 가이드 센터 - 폐쇄망 서버 설치/업데이트 스크립트
#
#   ADMIN_PASSWORD='비밀번호' ./run.sh
#
# 선택 환경변수: HOST_PORT(기본 8080), MAX_UPLOAD_MB(기본 500), ADMIN_IDLE_MINUTES(기본 30)
# 다시 실행하면 컨테이너만 새 이미지로 교체되고, 데이터(볼륨)는 그대로 유지된다.
set -eu

NAME=agentic-ocr-guide
VOLUME=agentic-ocr-guide-data
HOST_PORT="${HOST_PORT:-8080}"
MAX_UPLOAD_MB="${MAX_UPLOAD_MB:-500}"
DIR="$(cd "$(dirname "$0")" && pwd)"

if [ -z "${ADMIN_PASSWORD:-}" ]; then
  echo "ADMIN_PASSWORD 환경변수를 지정하세요.  예) ADMIN_PASSWORD='...' ./run.sh" >&2
  exit 1
fi

TAR="$(ls "$DIR"/agentic-ocr-guide-image-*.tar 2>/dev/null | sort | tail -n 1 || true)"
if [ -z "$TAR" ]; then
  echo "이미지 파일(agentic-ocr-guide-image-*.tar)을 이 스크립트와 같은 폴더에 두세요." >&2
  exit 1
fi
VERSION="$(basename "$TAR" .tar | sed 's/^agentic-ocr-guide-image-//')"
IMAGE="localhost/agentic-ocr-guide:$VERSION"

echo "[1/3] 이미지 불러오기: $TAR"
podman load -i "$TAR"

echo "[2/3] 데이터 볼륨 확인: $VOLUME"
podman volume exists "$VOLUME" || podman volume create "$VOLUME"

echo "[3/3] 컨테이너 실행: $NAME ($IMAGE)"
podman rm -f "$NAME" >/dev/null 2>&1 || true
podman run -d \
  --name "$NAME" \
  --restart=always \
  -p "$HOST_PORT:8080" \
  -e ADMIN_PASSWORD="$ADMIN_PASSWORD" \
  -e MAX_UPLOAD_MB="$MAX_UPLOAD_MB" \
  -e ADMIN_IDLE_MINUTES="${ADMIN_IDLE_MINUTES:-30}" \
  -v "$VOLUME:/data" \
  "$IMAGE"

echo
echo "완료: http://<서버주소>:$HOST_PORT"
echo "로그 확인: podman logs -f $NAME"
