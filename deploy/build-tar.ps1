# Build the offline deployment tar on Windows (needs podman with a running machine + internet).
#   powershell -ExecutionPolicy Bypass -File deploy\build-tar.ps1
# Output: dist\agentic-ocr-guide-deploy-<version>.tar
param([string]$Platform = "linux/amd64")

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

$version = (Get-Content package.json -Raw -Encoding UTF8 | ConvertFrom-Json).version
$image = "localhost/agentic-ocr-guide:$version"
$name = "agentic-ocr-guide-deploy-$version"
$out = Join-Path "dist" $name

Write-Host "[1/3] Build image: $image ($Platform)"
podman build --platform $Platform -t $image -f Containerfile .
if ($LASTEXITCODE -ne 0) { throw "podman build failed" }

Write-Host "[2/3] Save image"
if (Test-Path $out) { Remove-Item -Recurse -Force $out }
if (Test-Path "$out.tar") { Remove-Item -Force "$out.tar" }
New-Item -ItemType Directory -Force $out | Out-Null
podman save -o (Join-Path $out "agentic-ocr-guide-image-$version.tar") $image
if ($LASTEXITCODE -ne 0) { throw "podman save failed" }
Copy-Item deploy\run.sh, deploy\install-k8s.sh, deploy\config.env, deploy\INSTALL.txt $out
Copy-Item -Recurse deploy\k8s $out
# Checksums (config.env is edited by the user, so it is excluded). LF line endings for sha256sum.
$base = (Resolve-Path $out).Path
$sums = Get-ChildItem -Recurse -File $base | Where-Object { $_.Name -ne "config.env" } | ForEach-Object {
  (Get-FileHash $_.FullName -Algorithm SHA256).Hash.ToLower() + "  " + $_.FullName.Substring($base.Length + 1).Replace("\", "/") + "`n"
}
[IO.File]::WriteAllText((Join-Path $base "SHA256SUMS"), ($sums -join ""))

Write-Host "[3/3] Create bundle"
tar -C dist -cf "$out.tar" $name
if ($LASTEXITCODE -ne 0) { throw "tar failed" }
Remove-Item -Recurse -Force $out

Write-Host ""
Write-Host "Done: $out.tar"
Write-Host "Copy this single file to the closed-network server and follow INSTALL.txt."
