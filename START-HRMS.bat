@echo off
REM Double-click to start BSC Textiles HRMS (database + backend + website).
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0backend\scripts\easy-start.ps1" %*
pause
