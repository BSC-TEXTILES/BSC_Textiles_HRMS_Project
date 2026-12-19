@echo off
setlocal
rem BSC HRMS Biometric Sync - Test Connections (runs as administrator)
net session >nul 2>&1
if errorlevel 1 (
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b
)
cd /d "%~dp0.."
"%~dp0..\bsc-essl-sync.exe" test
echo.
pause
