# Latest detections: how it works now, and why the AI looked like it over-reported

## What changed
| File | Change |
|---|---|
| `admin.html` | Latest detections is two equal panes (Camera 1 / Camera 2). One row per vehicle, newest-updated first, max 50 per pane with scrolling. **Clear Latest Detections** button with a confirmation dialog. While *Live AI Monitoring* is open, only the lists/heartbeat text are refreshed every 4 s (video and page are not re-rendered). |
| `Code.gs` (live backend) | `ingest/detection` now **updates** the vehicle's existing row instead of appending. New `live` (light poll) and `feed/clear` (admin) paths. New `FeedState` tab; `Detections` gets `first_seen`, `hits`, `track_key` columns (added to an existing sheet automatically). |
| `veritas-backend/` (FastAPI) | Same logic (`tracking.py`, `main.py`, `store.py`, `models.py`). |
| `veritas-bridge/` | `track_gate.py` (new) + `veritas_bridge.py`: nothing is sent until a tracker id has been seen in 3 frames; boxes with no tracker id are no longer sent; sends carry a `run_id`; `--stats` prints a diagnosis every 30 s. |

## How the same vehicle is recognised (per camera, never across cameras)
1. Same camera + same tracker id from the same bridge run.
2. Tracker id changed, but the same readable plate (4+ characters) was seen on that camera in the last 60 s.
3. Tracker id changed, no plate: the box overlaps (IoU ≥ 0.6) **exactly one** record updated < 4 s ago, same label, and the plates do not conflict.
Anything else stays a separate row. Unreadable plates are never matched by plate. A readable plate is never erased by an unreadable frame; a later, more confident, different read replaces a weaker one. Registration is computed from the Vehicles list on every refresh, so a vehicle registered later updates without any new detection.

## Clear Latest Detections
Stores one cutoff time per camera in `FeedState` (the newest detection time on file for that camera, so it is immune to clock differences). Rows last detected at or before the cutoff are hidden from the feed. **Nothing is deleted**: Detections, Violations, Vehicles, Cameras stay; an AuditLog line records who cleared it. A vehicle detected again afterwards reappears. If the backend has not been updated yet, the button falls back to clearing on that browser only and says so. No permanent-delete action was added.

## Investigation: why many "vehicles" for one real vehicle
Found in the code (these are certain):
1. **Every send created a new row.** The old backend only skipped repeats for 30 s per `(camera, track id)` and then inserted another row; with no track id it did not de-duplicate at all.
2. **Boxes without a tracker id were sent.** The tracker only gives an id once it trusts a box. Your screenshot shows 5 of 8 rows with no Track ID. In the bridge they all shared one throttle slot, so one fresh row was written every ~5-7 s. That matches the timestamps in the screenshot (2:49:01, :07, :13).
3. **Track ids change.** The screenshot shows ids 28, 32 and 34 within 40 s on one camera; each previously became its own row.
4. **Not the cause:** the AI does *not* insert every video frame; sending was already throttled. 
5. **Plates all read "UNREAD" because OCR is off:** `2-START-CAMERA.bat` does not pass `--ocr`. This is configuration, not a model fault.

Needs your check (cannot be settled from the files):
6. **Possible model false positives.** The Camera 2 picture in the screenshot shows a wall and air-conditioner with no Leanbot, yet rows of 41-78 % confidence were saved. A single frame is not proof, but this is the pattern a model false positive produces. The tracker/dedupe fixes stop one object becoming many rows; they cannot stop a background object being called a vehicle.
   - Run the camera program with `--stats` and watch the preview for 2-3 minutes with **no Leanbot in view**.
   - If boxes still appear on non-Leanbot objects with high confidence and stable ids, the model is producing wrong classifications: then retrain, adding background (no-robot) images as negatives.
   - If boxes only flicker at low confidence with changing ids, try `--conf 0.5` (and/or `--min-hits 5`) first. No retraining needed.
   - `--stats` also shows the share of boxes with no tracker id and how many distinct ids appear.

## Tests
`tests/test_code_gs.js` (run: `node tests/test_code_gs.js Code.gs`) and `tests/test_backend_tracking.py` (`python -I tests/test_backend_tracking.py`; stubs FastAPI) cover: repeats update one row, plate read later, id change with same plate, different plates stay apart, two unreadable vehicles stay apart, ambiguous overlap stays apart, camera separation, bridge restart, out-of-order messages, clear keeps all records.
