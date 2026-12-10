@echo off
cd /d "%~dp0"
set "HOST_PIN=oentoe123"
rem set "WA_NUMBER=628xxxx"
rem set "WA_ADMIN=628xxxx"
:loop
node server.js
echo.
echo [start.bat] Server berhenti, jalan lagi dalam 3 detik... (tutup jendela ini untuk berhenti)
timeout /t 3 /nobreak >nul
goto loop
