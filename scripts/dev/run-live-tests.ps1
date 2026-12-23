<#
Runs the backend test suite against a local PostgreSQL (no Docker).
Env overrides: AURA_PG_HOME (dir containing bin/), AURA_PG_DATA, AURA_PG_LOG,
AURA_PYTHON (python.exe of a 3.14 venv). Extra arguments are passed to pytest.
#>
$ErrorActionPreference = 'Stop'
$root = Resolve-Path (Join-Path $PSScriptRoot '..\..')
$pgHome = if ($env:AURA_PG_HOME) { $env:AURA_PG_HOME } else { 'C:\claude-tmp\aura-pg\bin-extract\pgsql' }
$pgData = if ($env:AURA_PG_DATA) { $env:AURA_PG_DATA } else { 'C:\claude-tmp\aura-pg\data' }
$pgLog = if ($env:AURA_PG_LOG) { $env:AURA_PG_LOG } else { 'C:\claude-tmp\aura-pg\pg.log' }
$python = if ($env:AURA_PYTHON) { $env:AURA_PYTHON } else { 'D:\AURA AI\.venv314\Scripts\python.exe' }

& "$pgHome\bin\pg_isready.exe" -h 127.0.0.1 -p 5432 | Out-Null
if ($LASTEXITCODE -ne 0) {
    Start-Process -FilePath "$pgHome\bin\pg_ctl.exe" -WindowStyle Hidden -Wait -ArgumentList @(
        '-D', "`"$pgData`"", '-l', "`"$pgLog`"", '-w', '-o', '"-c listen_addresses=127.0.0.1 -p 5432"', 'start')
}
$env:AURA_TEST_ADMIN_DATABASE_URL = 'postgresql+asyncpg://aura:aura-test-admin@127.0.0.1:5432/aura_test'
$env:AURA_TEST_APP_DATABASE_URL = 'postgresql+asyncpg://aura_test_app:aura-test@127.0.0.1:5432/aura_test'
# No Valkey locally: connecting to a missing Valkey blocks the Windows proactor loop, so disable rate limiting.
if (-not $env:AURA_RATE_LIMIT_ENABLED) { $env:AURA_RATE_LIMIT_ENABLED = 'false' }
Push-Location (Join-Path $root 'backend')
try { & $python -m pytest -q @args; exit $LASTEXITCODE } finally { Pop-Location }
