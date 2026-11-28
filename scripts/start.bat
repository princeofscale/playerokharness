@echo off
chcp 65001 >nul
cd /d "%~dp0.."
set "APP_DIR=%CD%"
for %%I in ("%APP_DIR%\..") do set "REPO_DIR=%%~fI"

if not exist "node_modules" (
  echo Installing dependencies...
  call pnpm install
)

rem Incremental build on every start: a stale dist\ used to run silently after a
rem source change. Set PKH_SKIP_BUILD=1 to skip it.
if not "%PKH_SKIP_BUILD%"=="1" (
  echo Building PlayerOK Harness (pkh)...
  call pnpm build
)

rem Антибот-обход DDoS-Guard идёт через python-sidecar pokshield (curl_cffi).
rem Без него бот работает, но PlayerOK может ответить 403 — предупреждаем.
set "PKH_SIDECAR_OK="
if exist "%REPO_DIR%\venv\Scripts\python.exe" (
  "%REPO_DIR%\venv\Scripts\python.exe" -c "import curl_cffi" >nul 2>&1
  if not errorlevel 1 set "PKH_SIDECAR_OK=1"
)
if not defined PKH_SIDECAR_OK if exist "%REPO_DIR%\.venv\Scripts\python.exe" (
  "%REPO_DIR%\.venv\Scripts\python.exe" -c "import curl_cffi" >nul 2>&1
  if not errorlevel 1 set "PKH_SIDECAR_OK=1"
)
if not defined PKH_SIDECAR_OK (
  python -c "import curl_cffi" >nul 2>&1
  if not errorlevel 1 set "PKH_SIDECAR_OK=1"
)
if not defined PKH_SIDECAR_OK (
  echo [i] Python-sidecar pokshield недоступен: нет python с пакетом curl_cffi.
  echo     Обход антибота DDoS-Guard работать не будет - запросы пойдут напрямую.
  echo     Установка: python -m venv ..\venv ^&^& ..\venv\Scripts\python -m pip install -r tools\pokshield\requirements.txt
)

if not exist "settings.yaml" if not exist "bot_settings\config.json" (
  node packages\app\dist\cli.js setup --data-dir "%CD%"
)

node packages\app\dist\cli.js start --data-dir "%CD%"
pause
