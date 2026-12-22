@echo off
if /i "%~f0"=="%NIGHT_SHIFT_COPY_PATH%" goto :main

set "NIGHT_SHIFT_REPO=%~dp0.."
for %%I in ("%NIGHT_SHIFT_REPO%") do set "NIGHT_SHIFT_REPO=%%~fI"
setlocal
set "NIGHT_SHIFT_COPY=1"
set "NIGHT_SHIFT_COPY_PATH=%TEMP%\night-shift-night-%RANDOM%.cmd"
copy /y "%~f0" "%NIGHT_SHIFT_COPY_PATH%" >nul
if errorlevel 1 (
  echo Could not copy night.cmd to %TEMP%.
  exit /b 1
)
call "%NIGHT_SHIFT_COPY_PATH%" %* & call set "CODE=%%ERRORLEVEL%%" & del "%NIGHT_SHIFT_COPY_PATH%" >nul 2>&1 & call exit /b %%CODE%%

:main
setlocal
set "REPO=%NIGHT_SHIFT_REPO%"
set "FIRST=1"
set "TRIES=0"
set "TRY_COUNT=0"
set "ROUNDS=0"
set "AFTER=0"
set "WSL_UTF8=1"
set "LOG=%USERPROFILE%\night-shift-night.log"
if defined NIGHT_SHIFT_LOG set "LOG=%NIGHT_SHIFT_LOG%"
set "DISTRO_NAME=Ubuntu"
if defined NIGHT_SHIFT_DISTRO set "DISTRO_NAME=%NIGHT_SHIFT_DISTRO%"
set "DISTRO_ARG="
if defined NIGHT_SHIFT_DISTRO set "DISTRO_ARG=-d "%NIGHT_SHIFT_DISTRO%""
if defined NIGHT_SHIFT_WSL goto :customWsl
set "WSL_RUN=wsl.exe"
goto :wslReady
:customWsl
set "WSL_RUN=call "%NIGHT_SHIFT_WSL%""
:wslReady

set "LINUX_PATH="
for /f "usebackq delims=" %%P in (`%WSL_RUN% %DISTRO_ARG% --cd "%REPO%" -- pwd`) do set "LINUX_PATH=%%P"
if not defined LINUX_PATH goto :noLinuxPath

:sessionLoop
if %TRIES% GEQ 200 goto :tooManyTries
set /a TRIES+=1
if "%FIRST%"=="1" goto :runFirst
%WSL_RUN% %DISTRO_ARG% --cd "%LINUX_PATH%" -- bash -l scripts/night.sh %* --continue --after-exit %AFTER%
set "RC=%ERRORLEVEL%"
goto :afterSession
:runFirst
%WSL_RUN% %DISTRO_ARG% --cd "%LINUX_PATH%" -- bash -l scripts/night.sh %*
set "RC=%ERRORLEVEL%"
goto :afterSession

:afterSession
call :logLine "Session ended with exit code %RC%."
if "%RC%"=="20" goto :nightFinished
if "%RC%"=="21" goto :noSavedNight
if "%RC%"=="0" goto :sessionOk
if "%RC%"=="2" goto :exit2
if "%RC%"=="3" goto :exit3
if "%RC%"=="130" goto :exit130
if "%RC%"=="4" goto :locked
goto :unexpected

:sessionOk
set "TRY_COUNT=0"
set "FIRST=0"
set "AFTER=0"
goto :sessionLoop

:nightFinished
echo The night is finished.
set "CODE=0"
goto :finish

:noSavedNight
call :logLine "No saved night to continue; starting a new night."
set "FIRST=1"
goto :sessionLoop

:exit2
echo The night could not start (exit code 2). See the message above.
set "CODE=2"
goto :finish

:exit3
echo The night gave up after repeated quick failures (exit code 3).
set "CODE=3"
goto :finish

:exit130
echo The night was stopped by hand (exit code 130).
set "CODE=130"
goto :finish

