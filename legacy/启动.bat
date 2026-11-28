@echo off
setlocal enabledelayedexpansion
set "REL=%~dp0releases"
set "NEWEST="
if exist "%REL%" for /f "delims=" %%D in ('dir /b /ad /o-d "%REL%" 2^>nul') do (
  if not defined NEWEST if not "%%~xD"==".FAILED" if exist "%REL%\%%D\BiliFollowing-win32-x64\BiliFollowing.exe" set "NEWEST=%%D"
)
if defined NEWEST (
  set "EXE=%REL%\!NEWEST!\BiliFollowing-win32-x64\BiliFollowing.exe"
  if exist "!EXE!" (
    start "" "!EXE!"
    exit /b 0
  )
)

echo No packaged build found. Falling back to dev mode...
cd /d "%~dp0app"
if not exist "node_modules\electron\dist\electron.exe" (
  echo Missing dependencies. Run:  cd app  ^&^&  npm install
  pause
  exit /b 1
)
"node_modules\electron\dist\electron.exe" .
if errorlevel 1 pause