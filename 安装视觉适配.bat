@echo off
chcp 65001 >nul
setlocal EnableExtensions DisableDelayedExpansion

REM NOTE: keep this batch file ASCII-only. cmd.exe under chcp 65001 mis-parses
REM UTF-8 Chinese literals in a .bat (byte-offset bug). All Chinese prompts are
REM printed by install.js via Node, whose UTF-8 output renders correctly here.
REM No self-elevate trick: this very window runs the installer and stays open
REM via pause at the end, so the user sees exactly one window.
title Vision Adapter Installer

REM Locate node: bundled runtime first (zero-dependency), then PATH, then common locations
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
    echo  [ERROR] Node.js not found. Install Node.js 18+ and retry.
    echo  Download: https://nodejs.org/
    echo.
    pause
    exit /b 1
)

REM Header + info lines, printed by Node in Chinese
"%NODE_BIN%" "%~dp0install.js" --banner
"%NODE_BIN%" "%~dp0install.js" --info

REM %~dp0 = directory of this bat; the whole folder can be copied anywhere
"%NODE_BIN%" "%~dp0install.js"
set "RC=%ERRORLEVEL%"

REM Result lines, printed by Node in Chinese; hide the default English pause prompt
"%NODE_BIN%" "%~dp0install.js" --done "%RC%"
pause >nul
exit /b %RC%
