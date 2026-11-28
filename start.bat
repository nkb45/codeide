@echo off
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js 18+ が必要です。 https://nodejs.org/ & pause & exit /b 1)
where g++ >nul 2>nul || (echo g++ が見つかりません。MinGW-w64 / MSYS2 などをPATHに追加してください。 & pause & exit /b 1)
echo Starting Code Studio at http://127.0.0.1:3000
start "" http://127.0.0.1:3000
node server.js
pause
