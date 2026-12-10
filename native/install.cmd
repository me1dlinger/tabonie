@echo off
setlocal
title tabonie host setup
set "HERE=%~dp0"

echo.
echo  ==========================================
echo    tabonie - local host setup
echo  ==========================================
echo.

if not exist "%HERE%TabonieHost.exe" (
    echo  [1/3] TabonieHost.exe not found, building it now...
    powershell -NoProfile -ExecutionPolicy Bypass -File "%HERE%build.ps1"
    if errorlevel 1 goto fail
) else (
    echo  [1/3] TabonieHost.exe found
)

echo  [2/3] Registering the host for the current user...
powershell -NoProfile -ExecutionPolicy Bypass -File "%HERE%install.ps1" %*
if errorlevel 1 goto fail

echo.
echo  [3/3] All done.
echo.
pause
exit /b 0

:fail
echo.
echo  Setup failed. Please read the messages above.
echo.
pause
exit /b 1
