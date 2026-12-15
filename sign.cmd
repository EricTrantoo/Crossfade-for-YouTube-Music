@echo off
cd /d "%~dp0"
node sign.js %*
echo.
pause
