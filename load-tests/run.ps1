# Runs the k6 load tests from the official k6 Docker image (no k6 install needed).
#
#   .\load-tests\run.ps1 -Test throughput
#   .\load-tests\run.ps1 -Test all
#   .\load-tests\run.ps1 -Test websocket -Target cluster
#   .\load-tests\run.ps1 -Test throughput -Env @{ RATE = "200"; DURATION = "60s" }
#
# -Target local    API on :3000, workers' metrics on :9101 (npm run dev + dev:workers)
# -Target cluster  2 API instances behind nginx on :8080, workers' metrics on :9201
#                  (docker compose --profile cluster up -d --build)
#
# Results are written to load-tests/results/<test>.json; summarise them with
#   npm run results

param(
  [ValidateSet('throughput', 'websocket', 'failure', 'all')]
  [string]$Test = 'all',
  [ValidateSet('local', 'cluster')]
  [string]$Target = 'local',
  [hashtable]$Env = @{}
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$k6Image = 'grafana/k6:0.54.0'

if ($Target -eq 'cluster') {
  $baseUrl = 'http://host.docker.internal:8080'
  $workerMetrics = 'http://host.docker.internal:9201/metrics'
} else {
  $baseUrl = 'http://host.docker.internal:3000'
  $workerMetrics = 'http://host.docker.internal:9101/metrics'
}

# Fresh API key for the "Load Test" tenant (high rate limit, templates), in
# the database of the target: the cluster has its own (pingflow_cluster).
Push-Location $root
$savedDbUrl = $env:DATABASE_URL
try {
  if ($Target -eq 'cluster') {
    $env:DATABASE_URL = 'postgres://pingflow:pingflow@localhost:5433/pingflow_cluster'
  }
  $setup = node scripts/setup-load-test.js | ConvertFrom-Json
} finally {
  $env:DATABASE_URL = $savedDbUrl
  Pop-Location
}
New-Item -ItemType Directory -Force (Join-Path $PSScriptRoot 'results') | Out-Null

$tests = if ($Test -eq 'all') { @('throughput', 'websocket', 'failure') } else { @($Test) }
foreach ($t in $tests) {
  Write-Host "`n>>> k6: $t against $Target ($baseUrl)" -ForegroundColor Cyan
  $envArgs = @(
    '-e', "BASE_URL=$baseUrl",
    '-e', "API_KEY=$($setup.apiKey)",
    '-e', "WORKER_METRICS_URL=$workerMetrics",
    '-e', "TARGET=$Target"
  )
  foreach ($k in $Env.Keys) { $envArgs += @('-e', "$k=$($Env[$k])") }

  # Docker Desktop resolves host.docker.internal to this machine by itself.
  # (Don't add --add-host ...:host-gateway: it overrides that with an
  # address that refuses connections on Docker Desktop for Windows.)
  # k6 writes log lines to stderr; Windows PowerShell 5 turns those into
  # errors, so don't let 'Stop' abort the run because of them.
  $ErrorActionPreference = 'Continue'
  docker run --rm `
    -v "${PSScriptRoot}:/scripts" -w /scripts `
    @envArgs $k6Image run --quiet "$t.js" 2>&1 | ForEach-Object { "$_" }
  $ErrorActionPreference = 'Stop'
}
