@echo off
title VERITAS Phase 0 check
cd /d "%~dp0veritas-bridge"
if not exist .venv python -m venv .venv
call .venv\Scripts\activate
pip install -q requests python-dotenv
python phase0_check.py %*
echo.
pause
