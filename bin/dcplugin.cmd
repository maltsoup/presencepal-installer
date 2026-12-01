@echo off
rem dcplugin launcher for Windows. Delegates to PowerShell so we can bootstrap Node.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0dcplugin.ps1" %*
exit /b %ERRORLEVEL%
