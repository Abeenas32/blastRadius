<#
.SYNOPSIS
  Run the ChangePilot eval inside Dockerfile.eval, with the hardening from ARCH 10.

.DESCRIPTION
  Stages (run from the project root):
    build     build the image
    prepare   NETWORK ON.  Clone every case, fetch both commits, npm ci (no scripts) at both: fills the npm cache.
    classify  NETWORK NONE. eval --classifier-only (config B). npm is offline; the PR's tests have no network at all.
    llm       INTERNAL NETWORK + allowlist proxy. eval --configs <list>. Only the ChangePilot process can reach
              the LLM host; install/test processes never get the proxy settings (src/utils/exec.ts env allowlist).
    all       build, prepare, classify.  (llm is never implied: it can cost money.)

  Every run: non-root uid 10001, --cap-drop=ALL, no-new-privileges, pids/memory/cpu limits, read-only root FS.
  Writable: the named volumes changepilot-work (/app/.changepilot) and changepilot-home (/home/runner, npm cache),
  a small /tmp tmpfs, and the host folder eval/results.

.EXAMPLE
  .\eval\docker\run.ps1 all
  .\eval\docker\run.ps1 llm -Configs A,C,D,E
  .\eval\docker\run.ps1 llm -Configs A,C,D,E -Runs 3 -Fresh   # ignore an unfinished run's checkpoint
#>
param(
  [Parameter(Mandatory = $true, Position = 0)]
  [ValidateSet("build", "prepare", "classify", "llm", "all")]
  [string]$Stage,
  # string[]: PowerShell turns an unquoted `-Configs A,C,D,E` into an array; joined back to "A,C,D,E" below.
  [string[]]$Configs = @("A"),
  [int]$Runs = 1,
  # The llm stage saves each finished case and, after a crash, continues where it stopped (src/eval/checkpoint.ts).
  # -Fresh ignores that checkpoint and starts the eval over.
  [switch]$Fresh,
  # Hosts the LLM stage may reach: the NVIDIA endpoint only.
  [string]$AllowHosts = "integrate.api.nvidia.com",
  [string]$Memory = "6g",
  [int]$Cpus = 4
)

$ErrorActionPreference = "Stop"
$Image = "changepilot-eval:local"
$Root = (Resolve-Path "$PSScriptRoot/../..").Path
$Network = "changepilot-sandbox"
$ProxyName = "changepilot-egress"

function Invoke-Docker {
  & docker @args
  if ($LASTEXITCODE -ne 0) { throw "docker $($args[0]) failed with exit code $LASTEXITCODE" }
}

# Hardening shared by every container this script starts.
$Hardening = @(
  "--rm",
  "--user", "10001:10001",
  "--cap-drop=ALL",
  "--security-opt=no-new-privileges",
  "--pids-limit=1024",
  "--memory=$Memory", "--memory-swap=$Memory",   # swap = memory: no extra swap beyond the limit
  "--cpus=$Cpus",
  "--read-only",
  "--tmpfs", "/tmp:rw,nosuid,nodev,size=256m"
)

# Mounts for the eval container. The fixture repo is read-only: the eval clones it into the work volume.
New-Item -ItemType Directory -Force "$Root/eval/results" | Out-Null
$Mounts = @(
  "-v", "changepilot-work:/app/.changepilot",
  "-v", "changepilot-home:/home/runner",
  "-v", "$Root/eval/results:/app/eval/results"
)
if (Test-Path "$Root/.changepilot/fixtures") {
  $Mounts += @("-v", "$Root/.changepilot/fixtures:/app/.changepilot/fixtures:ro")
}
$OfflineNpm = @("-v", "$Root/eval/docker/npmrc-offline:/usr/local/etc/npmrc:ro")

function Build {
  Invoke-Docker build -f "$Root/Dockerfile.eval" -t $Image $Root
}

function Prepare {
  Invoke-Docker run @Hardening @Mounts --network bridge --entrypoint node $Image --import tsx eval/docker/warm.ts
}

function Classify {
  Invoke-Docker run @Hardening @Mounts @OfflineNpm --network none $Image eval --classifier-only --runs $Runs
}

function Llm {
  if (-not (Test-Path "$Root/.env")) { throw ".env not found: copy .env.example to .env and add your key first." }

  # A fresh random token per run: the proxy only tunnels for requests that carry it.
  $Token = [Convert]::ToHexString([System.Security.Cryptography.RandomNumberGenerator]::GetBytes(24)).ToLower()

  # --internal: containers on this network have no route to the outside world.
  docker network inspect $Network *> $null
  if ($LASTEXITCODE -ne 0) { Invoke-Docker network create --internal $Network | Out-Null }

  docker rm -f $ProxyName *> $null
  # The proxy is started on the normal network (so it can reach the LLM host), then joined to the internal one.
  Invoke-Docker run -d @Hardening --name $ProxyName --network bridge `
    -e "ALLOW_HOSTS=$AllowHosts" -e "PROXY_TOKEN=$Token" `
    --entrypoint node $Image eval/docker/egress-proxy.mjs | Out-Null
  try {
    Invoke-Docker network connect --alias egress $Network $ProxyName
    # NODE_USE_ENV_PROXY makes Node's built-in fetch use HTTPS_PROXY (src/agent/llm.ts uses plain fetch).
    Invoke-Docker run @Hardening @Mounts @OfflineNpm --network $Network `
      --env-file "$Root/.env" `
      -e NODE_USE_ENV_PROXY=1 -e "HTTPS_PROXY=http://changepilot:$Token@egress:3128" `
      $Image eval --configs ($Configs -join ",") --runs $Runs @(if ($Fresh) { "--fresh" })
  } finally {
    Write-Host "--- egress proxy log ---"
    docker logs $ProxyName
    docker rm -f $ProxyName *> $null
  }
}

switch ($Stage) {
  "build"    { Build }
  "prepare"  { Prepare }
  "classify" { Classify }
  "llm"      { Llm }
  "all"      { Build; Prepare; Classify }
}
