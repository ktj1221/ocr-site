#!/bin/sh
# Agentic OCR Enterprise 가이드 센터 - 폐쇄망 k8s 설치/업데이트 (인터넷 불필요)
#
#   ./install-k8s.sh          점검 -> 이미지 올리기 -> 배포
#   ./install-k8s.sh check    점검만 (아무것도 바꾸지 않음)
#   ./install-k8s.sh render   적용될 k8s 설정만 출력
#   ./install-k8s.sh password 관리자 비밀번호 초기화 (잊었을 때)
#
# 설정은 config.env 에서 바꾼다. 다시 실행하면 새 버전으로 업데이트되고 데이터는 유지된다.
set -eu
cd "$(dirname "$0")"

say() { printf '%s\n' "$*"; }
die() { printf '\n[실패] %s\n' "$*" >&2; exit 1; }

MODE="${1:-all}"
case "$MODE" in all | check | render | password) ;; *) die "알 수 없는 명령입니다: $MODE (check, render, password 중 하나)" ;; esac
[ -f config.env ] || die "config.env 가 없습니다. 묶음을 푼 폴더에서 실행하세요."
. ./config.env

APP=agentic-ocr-guide
TAR="$(ls agentic-ocr-guide-image-*.tar 2>/dev/null | head -n 1 || true)"
[ -n "$TAR" ] || die "이미지 파일(agentic-ocr-guide-image-*.tar)이 없습니다."
VERSION="$(basename "$TAR" .tar | sed 's/^agentic-ocr-guide-image-//')"
LOCAL_IMAGE="localhost/$APP:$VERSION"
REPO="${REGISTRY:-localhost}/$APP"
IMAGE="$REPO:$VERSION"
k() { kubectl -n "$NAMESPACE" "$@"; }

