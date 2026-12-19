@echo off
setlocal
rem BSC HRMS Biometric Sync - Collect Diagnostics (runs as administrator)
net session >nul 2>&1
if errorlevel 1 (
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b
)
cd /d "%~dp0.."
"%~dp0..\bsc-essl-sync.exe" diagnostics
explorer "%ProgramData%\BSC HRMS\Biometric Sync\diagnostics"
echo.
pause
