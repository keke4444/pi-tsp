@ECHO off
SETLOCAL
IF /I not "%TERM_PROGRAM%"=="tern" goto real
IF "%TERN_TSP%"=="0" goto real
IF not "%TMUX%"=="" goto real
IF not "%STY%"=="" goto real
IF not "%ZELLIJ%"=="" goto real
IF not exist "__PI_TSP_EXE__" goto real
"__PI_TSP_EXE__" %*
EXIT /b %ERRORLEVEL%
:real
SET "dp0=%~dp0"
SET "_prog=%dp0%node.exe"
IF NOT EXIST "%_prog%" SET "_prog=node"
"%_prog%" "%dp0%node_modules\@earendil-works\pi-coding-agent\dist\bundle\cli.js" %*
EXIT /b %ERRORLEVEL%
