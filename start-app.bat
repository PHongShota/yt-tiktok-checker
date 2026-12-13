@echo off
chcp 65001 >nul
cd /d "%~dp0"
set "PATH=C:\Program Files\nodejs;C:\Program Files\Tailscale;%PATH%"

echo ===================================================
echo   YT -^> TikTok Reup Checker (Local + Tailscale)
echo ===================================================

if not exist ".next\BUILD_ID" (
  echo [1/2] Dang build ung dung lan dau...
  call npm run build
  if errorlevel 1 (
    echo Build loi! Nhan phim bat ky de thoat.
    pause >nul
    exit /b 1
  )
)

for /f "delims=" %%i in ('tailscale ip -4 2^>nul') do set "TS_IP=%%i"

echo.
echo  - Tren may tinh nay:  http://localhost:3000
if defined TS_IP (
  echo  - Tren dien thoai:    http://%TS_IP%:3000
)
echo.
echo  (Giu cua so nay mo khi su dung. Bam Ctrl+C de tat.)
echo ===================================================
echo.

call npm run start -- -H 0.0.0.0 -p 3000
pause
