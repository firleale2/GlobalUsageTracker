@echo off
where node >nul 2>nul || (echo Node.js 24 or newer is needed: https://nodejs.org & pause & exit /b 1)
start "Global Usage Tracker" /min node --no-warnings "%~dp0server.mjs"
