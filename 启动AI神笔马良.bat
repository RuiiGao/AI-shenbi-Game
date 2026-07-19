@echo off
setlocal EnableExtensions
cd /d "%~dp0"

set "PORT=8787"
set "HOST=127.0.0.1"
set "APP_URL=http://%HOST%:%PORT%/"
set "HEALTH_URL=http://%HOST%:%PORT%/api/health"

echo.
echo ============================================
echo  AI Magic Brush - Local Proxy Launcher
echo ============================================
echo.

where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js was not found.
  echo Please install Node.js 18 or newer, then run this file again.
  echo Download: https://nodejs.org/
  echo.
  pause
  exit /b 1
)

for /f "usebackq delims=" %%V in (`node -p "process.versions.node.split('.')[0]"`) do set "NODE_MAJOR=%%V"
if "%NODE_MAJOR%"=="" (
  echo [ERROR] Cannot read Node.js version.
  pause
  exit /b 1
)

if %NODE_MAJOR% LSS 18 (
  echo [ERROR] Node.js 18 or newer is required.
  node --version
  echo.
  pause
  exit /b 1
)

if not exist "server.js" (
  echo [ERROR] server.js was not found in this folder.
  echo Current folder: %CD%
  echo.
  pause
  exit /b 1
)

powershell -NoProfile -ExecutionPolicy Bypass -Command "try { $r = Invoke-WebRequest -UseBasicParsing '%HEALTH_URL%' -TimeoutSec 1; if ($r.StatusCode -eq 200) { if ($r.Content -match 'image-url-normalizer-v2') { exit 0 } else { exit 2 } } } catch {}; exit 1" >nul 2>nul
set "HEALTH_STATUS=%ERRORLEVEL%"
if "%HEALTH_STATUS%"=="0" (
  echo [OK] Local proxy is already running.
  echo Opening: %APP_URL%
  start "" "%APP_URL%"
  echo.
  pause
  exit /b 0
)
if "%HEALTH_STATUS%"=="2" (
  echo [ERROR] Port %PORT% is already used by an older local proxy.
  echo Please close the old server window first, then run this bat again.
  echo If you cannot find it, open Task Manager and end node.exe.
  echo.
  pause
  exit /b 1
)

if "%OPENAI_API_KEY%"=="" (
  echo If you use OpenAI preset mode, paste your OpenAI API key now.
  echo If you use Universal API mode, press Enter to skip and enter the vendor key in the web settings panel.
  echo.
  for /f "usebackq delims=" %%A in (`powershell -NoProfile -ExecutionPolicy Bypass -Command "$p = Read-Host 'OpenAI API Key (optional)' -AsSecureString; $b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($p); try { [Runtime.InteropServices.Marshal]::PtrToStringBSTR($b) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }"`) do set "OPENAI_API_KEY=%%A"
  echo.
)

if "%OPENAI_API_KEY%"=="" (
  echo [INFO] OPENAI_API_KEY is empty. OpenAI preset mode will fail until a key is provided.
  echo [INFO] Universal API mode can still use the vendor key from the settings panel.
  echo.
) else (
  echo [OK] OPENAI_API_KEY is set for this server window.
  echo.
)

if "%UPSTREAM_PROXY%"=="" (
  echo Optional: enter an HTTP proxy for upstream API access.
  echo Examples: http://127.0.0.1:7890  or  http://127.0.0.1:10809
  echo If your network can access the vendor API directly, press Enter to skip.
  set /p "UPSTREAM_PROXY=Upstream proxy URL (optional): "
  echo.
)

if not "%UPSTREAM_PROXY%"=="" (
  set "HTTP_PROXY=%UPSTREAM_PROXY%"
  set "HTTPS_PROXY=%UPSTREAM_PROXY%"
  set "ALL_PROXY=%UPSTREAM_PROXY%"
  echo [OK] Upstream proxy is set: %UPSTREAM_PROXY%
  echo.
)

echo Starting local proxy...
echo Page will open after the health check passes.
echo Keep this window open while using the game.
echo.

start "" powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -Command "for($i=0;$i -lt 60;$i++){try{$r=Invoke-WebRequest -UseBasicParsing '%HEALTH_URL%' -TimeoutSec 1;if($r.StatusCode -eq 200){Start-Process '%APP_URL%';exit 0}}catch{};Start-Sleep -Milliseconds 500};exit 1"

node server.js

echo.
echo Local proxy stopped.
pause
