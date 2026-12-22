#!/usr/bin/env pwsh
$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent
$tsp = "__PI_TSP_EXE__"
if ($env:TERM_PROGRAM -eq "tern" -and $env:TERN_TSP -ne "0" -and -not $env:TMUX -and -not $env:STY -and -not $env:ZELLIJ -and (Test-Path $tsp)) {
  if ($MyInvocation.ExpectingInput) {
    $input | & $tsp @args
  } else {
    & $tsp @args
  }
  exit $LASTEXITCODE
}

$exe=""
if ($PSVersionTable.PSVersion -lt "6.0" -or $IsWindows) {
  # Fix case when both the Windows and Linux builds of Node
  # are installed in the same directory
  $exe=".exe"
}
$ret=0
if (Test-Path "$basedir/node$exe") {
  # Support pipeline input
  if ($MyInvocation.ExpectingInput) {
    $input | & "$basedir/node$exe"  "$basedir/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js" $args
  } else {
    & "$basedir/node$exe"  "$basedir/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js" $args
  }
  $ret=$LASTEXITCODE
} else {
  # Support pipeline input
  if ($MyInvocation.ExpectingInput) {
    $input | & "node$exe"  "$basedir/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js" $args
  } else {
    & "node$exe"  "$basedir/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js" $args
  }
  $ret=$LASTEXITCODE
}
exit $ret
