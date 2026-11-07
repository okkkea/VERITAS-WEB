@echo off
title VERITAS Camera - Phase 0 (press Q in the video window to stop)
cd /d "%~dp0veritas-bridge"
if not exist .venv python -m venv .venv
call .venv\Scripts\activate
echo Installing... (first time can take 5-10 minutes)
pip install -q -r requirements.txt
pip install -q pygrabber >nul 2>&1
if not exist .env (
  echo.
  echo No .env in veritas-bridge. Copy .env.phase0.example to .env and fill in INGEST_KEY.
  pause
  exit /b 1
)
findstr /b "BACKEND_URL=" .env >nul || (
  echo.
  echo .env has no BACKEND_URL line. Without it the camera sends to 127.0.0.1:8000, NOT your Google Sheet.
  echo Add the line from .env.phase0.example.
  pause
  exit /b 1
)
rem The camera is chosen in .env (CAMERA=...). There is no default on purpose, so the laptop webcam is never used by accident.
rem Optional: drag a video file onto this .bat, or run:  2-START-CAMERA-PHASE0.bat "C:\path\video.mp4"
set SRC=%~1
if "%SRC%"=="" (
  python veritas_bridge.py --model "..\..\veritas-cv-main\models\best.pt" --camera-id CAM-001 --location "Intersection A"
) else (
  python veritas_bridge.py --model "..\..\veritas-cv-main\models\best.pt" --camera "%SRC%" --camera-id CAM-001 --location "Intersection A"
)
pause
