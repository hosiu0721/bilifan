@echo off
setlocal
cd /d "%~dp0app"
echo Building desktop app...
set ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/
if not exist "node_modules\electron" (
  echo Missing dependencies. Run:  npm install
  pause
  exit /b 1
)
node build.mjs
echo.
echo Output: releases\^<version^>\BiliFollowing-win32-x64\BiliFollowing.exe
echo Run /¨.bat to launch the newest build.
pause