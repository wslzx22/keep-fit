@echo off
chcp 65001 >nul
setlocal enabledelayedexpansion

rem 启动 Keep 工具箱（带控制台，能看到日志）。
rem Python 查找顺序：安装包自带的 py\python.exe → 本目录下的 python → PATH 里的 python。

set "HERE=%~dp0"
set "PY="

if exist "%HERE%py\python.exe" set "PY=%HERE%py\python.exe"
if not defined PY if exist "%HERE%..\py\python.exe" set "PY=%HERE%..\py\python.exe"
if not defined PY if exist "%HERE%runtime\python.exe" set "PY=%HERE%runtime\python.exe"
if not defined PY (
  where python >nul 2>nul
  if not errorlevel 1 set "PY=python"
)

if not defined PY (
  echo.
  echo [错误] 没找到 Python 运行时。
  echo 如果你是从源码运行：先装 Python 3.10+ 并把它加到 PATH。
  echo.
  pause
  exit /b 1
)

echo 使用 Python: %PY%
"%PY%" "%HERE%keep_tool.py"

echo.
echo 服务已退出。
pause
