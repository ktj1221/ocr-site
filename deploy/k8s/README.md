# 폐쇄망 Kubernetes 배포 (NFS PV)

**대부분은 묶음의 `config.env`를 채우고 `./install-k8s.sh`를 실행하면 됩니다.** 스크립트가 파일 손상·클러스터 연결·설정 누락을 먼저 점검하고, 실패하면 원인을 보여줍니다. NFS 폴더 준비(아래 2번)만 먼저 해 두세요.

아래는 스크립트 없이 직접 배포할 때의 절차입니다.

## 1. 값 바꾸기

`[변경]`, `[확인]` 표시가 있는 곳을 환경에 맞게 고칩니다.

| 파일 | 항목 |
|---|---|
| `kustomization.yaml` | 내부 레지스트리 주소, 이미지 태그 |
| `storage.yaml` | NFS 서버·경로·버전, 용량 |
| `ingress.yaml` | 접속 호스트명, Ingress 클래스 |

## 2. NFS 폴더 준비

컨테이너는 UID/GID 1000으로 실행됩니다. NFS 서버에서 한 번 실행합니다.

```bash
mkdir -p /export/agentic-ocr-guide
chown 1000:1000 /export/agentic-ocr-guide
chmod 750 /export/agentic-ocr-guide
```

`all_squash`를 쓰는 export라면 `anonuid`에 지정된 사용자가 쓸 수 있어야 합니다. 모든 워커 노드에 NFS 클라이언트(`nfs-utils` 또는 `nfs-common`)가 필요합니다.

## 3. 이미지 올리기

```bash
podman load -i agentic-ocr-guide-image-1.8.0.tar
podman tag localhost/agentic-ocr-guide:1.8.0 registry.example.internal/agentic-ocr-guide:1.8.0
podman push registry.example.internal/agentic-ocr-guide:1.8.0
```

## 4. 배포

아래는 매니페스트가 있는 폴더에서 실행합니다. 비밀번호와 인증서는 파일로 저장하지 않고 직접 만듭니다.

```bash
kubectl apply -f namespace.yaml
read -rs -p '관리자 비밀번호: ' PW; echo
printf %s "$PW" | kubectl -n agentic-ocr-guide create secret generic agentic-ocr-guide-admin --from-file=password=/dev/stdin
unset PW
kubectl -n agentic-ocr-guide create secret tls agentic-ocr-guide-tls --cert=tls.crt --key=tls.key
kubectl apply -k .
kubectl -n agentic-ocr-guide rollout status deploy/agentic-ocr-guide
```

비밀번호는 사이트의 「관리」 탭에서 바꿀 수 있고, 재시작해도 유지됩니다. **잊었을 때는** Secret을 이전과 다른 값으로 다시 만들고 재시작하면 그 값으로 초기화됩니다.

```bash
kubectl -n agentic-ocr-guide delete secret agentic-ocr-guide-admin
# 위의 create secret generic 명령을 새 비밀번호로 다시 실행한 뒤
kubectl -n agentic-ocr-guide rollout restart deploy/agentic-ocr-guide
```

## 운영 시 주의

- **Pod를 2개 이상으로 늘리지 마세요.** 데이터를 서로 덮어씁니다. HPA도 쓰지 않습니다.
- 업데이트하면 새 Pod가 뜰 때까지 접속이 잠시 끊깁니다. 관리자 로그인은 유지됩니다. (1.5.x 이하에서 올릴 때는 한 번 다시 로그인)
- 백업은 사이트의 「관리」 → 「백업·배포」 → 「전체 백업 받기」로 받을 수 있습니다. 저장소를 직접 백업한다면 NFS 폴더 전체가 대상입니다.
- 모니터링에는 `/healthz/storage`를 쓰세요. 저장소에 실제로 써 보고, 문제가 있으면 503을 돌려줍니다. 저장소 장애는 재시작으로 풀리지 않으므로 Pod의 probe는 `/healthz`를 그대로 둡니다.
- Ingress에서 TLS를 끝내지 않으면 관리자 비밀번호가 평문으로 전송됩니다.

## 문제 확인

| 증상 | 확인할 것 |
|---|---|
| 로그에 `데이터 폴더에 쓸 수 없습니다` | NFS 폴더 소유자가 1000:1000인지, export가 `rw`인지 |
| Pod가 `ContainerCreating`에서 멈춤 | `kubectl describe pod`의 마운트 오류, 노드의 NFS 클라이언트·방화벽(2049) |
| 업로드할 때 용량 제한 안내 | `proxy-body-size`와 `MAX_UPLOAD_MB` |
| 화면에 `저장소에 접근하지 못했습니다` | Pod 로그의 오류 코드, NFS 서버 상태 |
