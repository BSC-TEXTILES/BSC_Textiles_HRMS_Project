<#
.SYNOPSIS
    One-click start for BSC Textiles HRMS (used by START-HRMS.bat).
.DESCRIPTION
    Does everything needed to get from a fresh checkout to a working login page:
      1. Checks Node.js 20+ is installed.
      2. Creates .env from .env.example if it is missing.
      3. Runs `npm install` when node_modules is missing.
      4. Starts the local MySQL instance (start-mysql.ps1).
      5. First run only: creates and seeds the database (setup-database.ps1).
         Detected by checking whether the database already has tables, so
         existing data is never re-seeded or overwritten.
      6. Starts backend (:4000) + frontend (:3000) and opens the browser
         once the login page responds.
#>

param(
    [string]$DatabaseName = "bsc_textiles_hrms",
    [string]$MySqlPath = "C:\Program Files\MySQL\MySQL Server 8.0\bin\mysql.exe",
    [int]$MySqlPort = 3307,
    [string]$MySqlRootPassword = "password",
    [string]$AppUrl = "http://localhost:3000/login",
    [switch]$NoBrowser
)

$ErrorActionPreference = "Continue"
$RepoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$Host.UI.RawUI.WindowTitle = "BSC Textiles HRMS"

function Step([int]$n, [string]$text) {
    Write-Host ""
    Write-Host "[$n/6] $text" -ForegroundColor Cyan
}
function Ok([string]$text)   { Write-Host "      OK  $text" -ForegroundColor Green }
function Warn([string]$text) { Write-Host "      !   $text" -ForegroundColor Yellow }
function Fail([string]$text) {
    Write-Host ""
    Write-Host "  PROBLEM: $text" -ForegroundColor Red
    Write-Host ""
    Read-Host "Press Enter to close"
    exit 1
}

Write-Host "============================================================" -ForegroundColor Cyan
Write-Host "   BSC Textiles HRMS  -  One-Click Start" -ForegroundColor Cyan
Write-Host "============================================================" -ForegroundColor Cyan

# --- 1. Node.js ---------------------------------------------------------------
Step 1 "Checking Node.js"
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
    Fail "Node.js is not installed. Install Node.js 20 LTS from https://nodejs.org and run START-HRMS.bat again."
}
$nodeVersion = (& node -v).TrimStart('v')
if ([int]($nodeVersion.Split('.')[0]) -lt 20) {
    Fail "Node.js $nodeVersion is too old. Install Node.js 20 or newer from https://nodejs.org."
}
Ok "Node.js $nodeVersion"

# --- 2. .env ------------------------------------------------------------------
Step 2 "Checking configuration (.env)"
$envPath = Join-Path $RepoRoot ".env"
if (-not (Test-Path $envPath)) {
    Copy-Item (Join-Path $RepoRoot ".env.example") $envPath
    Warn ".env was missing - created it from .env.example. Review it before going live."
} else {
    Ok ".env found"
}

# --- 3. npm packages ----------------------------------------------------------
Step 3 "Checking installed packages"
Push-Location $RepoRoot
try {
    if (-not (Test-Path (Join-Path $RepoRoot "node_modules"))) {
        Warn "Packages not installed yet - running npm install (first time takes a few minutes) ..."
        npm install
        if ($LASTEXITCODE -ne 0) { Fail "npm install failed. Check your internet connection and try again." }
    }
    Ok "Packages installed"
} finally { Pop-Location }

# --- 4. MySQL -----------------------------------------------------------------
Step 4 "Starting MySQL database server"
& (Join-Path $PSScriptRoot "start-mysql.ps1") -Port $MySqlPort
if ($LASTEXITCODE -ne 0) {
    Fail "MySQL could not start. See logs\mysql-startup.log for details."
}
Ok "MySQL running on port $MySqlPort"

# --- 5. Database (first run only) --------------------------------------------
Step 5 "Checking database"
function Get-TableCount {
    $sql = "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='$DatabaseName';"
    foreach ($auth in @(@('--skip-password'), @("-p$MySqlRootPassword"))) {
        $out = & $MySqlPath -u root @auth -P $MySqlPort -h 127.0.0.1 -N -B -e $sql 2>$null
        if ($LASTEXITCODE -eq 0 -and $out) { return [int]($out | Select-Object -First 1) }
    }
    return -1
}

if (-not (Test-Path $MySqlPath)) {
    Warn "mysql.exe not found at $MySqlPath - skipping the database check."
} else {
    $tables = Get-TableCount
    if ($tables -gt 0) {
        Ok "Database '$DatabaseName' is ready ($tables tables) - existing data kept"
    } elseif ($tables -eq 0) {
        Warn "Database is empty - running first-time setup (schema, migrations, demo data) ..."
        & (Join-Path $PSScriptRoot "setup-database.ps1") -MySqlRootPassword $MySqlRootPassword -DatabaseName $DatabaseName -MySqlPath $MySqlPath
        if ($LASTEXITCODE -ne 0) { Fail "Database setup failed. Scroll up for the error." }
        Ok "Database created and seeded"
    } else {
        Warn "Could not log in to MySQL as root to check the database. Continuing; the app will report any database problem."
    }
}

# --- 6. Start the app ---------------------------------------------------------
Step 6 "Starting HRMS (backend :4000, website :3000)"
if (-not $NoBrowser) {
    # Open the browser in the background once the login page answers.
    Start-Job -ArgumentList $AppUrl -ScriptBlock {
        param($url)
        for ($i = 0; $i -lt 180; $i++) {
            try {
                $r = Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 5
                if ($r.StatusCode -lt 500) { Start-Process $url; return }
            } catch { }
            Start-Sleep -Seconds 2
        }
    } | Out-Null
}

Write-Host ""
Write-Host "  The browser opens automatically when the app is ready: $AppUrl" -ForegroundColor White
Write-Host "  Demo login:  admin@bsctextiles.com  /  password123" -ForegroundColor White
Write-Host "  Inside the app press Ctrl+K to jump to any page." -ForegroundColor White
Write-Host "  Keep this window open while using HRMS. Close it (or run STOP-HRMS.bat) to stop." -ForegroundColor Yellow
Write-Host ""

Push-Location $RepoRoot
try { npm run dev } finally { Pop-Location }
