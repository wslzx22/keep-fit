@echo off
setlocal
title Fit Route Studio
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js was not found.
  echo Install Node.js 20 or newer from https://nodejs.org/ and run this shortcut again.
  pause
  exit /b 1
)

if defined FIT_NO_BROWSER (
  node src\server.js
) else (
  node src\server.js --open
)
if errorlevel 1 pause
