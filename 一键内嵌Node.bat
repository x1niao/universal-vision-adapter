@echo off
chcp 65001 >nul
setlocal EnableExtensions DisableDelayedExpansion

REM ASCII-only batch. cmd.exe under chcp 65001 mis-parses UTF-8 Chinese
REM literals in a .bat (byte-offset bug). All Chinese prompts are printed
REM by bootstrap.js via Node, whose UTF-8 output renders correctly here.
REM Single window, no self-elevate; pause at the end keeps it open.
title One-Click Embed Node + Auto Run

REM Locate node: bundled runtime first, then PATH, then common locations
set "NODE_BIN="
if exist "%~dp0runtime\node.exe" set "NODE_BIN=%~dp0runtime\node.exe"
if not defined NODE_BIN for %%N in (node.exe) do set "NODE_BIN=%%~$PATH:N"
if not defined NODE_BIN (
    if exist "%ProgramFiles%\nodejs\node.exe" set "NODE_BIN=%ProgramFiles%\nodejs\node.exe"
)
if not defined NODE_BIN (
    if exist "%ProgramFiles(x86)%\nodejs\node.exe" set "NODE_BIN=%ProgramFiles(x86)\nodejs\node.exe"
)
if not defined NODE_BIN (
    if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" set "NODE_BIN=%LOCALAPPDATA%\Programs\nodejs\node.exe"
)

if not defined NODE_BIN (
    echo.
    echo  [ERROR] Node.js not found. Install Node.js 18+ and retry.
    echo  Or place node.exe into the "runtime" folder next to this bat.
    echo.
    echo  Window is kept open. Press any key to exit...
    pause >nul
    exit /b 1
)

"%NODE_BIN%" "%~dp0bootstrap.js"
set "RC=%ERRORLEVEL%"
pause >nul
exit /b %RC%
