@echo off
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js 20 or newer is required. Install Node.js, then run this script again.
  exit /b 1
)
node "%~dp0server.mjs" %*
exit /b %errorlevel%
