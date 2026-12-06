@echo off
REM Double-click to stop the HRMS website (:3000) and backend (:4000).
REM MySQL is left running so other tools and the next start stay fast.
echo Stopping BSC Textiles HRMS ...
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "foreach ($p in 3000,4000) { Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue; Write-Host ('  stopped port ' + $p) } }"
echo Done.
pause
