@echo off
setlocal EnableExtensions

cd /d "%~dp0"

set "TARGET="
set "NO_PAUSE_FLAG=%NO_PAUSE%"

for %%A in (%*) do (
  if /i "%%~A"=="--no-pause" (
    set "NO_PAUSE_FLAG=1"
  ) else if not defined TARGET (
    set "TARGET=%%~A"
  ) else (
    echo [ERROR] Unexpected argument: %%~A
    goto :usage_fail
  )
)

set "SHOULD_PAUSE=0"
if not defined TARGET (
  if not "%NO_PAUSE_FLAG%"=="1" set "SHOULD_PAUSE=1"
  set "TARGET=all"
)

if /i "%TARGET%"=="help" goto :usage_ok
if /i "%TARGET%"=="-h" goto :usage_ok
if /i "%TARGET%"=="--help" goto :usage_ok

call :ensure_node_pnpm
if errorlevel 1 goto :fail

if /i "%TARGET%"=="all" goto :build_all
if /i "%TARGET%"=="desktop" goto :build_desktop
if /i "%TARGET%"=="ext" goto :build_ext
if /i "%TARGET%"=="web" goto :build_web
if /i "%TARGET%"=="android" goto :build_android
if /i "%TARGET%"=="check" goto :run_check

echo [ERROR] Unknown build target: %TARGET%
goto :usage_fail

:build_all
echo [1/3] Building workspace packages and MV3 extension...
call :build_workspace_and_ext
if errorlevel 1 goto :fail

echo [2/3] Checking Rust toolchain...
call :ensure_cargo
if errorlevel 1 goto :fail

echo [3/3] Building Tauri desktop client...
call pnpm --filter @bilifan/client tauri:build
if errorlevel 1 goto :fail

echo.
echo [OK] Build finished:
echo   Extension : apps\extension\.output\chrome-mv3\
echo   Desktop   : apps\client\src-tauri\target\release\bilifan-client.exe
echo   Installers: apps\client\src-tauri\target\release\bundle\
goto :done

:build_desktop
echo [1/2] Building @bilifan/core inpage bundle...
call pnpm --filter @bilifan/core build:inpage
if errorlevel 1 goto :fail

echo [2/2] Building Tauri desktop client...
call :ensure_cargo
if errorlevel 1 goto :fail
call pnpm --filter @bilifan/client tauri:build
if errorlevel 1 goto :fail

echo.
echo [OK] Desktop build finished:
echo   Executable: apps\client\src-tauri\target\release\bilifan-client.exe
echo   Installers: apps\client\src-tauri\target\release\bundle\
goto :done

:build_ext
call :build_workspace_and_ext
if errorlevel 1 goto :fail
echo Packaging MV3 extension zip...
call pnpm --filter @bilifan/extension zip
if errorlevel 1 goto :fail

echo.
echo [OK] Extension build finished:
echo   Unpacked: apps\extension\.output\chrome-mv3\
echo   Archive : apps\extension\.output\
goto :done

:build_web
echo Building all JS/TS/Vue packages, extension, and client frontend...
call pnpm run build
if errorlevel 1 goto :fail
echo.
echo [OK] Web/frontend build finished.
goto :done

:build_android
call :ensure_cargo
if errorlevel 1 goto :fail
if not defined JAVA_HOME (
  echo [ERROR] JAVA_HOME is not set ^(JDK 21 required for Android build^).
  goto :fail
)
if not defined ANDROID_HOME (
  echo [ERROR] ANDROID_HOME is not set.
  goto :fail
)
if not defined NDK_HOME (
  echo [ERROR] NDK_HOME is not set.
  goto :fail
)
echo [1/2] Building @bilifan/core inpage bundle...
call pnpm --filter @bilifan/core build:inpage
if errorlevel 1 goto :fail

if not exist "apps\client\src-tauri\gen\android" (
  echo Initializing Tauri Android project...
  call pnpm --filter @bilifan/client exec tauri android init --ci
  if errorlevel 1 goto :fail
)

echo [2/2] Building Android APK ^(aarch64^)...
call pnpm --filter @bilifan/client exec tauri android build --apk --target aarch64
if errorlevel 1 goto :fail
echo.
echo [OK] Android APK build finished.
goto :done

:run_check
echo [1/3] Running TypeScript typecheck...
call pnpm run typecheck
if errorlevel 1 goto :fail

echo [2/3] Running unit tests and v2 guardrails...
call pnpm test
if errorlevel 1 goto :fail

echo [3/3] Running Rust tests if cargo is available...
call :find_cargo
if errorlevel 1 (
  echo [WARN] cargo not found; skipped cargo test.
  goto :check_done
)
pushd "apps\client\src-tauri"
call cargo test --locked
set "CARGO_EXIT=%ERRORLEVEL%"
popd
if not "%CARGO_EXIT%"=="0" goto :fail

:check_done
echo.
echo [OK] All checks passed.
goto :done

:build_workspace_and_ext
call pnpm --filter @bilifan/host-contract build
if errorlevel 1 exit /b 1
call pnpm --filter @bilifan/core build
if errorlevel 1 exit /b 1
call pnpm --filter @bilifan/ui build
if errorlevel 1 exit /b 1
call pnpm --filter @bilifan/extension build
if errorlevel 1 exit /b 1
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

:find_cargo
where cargo >nul 2>nul
if not errorlevel 1 exit /b 0
if exist "%USERPROFILE%\.cargo\bin\cargo.exe" (
  set "PATH=%USERPROFILE%\.cargo\bin;%PATH%"
  where cargo >nul 2>nul
  if not errorlevel 1 exit /b 0
)
exit /b 1

:ensure_cargo
call :find_cargo
if not errorlevel 1 exit /b 0
echo [ERROR] Rust cargo not found ^(checked PATH and "%USERPROFILE%\.cargo\bin"^).
echo         Install Rust from https://rustup.rs or run "build.bat web" / "build.bat ext".
exit /b 1

:usage_ok
call :print_usage
exit /b 0

:usage_fail
call :print_usage
set "EXIT_CODE=1"
goto :finish

:print_usage
echo Usage: build.bat [target] [--no-pause]
echo.
echo Targets:
echo   all      Build packages, MV3 extension, and Tauri desktop app ^(default^)
echo   desktop  Build Tauri desktop executable and installers
echo   ext      Build and zip MV3 browser extension
echo   web      Build JS/TS/Vue packages, extension, and client frontend ^(no Rust^)
echo   android  Build Android APK ^(requires JAVA_HOME, ANDROID_HOME, NDK_HOME^)
echo   check    Run typecheck, pnpm test, validate.mjs, and cargo test
echo   help     Show this help message
exit /b 0

:done
set "EXIT_CODE=0"
goto :finish

:fail
echo.
echo [FAILED] Build aborted.
set "EXIT_CODE=1"

:finish
if "%SHOULD_PAUSE%"=="1" pause
exit /b %EXIT_CODE%
