@echo off
for %%I in (node.exe) do set "ARX_NODE=%%~$PATH:I"
if not defined ARX_NODE set "ARX_NODE=D:\nodejs\node.exe"
for %%I in ("%ARX_NODE%") do set "ARX_NODE_DIR=%%~dpI"
call "%ARX_NODE_DIR%npm.cmd" %*
exit /b %errorlevel%
