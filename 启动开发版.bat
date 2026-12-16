@echo off
setlocal
cd /d "%~dp0"
set LOG=%~dp0启动日志.txt
> "%LOG%" echo [1/3] 关闭旧进程
taskkill /f /im electron.exe >> "%LOG%" 2>&1
taskkill /f /im 图片查看器.exe >> "%LOG%" 2>&1
ping -n 2 127.0.0.1 >nul
>> "%LOG%" echo [2/3] 编译
call npm run build:src >> "%LOG%" 2>&1
>> "%LOG%" echo    build exit=%errorlevel%
>> "%LOG%" echo [3/3] 启动
set "APP_DIR=%~dp0"
if "%APP_DIR:~-1%"=="\" set "APP_DIR=%APP_DIR:~0,-1%"
start "" "%APP_DIR%\node_modules\electron\dist\electron.exe" "%APP_DIR%"
ping -n 4 127.0.0.1 >nul
tasklist /fi "imagename eq electron.exe" | find /i "electron.exe" >nul
if errorlevel 1 (
  >> "%LOG%" echo    FAILED 没起来
) else (
  >> "%LOG%" echo    OK electron 在跑
)
type "%LOG%"
echo.
echo ----------------------------------------
echo 日志在 启动日志.txt，窗口 15 秒后关闭
timeout /t 15 >nul