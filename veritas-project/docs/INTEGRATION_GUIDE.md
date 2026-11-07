# VERITAS integration guide (beginner version)

```
Camera -> veritas_bridge.py (runs the AI model) -> veritas-backend (FastAPI) -> data.json or Google Sheets -> admin.html
```
Your teammate's `veritas-cv-main` folder is **never edited**. The bridge only loads `models/best.pt`.

## What is real and what is not
| Item | Status |
|---|---|
| Leanbot + Plate boxes, confidences | Real, from the YOLO model |
| Plate text | Only with `--ocr` (new add-on, not from the original AI). Blank if unsure |
| Timestamp, camera ID, detection ID | Added by the bridge/backend, not by the AI |
| Violations | **Not detected by anything.** Added by an admin (`POST /api/violations`) until rules are built |
| Pedestrians, traffic signals | Not built. Dashboard shows "awaiting integration" |
| Admin login | Not built. Do not put the backend on the internet yet |

## 1. Backend (Terminal 1)
```
cd veritas-backend
python -m venv .venv
.venv\Scripts\activate          (Mac/Linux: source .venv/bin/activate)
pip install -r requirements.txt
copy .env.example .env          (Mac/Linux: cp)
```
Open `.env` and set `INGEST_KEY` to a long random string. Then:
```
uvicorn main:app --host 127.0.0.1 --port 8000
```
Check http://127.0.0.1:8000/docs opens.

## 2. Register your Leanbots (once, Terminal 2)
Vehicles must be registered so detections with a plate can be matched to them:
```
curl -X POST http://127.0.0.1:8000/api/vehicles -H "Content-Type: application/json" -d "{\"leanbot_id\":\"LB-001\",\"plate_number\":\"PXR 2418\",\"robot_name\":\"Leanbot 1\"}"
```
(Or use the page at /docs, "Try it out".) The robot names are yours to choose.

## 3. Bridge (Terminal 2)
```
cd veritas-bridge
python -m venv .venv && .venv\Scripts\activate
pip install -r requirements.txt
copy .env.example .env          (use the same INGEST_KEY)
python veritas_bridge.py --model ..\..\veritas-cv-main\models\best.pt --camera 0 --camera-id CAM-001 --location "Intersection A"
```
- Add `--ocr` after `pip install easyocr` to try reading plates.
- Only one program can use the camera. Close the original veritascli window first.
- Press `q` in the preview window to stop.
- `best.pt` vs `405image.pt`: ask your teammate which one is current.

## 4. Dashboard
Open `admin.html`. In the script (near line 90) set:
```
const STREAM_URL="http://127.0.0.1:8001/video_feed";
```
Use `API_BASE="http://127.0.0.1:8000"`. The "Demo" banner disappears once the backend answers.

## 5. Google Sheets (optional, later)
1. Google Cloud: create a project, enable the Google Sheets API, create a **service account**, download its JSON key as `veritas-backend/service_account.json`.
2. Create an empty Google Sheet, share it with the service account's email (Editor).
3. In `.env`: `STORAGE=sheets`, `GOOGLE_SHEET_ID=<id from the sheet URL>`.
4. Restart the backend. It creates the tabs: Vehicles, Detections, Violations, Cameras, AuditLog.
Never share `service_account.json` or `.env`, and keep both out of Git.

## Endpoints
GET `/api/vehicles` `/api/detections` `/api/violations` `/api/cameras` · POST `/api/violations/{id}/approve|reject` (reject needs a remark) · POST `/api/vehicles`, `/api/violations` · AI only: POST `/api/ingest/detection`, `/api/ingest/camera` (need `X-API-Key`).

## Not tested yet
Written without internet in my workspace, so FastAPI, the YOLO bridge, OCR and Google Sheets have not been run. Plate matching, storage and review logic were checked in isolation. Send me any error text and I'll fix it.

## Latest detections: one row per vehicle (new)
Details, what was wrong, and the AI investigation: **docs/LATEST_DETECTIONS.md**.
Update steps: paste the new `Code.gs` into Apps Script and *Deploy > Manage deployments > Edit > New version* (the URL stays the same), replace `admin.html`, replace `veritas-bridge\veritas_bridge.py` and add `veritas-bridge\track_gate.py`, then restart the camera programs.
