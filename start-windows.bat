@echo off
rem Double-click to run the demo on this computer. Needs Python (python.org).
cd /d "%~dp0"
start "" http://localhost:8080
where py >nul 2>nul && (py -m http.server 8080 --directory site) || (python -m http.server 8080 --directory site)
pause
