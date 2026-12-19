@echo off
rem BSC HRMS Biometric Sync - open the log folder (administrators only can read it)
net session >nul 2>&1
if errorlevel 1 (
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b
)
explorer "%ProgramData%\BSC HRMS\Biometric Sync\logs"