# ---------------------------------------------------------------- 설정 점검
problems=0
need() { say "  [필요] $*"; problems=$((problems + 1)); }
[ -n "$REGISTRY" ] || [ "$SKIP_PUSH" = yes ] || need "REGISTRY: 내부 이미지 저장소 주소를 입력하세요."
[ -n "$HOST_NAME" ] || [ -n "$NODE_PORT" ] || need "HOST_NAME(접속 주소) 또는 NODE_PORT(노드 포트)를 입력하세요."
[ -n "$STORAGE_CLASS" ] || { [ -n "$NFS_SERVER" ] && [ -n "$NFS_PATH" ]; } || need "NFS_SERVER 와 NFS_PATH 를 입력하세요. (또는 STORAGE_CLASS)"
case "$REGISTRY" in *://*) need "REGISTRY 에는 http:// 나 https:// 를 넣지 마세요." ;; esac
case "$HOST_NAME" in *://* | */*) need "HOST_NAME 에는 http:// 나 / 를 넣지 마세요." ;; esac
[ -z "$NFS_PATH" ] || case "$NFS_PATH" in /*) ;; *) need "NFS_PATH 는 / 로 시작해야 합니다." ;; esac
[ "$problems" -eq 0 ] || die "config.env 에서 위 항목을 고친 뒤 다시 실행하세요."

TLS=no
[ -f "$TLS_CERT" ] && [ -f "$TLS_KEY" ] && TLS=yes

# ---------------------------------------------------------------- 매니페스트: k8s/ 를 그대로 두고 설정만 덧씌운다
rm -rf generated
mkdir generated
{
  cat <<YAML
# install-k8s.sh 가 config.env 로 만든 파일. 직접 고치지 마세요.
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
namespace: $NAMESPACE
resources:
  - ../k8s
images:
  - name: registry.example.internal/agentic-ocr-guide
    newName: $REPO
    newTag: "$VERSION"
patches:
  - target: { kind: Namespace }
    patch: |-
      - { op: replace, path: /metadata/name, value: "$NAMESPACE" }
  - target: { kind: PersistentVolumeClaim }
    patch: |-
      - { op: replace, path: /spec/resources/requests/storage, value: "$STORAGE_SIZE" }
YAML
  if [ -n "$STORAGE_CLASS" ]; then
    cat <<YAML
      - { op: replace, path: /spec/storageClassName, value: "$STORAGE_CLASS" }
      - { op: replace, path: /spec/accessModes, value: [ReadWriteOnce] }
      - { op: remove, path: /spec/volumeName }
  - patch: |-
      \$patch: delete
      apiVersion: v1
      kind: PersistentVolume
      metadata:
        name: agentic-ocr-guide-data
YAML
  else
    cat <<YAML
  - target: { kind: PersistentVolume }
    patch: |-
      - { op: replace, path: /spec/capacity/storage, value: "$STORAGE_SIZE" }
      - { op: replace, path: /spec/mountOptions/0, value: "nfsvers=$NFS_VERSION" }
      - { op: replace, path: /spec/nfs/server, value: "$NFS_SERVER" }
      - { op: replace, path: /spec/nfs/path, value: "$NFS_PATH" }
YAML
  fi
  if [ -n "$NODE_PORT" ]; then
    cat <<YAML
  - target: { kind: Service }
    patch: |-
      - { op: add, path: /spec/type, value: NodePort }
      - { op: add, path: /spec/ports/0/nodePort, value: $NODE_PORT }
YAML
  fi
  if [ -n "$IMAGE_PULL_SECRET" ]; then
    cat <<YAML
  - target: { kind: Deployment }
    patch: |-
      - { op: add, path: /spec/template/spec/imagePullSecrets, value: [{ name: "$IMAGE_PULL_SECRET" }] }
YAML
  fi
  if [ -z "$HOST_NAME" ]; then
    cat <<YAML
  - patch: |-
      \$patch: delete
      apiVersion: networking.k8s.io/v1
      kind: Ingress
      metadata:
        name: agentic-ocr-guide
YAML
  else
    cat <<YAML
  - target: { kind: Ingress }
    patch: |-
      - { op: replace, path: /spec/ingressClassName, value: "$INGRESS_CLASS" }
      - { op: replace, path: /spec/rules/0/host, value: "$HOST_NAME" }
YAML
    if [ "$TLS" = yes ]; then
      say "      - { op: replace, path: /spec/tls/0/hosts/0, value: \"$HOST_NAME\" }"
    else
      say "      - { op: remove, path: /spec/tls }"
    fi
  fi
} > generated/kustomization.yaml

command -v kubectl >/dev/null 2>&1 || die "kubectl 이 없습니다. k8s 를 관리하는 서버에서 실행하세요."
kubectl kustomize generated > generated/all.yaml || die "k8s 설정을 만들지 못했습니다. config.env 값을 확인하세요."
if [ "$MODE" = render ]; then
  cat generated/all.yaml
  exit 0
fi

# ---------------------------------------------------------------- 환경 점검
say "[1/4] 점검"
if [ -f SHA256SUMS ]; then
  sha256sum -c SHA256SUMS >/dev/null 2>&1 || die "파일이 손상되었습니다. 묶음을 다시 옮겨 주세요.  (자세히: sha256sum -c SHA256SUMS)"
  say "  [정상] 파일 손상 없음"
fi
kubectl version >/dev/null 2>&1 || die "k8s 클러스터에 연결하지 못했습니다. kubectl get nodes 가 되는지 확인하세요."
say "  [정상] 클러스터 연결: $(kubectl config current-context 2>/dev/null || echo 기본)"

TOOL=""
if [ "$SKIP_PUSH" != yes ] && [ "$MODE" != password ]; then
  for t in podman docker nerdctl; do
    if command -v "$t" >/dev/null 2>&1; then TOOL="$t"; break; fi
  done
  [ -n "$TOOL" ] || die "podman, docker, nerdctl 중 하나가 필요합니다. 이미지를 이미 올렸다면 config.env 에서 SKIP_PUSH=\"yes\" 로 바꾸세요."
  say "  [정상] 이미지 도구: $TOOL"
fi
if [ -n "$STORAGE_CLASS" ]; then
  kubectl get storageclass "$STORAGE_CLASS" >/dev/null 2>&1 || die "StorageClass 가 없습니다: $STORAGE_CLASS"
fi
if [ -n "$HOST_NAME" ]; then
  kubectl get ingressclass "$INGRESS_CLASS" >/dev/null 2>&1 || die "Ingress 클래스가 없습니다: $INGRESS_CLASS  (목록: kubectl get ingressclass)"
  [ "$TLS" = yes ] || say "  [주의] 인증서($TLS_CERT, $TLS_KEY)가 없어 HTTP 로 설치합니다. 관리자 비밀번호가 암호화되지 않은 채 전송됩니다."
fi
if [ "$MODE" = check ]; then
  say ""
  say "점검을 통과했습니다. ./install-k8s.sh 를 실행하면 설치합니다."
  exit 0
fi

# ---------------------------------------------------------------- 비밀번호
ask_password() {
  if [ -n "${ADMIN_PASSWORD:-}" ]; then PW="$ADMIN_PASSWORD"; return; fi
  [ -t 0 ] || die "비밀번호를 입력받을 수 없습니다. ADMIN_PASSWORD 환경변수로 지정하세요."
  trap 'stty echo' EXIT INT TERM
  stty -echo
  printf '  관리자 비밀번호 (8자 이상): '; read -r PW; printf '\n'
  printf '  한 번 더 입력: '; read -r PW2; printf '\n'
  stty echo
  trap - EXIT INT TERM
  [ "$PW" = "$PW2" ] || die "두 비밀번호가 다릅니다."
}
apply_password() {
  ask_password
  [ "${#PW}" -ge 8 ] || die "비밀번호는 8자 이상이어야 합니다."
  k apply -f - >/dev/null <<YAML
apiVersion: v1
kind: Secret
metadata:
  name: agentic-ocr-guide-admin
data:
  password: $(printf %s "$PW" | base64 | tr -d '\n')
YAML
  PW=""
}
if [ "$MODE" = password ]; then
  k get deploy "$APP" >/dev/null 2>&1 || die "설치된 사이트가 없습니다. 먼저 ./install-k8s.sh 로 설치하세요."
  say "관리자 비밀번호를 초기화합니다. 이전과 다른 비밀번호를 입력하세요."
  apply_password
  k rollout restart "deploy/$APP" >/dev/null
  k rollout status "deploy/$APP" --timeout=180s
  say "완료: 새 비밀번호로 로그인하세요."
  exit 0
fi

# ---------------------------------------------------------------- 이미지
if [ "$SKIP_PUSH" = yes ]; then
  say "[2/4] 이미지 올리기: 건너뜀 (SKIP_PUSH=yes) - $IMAGE 가 준비되어 있어야 합니다."
else
  say "[2/4] 이미지 올리기: $IMAGE"
  "$TOOL" load -i "$TAR" >/dev/null || die "이미지를 불러오지 못했습니다."
  "$TOOL" tag "$LOCAL_IMAGE" "$IMAGE"
  if [ "$TOOL" = podman ] && [ "$REGISTRY_INSECURE" = yes ]; then
    podman push --tls-verify=false "$IMAGE" || die "레지스트리에 올리지 못했습니다. podman login ${REGISTRY%%/*} 후 다시 실행하세요."
  else
    "$TOOL" push "$IMAGE" || die "레지스트리에 올리지 못했습니다. $TOOL login ${REGISTRY%%/*} 후 다시 실행하세요."
  fi
fi

# ---------------------------------------------------------------- 배포
say "[3/4] 배포: 네임스페이스 $NAMESPACE"
kubectl get namespace "$NAMESPACE" >/dev/null 2>&1 || kubectl create namespace "$NAMESPACE" --save-config >/dev/null
if k get secret agentic-ocr-guide-admin >/dev/null 2>&1; then
  say "  기존 관리자 비밀번호를 그대로 사용합니다."
else
  apply_password
fi
if [ -n "$HOST_NAME" ] && [ "$TLS" = yes ]; then
  k create secret tls agentic-ocr-guide-tls --cert="$TLS_CERT" --key="$TLS_KEY" --dry-run=client -o yaml | k apply -f - >/dev/null
fi
kubectl apply -f generated/all.yaml

say "[4/4] 시작 확인 (최대 3분)"
if ! k rollout status "deploy/$APP" --timeout=180s; then
  say ""
  say "---- Pod 상태"
  k get pod -o wide || true
  say "---- 저장소(PVC)"
  k get pvc || true
  say "---- 경고"
  k get events --field-selector type=Warning --sort-by=.lastTimestamp -o custom-columns=대상:.involvedObject.kind,원인:.reason,내용:.message | tail -n 10 || true
  say "---- 로그"
  k logs "deploy/$APP" --tail=20 || true
  die "사이트가 시작되지 않았습니다. 위 내용과 k8s/README.md 의 「문제 확인」을 참고하세요."
fi
say ""
if [ -n "$HOST_NAME" ]; then
  if [ "$TLS" = yes ]; then say "완료: https://$HOST_NAME"; else say "완료: http://$HOST_NAME"; fi
else
  say "완료: http://<노드IP>:$NODE_PORT"
fi
