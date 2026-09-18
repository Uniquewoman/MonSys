<#
  Sets MonSys up to start automatically when you log on, running hidden in
  the background with output going to .\logs\ instead of a console window.

  It tries a Windows Scheduled Task first (nicer to manage), and if that is
  not permitted it falls back to a launcher in your Startup folder - both
  need no admin rights and both are removed by uninstall-task.ps1.

  Run from a normal PowerShell prompt:
    powershell -ExecutionPolicy Bypass -File .\scripts\install-task.ps1
#>

$ErrorActionPreference = 'Stop'

$projectDir = Split-Path -Parent $PSScriptRoot
$logDir = Join-Path $projectDir 'logs'
if (-not (Test-Path $logDir)) {
  New-Item -ItemType Directory -Path $logDir | Out-Null
}

$nodeCmd = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $nodeCmd) {
  throw "node.exe not found on PATH. Install Node.js first, then re-run this script."
}

$logOut = Join-Path $logDir 'server.log'
$logErr = Join-Path $logDir 'server-error.log'

$inner = "Start-Process -FilePath '$nodeCmd' -ArgumentList 'server.js' " +
         "-WorkingDirectory '$projectDir' -WindowStyle Hidden " +
         "-RedirectStandardOutput '$logOut' -RedirectStandardError '$logErr'"

# --- Attempt 1: Scheduled Task ---
$taskInstalled = $false
try {
  $action = New-ScheduledTaskAction -Execute 'powershell.exe' `
    -Argument "-NoProfile -WindowStyle Hidden -Command `"$inner`""
  $trigger = New-ScheduledTaskTrigger -AtLogOn
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
  Register-ScheduledTask -TaskName 'MonSys' -Action $action -Trigger $trigger `
    -Settings $settings -Description 'MonSys monitoring dashboard (auto-start)' -Force -ErrorAction Stop | Out-Null
  $taskInstalled = $true
} catch {
  Write-Host "Scheduled task not permitted here ($($_.Exception.Message.Trim())) - using the Startup folder instead."
}

if ($taskInstalled) {
  Write-Host "Scheduled task 'MonSys' installed."
  Write-Host "It will start automatically the next time you log on."
  Write-Host ""
  Write-Host "To start it right now:  Start-ScheduledTask -TaskName 'MonSys'"
} else {
  # --- Attempt 2: Startup-folder launcher (never needs special rights) ---
  $startupDir = [Environment]::GetFolderPath('Startup')
  $launcherPs1 = Join-Path $projectDir 'scripts\start-monsys-hidden.ps1'
  $launcherVbs = Join-Path $startupDir 'MonSys.vbs'

  Set-Content -Encoding utf8 -Path $launcherPs1 -Value $inner
  # WScript with window mode 0 => completely hidden, no console flash.
  $vbs = 'CreateObject("WScript.Shell").Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -File ""' + $launcherPs1 + '""", 0, False'
  Set-Content -Encoding ascii -Path $launcherVbs -Value $vbs

  Write-Host "Startup launcher installed: $launcherVbs"
  Write-Host "MonSys will start automatically the next time you log on."
  Write-Host ""
  Write-Host ('To start it right now:  wscript.exe "' + $launcherVbs + '"')
}

Write-Host ""
Write-Host "To check that it is running:  Invoke-WebRequest http://127.0.0.1:5055 -UseBasicParsing"
Write-Host "Logs: $logOut and $logErr"
Write-Host "To remove auto-start later: powershell -ExecutionPolicy Bypass -File .\scripts\uninstall-task.ps1"
