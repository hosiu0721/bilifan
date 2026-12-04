@echo off
setlocal EnableExtensions

cd /d "%~dp0"

set "MODE="
set "NO_PAUSE_FLAG=%NO_PAUSE%"

for %%A in (%*) do (
  if /i "%%~A"=="--no-pause" (
    set "NO_PAUSE_FLAG=1"
  ) else if not defined MODE (
    set "MODE=%%~A"
  ) else (
    echo [ERROR] Unexpected argument: %%~A
    goto :usage_fail
  )
)

set "SHOULD_PAUSE=0"
if not defined MODE (
  if not "%NO_PAUSE_FLAG%"=="1" set "SHOULD_PAUSE=1"
  set "MODE=auto"
)

if /i "%MODE%"=="help" goto :usage_ok
if /i "%MODE%"=="-h" goto :usage_ok
if /i "%MODE%"=="--help" goto :usage_ok

set "RELEASE_EXE=apps\client\src-tauri\target\release\bilifan-client.exe"

if /i "%MODE%"=="auto" goto :start_auto
if /i "%MODE%"=="release" goto :start_release
if /i "%MODE%"=="dev" goto :start_dev
if /i "%MODE%"=="ext" goto :start_ext
if /i "%MODE%"=="web" goto :start_web

echo [ERROR] Unknown start mode: %MODE%
goto :usage_fail

:start_auto
if exist "%RELEASE_EXE%" (
  echo Launching desktop client: %RELEASE_EXE%
  start "" "%RELEASE_EXE%"
  exit /b 0
)
echo No release executable found at %RELEASE_EXE%
echo Falling back to Tauri desktop dev mode...
goto :start_dev

:start_release
if not exist "%RELEASE_EXE%" (
  echo [ERROR] Release executable not found: %RELEASE_EXE%
  echo         Run build.bat first to build the desktop client.
  goto :fail
)
echo Launching desktop client: %RELEASE_EXE%
start "" "%RELEASE_EXE%"
exit /b 0

:start_dev
call :ensure_node_pnpm
if errorlevel 1 goto :fail
call :ensure_cargo
if errorlevel 1 goto :fail
echo Starting Tauri desktop client in dev mode...
call pnpm --filter @bilifan/client exec tauri dev
if errorlevel 1 goto :fail
exit /b 0

:start_ext
call :ensure_node_pnpm
if errorlevel 1 goto :fail
echo Starting WXT browser extension dev mode...
call pnpm run dev:ext
if errorlevel 1 goto :fail
exit /b 0

:start_web
call :ensure_node_pnpm
if errorlevel 1 goto :fail
echo Starting client Vite dev server ^(http://localhost:1420^)...
call pnpm run dev:client
if errorlevel 1 goto :fail
exit /b 0

:ensure_node_pnpm
where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js not found in PATH. Please install Node.js 22+.
  exit /b 1
)
where pnpm >nul 2>nul
if errorlevel 1 (
  echo [ERROR] pnpm not found in PATH. Please install pnpm 12+.
  exit /b 1
)
if not exist "node_modules" (
  echo node_modules not found. Running pnpm install...
  call pnpm install
  if errorlevel 1 exit /b 1
)
exit /b 0

:ensure_cargo
where cargo >nul 2>nul
if not errorlevel 1 exit /b 0
if exist "%USERPROFILE%\.cargo\bin\cargo.exe" (
  set "PATH=%USERPROFILE%\.cargo\bin;%PATH%"
  where cargo >nul 2>nul
  if not errorlevel 1 exit /b 0
)
echo [ERROR] Rust cargo not found ^(checked PATH and "%USERPROFILE%\.cargo\bin"^).
echo         Install Rust from https://rustup.rs or run "start.bat ext" / "start.bat web".
exit /b 1

:usage_ok
call :print_usage
exit /b 0

:usage_fail
call :print_usage
if "%SHOULD_PAUSE%"=="1" pause
exit /b 1

:print_usage
echo Usage: start.bat [mode] [--no-pause]
echo.
echo Modes:
echo   auto     Launch built bilifan-client.exe, or fall back to dev mode ^(default^)
echo   release  Launch built apps\client\src-tauri\target\release\bilifan-client.exe
echo   dev      Start Tauri desktop client in dev mode
echo   ext      Start WXT MV3 browser extension in dev mode
echo   web      Start client Vite frontend dev server only
echo   help     Show this help message
exit /b 0

:fail
echo.
echo [FAILED] Start aborted.
if "%SHOULD_PAUSE%"=="1" pause
exit /b 1
