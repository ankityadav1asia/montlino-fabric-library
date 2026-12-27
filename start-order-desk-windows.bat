@echo off
rem Double-click to run the order desk on this computer. Needs Node.js 20.12 or newer (nodejs.org).
cd /d "%~dp0"
where node >nul 2>nul || (echo Please install Node.js from https://nodejs.org first. & pause & exit /b 1)
start "" http://localhost:8090/orders/
node orders\server.mjs
pause
