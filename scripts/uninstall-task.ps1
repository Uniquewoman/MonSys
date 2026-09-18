<#
  Removes MonSys auto-start (whichever variant install-task.ps1 set up:
  the scheduled task and/or the Startup-folder launcher). Does not touch
  data/ or logs/ - your monitoring history, sites, nodes, and users are kept.

  Run from a normal PowerShell prompt:
    powershell -ExecutionPolicy Bypass -File .\scripts\uninstall-task.ps1
#>

$ErrorActionPreference = 'Stop'
$removed = $false

$task = Get-ScheduledTask -TaskName 'MonSys' -ErrorAction SilentlyContinue
if ($task) {
  Stop-ScheduledTask -TaskName 'MonSys' -ErrorAction SilentlyContinue
  Unregister-ScheduledTask -TaskName 'MonSys' -Confirm:$false
  Write-Host "Scheduled task 'MonSys' removed."
  $removed = $true
}

$launcherVbs = Join-Path ([Environment]::GetFolderPath('Startup')) 'MonSys.vbs'
if (Test-Path $launcherVbs) {
  Remove-Item -Force $launcherVbs
  Write-Host "Startup launcher removed: $launcherVbs"
  $removed = $true
}

if (-not $removed) {
  Write-Host "No MonSys auto-start found - nothing to remove."
} else {
  Write-Host "If a server process is still running, stop it from Task Manager (node.exe) or restart your machine."
}