:locked
if "%FIRST%"=="1" goto :lockedFirst
set "TRY_COUNT=0"
set "AFTER=4"
call :doWait 60
goto :sessionLoop
:lockedFirst
echo Another night is already running (exit code 4).
set "CODE=4"
goto :finish

:unexpected
call :logLine "The session ended with exit code %RC%."
set /a TRY_COUNT+=1
set /a WAIT=10*TRY_COUNT
if %WAIT% GTR 120 set "WAIT=120"
call :doWait %WAIT%
call :setAfter %RC%
call :probe
if "%PROBE_RC%"=="0" goto :nextAfterRecovery
call :logLine "WSL probe failed with exit code %PROBE_RC%."
if %ROUNDS% GEQ 5 goto :recoveryGiveUp
set /a ROUNDS+=1
call :logLine "Terminating WSL distro %DISTRO_NAME%."
%WSL_RUN% --terminate "%DISTRO_NAME%" >nul 2>&1
call :doWait 10
call :probe
if "%PROBE_RC%"=="0" goto :nextAfterRecovery
call :logLine "WSL probe still failed after terminate (exit code %PROBE_RC%)."
set "LISTFILE=%TEMP%\night-shift-wsl-list-%RANDOM%.txt"
%WSL_RUN% -l --running -q > "%LISTFILE%" 2>nul
if not exist "%LISTFILE%" goto :cannotList
set "OTHER=0"
set "LIST_LINES=0"
for /f "usebackq tokens=*" %%L in ("%LISTFILE%") do call :listLine "%%L"
del "%LISTFILE%" >nul 2>&1
if %LIST_LINES% EQU 0 goto :cannotList
if "%OTHER%"=="1" goto :otherDistro
call :logLine "Shutting down WSL."
%WSL_RUN% --shutdown >nul 2>&1
call :doWait 10
goto :nextAfterRecovery
:cannotList
call :logLine "Could not read the list of running WSL distros; not shutting down."
call :doWait 10
goto :nextAfterRecovery
:otherDistro
call :logLine "Another WSL distro is running; not shutting down."
call :doWait 10
goto :nextAfterRecovery

:nextAfterRecovery
set "FIRST=0"
goto :sessionLoop

:recoveryGiveUp
call :logLine "Giving up after 5 WSL recovery rounds."
set "CODE=1"
goto :finish

:tooManyTries
call :logLine "Giving up after 200 tries."
set "CODE=1"
goto :finish

:noLinuxPath
echo Could not find the Linux path of the repository. Is WSL running?
set "CODE=2"
goto :finish

:finish
exit /b %CODE%

:probe
%WSL_RUN% %DISTRO_ARG% -- true >nul 2>&1
set "PROBE_RC=%ERRORLEVEL%"
goto :eof

:setAfter
set /a NUM=%~1
if %NUM% GEQ 0 goto :afterNonNeg
if "%NUM%"=="-2147483648" goto :afterMax
set /a NUM=0-NUM
:afterNonNeg
if %NUM% GTR 2147483647 set "NUM=2147483647"
set "AFTER=%NUM%"
goto :eof
:afterMax
set "AFTER=2147483647"
goto :eof

:doWait
set "WAIT_SECONDS=%~1"
if defined NIGHT_SHIFT_WAIT set "WAIT_SECONDS=%NIGHT_SHIFT_WAIT%"
if "%WAIT_SECONDS%"=="0" goto :eof
set /a PING_COUNT=%WAIT_SECONDS%+1
ping -n %PING_COUNT% 127.0.0.1 >nul
goto :eof

:logLine
echo [%DATE% %TIME%] %~1
>> "%LOG%" echo [%DATE% %TIME%] %~1
goto :eof

:listLine
set "LINE=%~1"
if "%LINE%"=="" goto :eof
set /a LIST_LINES+=1
if /i not "%LINE%"=="%DISTRO_NAME%" set "OTHER=1"
goto :eof
