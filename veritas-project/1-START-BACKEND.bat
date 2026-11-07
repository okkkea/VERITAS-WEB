@echo off
title VERITAS Backend (keep this window open)
cd /d "%~dp0veritas-backend"
if not exist .venv python -m venv .venv
call .venv\Scripts\activate
echo Installing... (first time takes a minute)
pip install -q -r requirements.txt
if not exist .env echo INGEST_KEY=veritas%RANDOM%%RANDOM%%RANDOM%%RANDOM%> .env
echo.
echo Backend is starting. Leave this window open.
python -m uvicorn main:app --host 127.0.0.1 --port 8000
pause
