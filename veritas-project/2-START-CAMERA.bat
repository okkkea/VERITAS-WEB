@echo off
title VERITAS Camera (press Q in the video window to stop)
cd /d "%~dp0veritas-bridge"
if not exist .venv python -m venv .venv
call .venv\Scripts\activate
echo Installing... (first time can take 5-10 minutes, please wait)
pip install -q -r requirements.txt
if not exist .env findstr "^INGEST_KEY=" "..\veritas-backend\.env" > .env
python veritas_bridge.py --model "..\..\veritas-cv-main\models\best.pt" --camera 0 --camera-id CAM-001 --location "Intersection A"
pause
