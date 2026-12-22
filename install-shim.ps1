# Installs the pi-tsp dispatchers over the npm `pi` shims and tells Tern to run
# Pi as typed (keep_tui) instead of opening its ACP chat. Idempotent; backs up
# the originals to shim\originals on first run.
param(
  [string]$PiDir = '',
  [switch]$NoSettings
)
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Definition
$shim = Join-Path $here 'shim'
$originals = Join-Path $shim 'originals'
$exe = Join-Path $here 'dist\pi-tsp.exe'
$exePosix = $exe -replace '\\', '/'
New-Item -ItemType Directory -Force -Path $originals | Out-Null

if (-not $PiDir) {
  $cmd = Get-Command pi.ps1 -ErrorAction SilentlyContinue
  if ($cmd) { $PiDir = Split-Path -Parent $cmd.Source }
}
if (-not $PiDir -or -not (Test-Path (Join-Path $PiDir 'pi.cmd'))) {
  $PiDir = 'D:\tools\nodejs'
}
if (-not (Test-Path (Join-Path $PiDir 'pi.cmd'))) {
  throw "pi.cmd not found in $PiDir"
}

foreach ($name in 'pi.cmd', 'pi.ps1', 'pi') {
  $target = Join-Path $PiDir $name
  $backup = Join-Path $originals $name
  if (-not (Test-Path $backup)) {
    Copy-Item $target $backup -Force
  }
  $content = Get-Content (Join-Path $shim $name) -Raw -Encoding UTF8
  $content = $content.Replace('__PI_TSP_EXE__', $exe).Replace('__PI_TSP_EXE_POSIX__', $exePosix)
  [System.IO.File]::WriteAllText($target, $content, (New-Object System.Text.UTF8Encoding($false)))
}
Write-Host "Installed pi dispatchers in $PiDir (TSP executable: $exe)"

if (-not $NoSettings) {
  $settingsDir = Join-Path $env:APPDATA 'Tern'
  $settingsPath = Join-Path $settingsDir 'settings.json'
  New-Item -ItemType Directory -Force -Path $settingsDir | Out-Null
  if (Test-Path $settingsPath) {
    $backup = Join-Path $originals 'tern-settings.json'
    if (-not (Test-Path $backup)) {
      Copy-Item $settingsPath $backup -Force
    }
    $settings = Get-Content $settingsPath -Raw -Encoding UTF8 | ConvertFrom-Json
  } else {
    $settings = [pscustomobject]@{}
  }
  if (-not $settings.PSObject.Properties['agents']) {
    $settings | Add-Member -MemberType NoteProperty -Name agents -Value ([pscustomobject]@{})
  }
  $agents = $settings.agents
  if (-not $agents.PSObject.Properties['keep_tui']) {
    $agents | Add-Member -MemberType NoteProperty -Name keep_tui -Value @()
  }
  $keep = @($agents.keep_tui)
  if ($keep -notcontains 'pi') {
    $agents.keep_tui = @($keep + 'pi')
  }
  $json = $settings | ConvertTo-Json -Depth 10
  [System.IO.File]::WriteAllText($settingsPath, $json, (New-Object System.Text.UTF8Encoding($false)))
  Write-Host "Tern settings updated: agents.keep_tui includes pi ($settingsPath)"
}
