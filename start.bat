@echo off
rem MinMaxAI 一键启动（Windows 双击运行）
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo [错误] 未找到 Node.js，请先安装: https://nodejs.org/
  pause
  exit /b 1
)
echo 正在启动 MinMaxAI...
node server.js
pause
