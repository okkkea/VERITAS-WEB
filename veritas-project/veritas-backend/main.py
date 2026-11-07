"""VERITAS backend. Run:  uvicorn main:app --host 127.0.0.1 --port 8000
The dashboard (admin.html) reads the /api/* GET endpoints; the AI bridge posts to /api/ingest/*."""
import hmac, os, threading, time, uuid
from datetime import datetime, timezone

from dotenv import load_dotenv
from fastapi import Depends, FastAPI, Header, HTTPException
from fastapi.middleware.cors import CORSMiddleware

import tracking
from models import CameraIn, DetectionIn, ReviewIn, VehicleIn, ViolationIn, normalize_plate
from store import make_store

load_dotenv()
store = make_store()
INGEST_KEY = os.getenv("INGEST_KEY", "")
ADMIN_TOKEN = os.getenv("ADMIN_TOKEN", "")
TAIL_ROWS = 150  # how many of the newest Detections rows are searched for a match
CAMERA_TIMEOUT = 30  # seconds without a heartbeat -> "Disconnected"

app = FastAPI(title="VERITAS API")
# "*" lets admin.html work when opened by double-click. Tighten this when you host it.
app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"])

_ingest_lock = threading.Lock()  # match + update must be one step, or two quick posts could both create a row


def now_iso():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def require_ingest(x_api_key: str = Header(default="")):
    if not INGEST_KEY:
        raise HTTPException(503, "INGEST_KEY is not set on the server.")
    if not hmac.compare_digest(x_api_key, INGEST_KEY):
        raise HTTPException(401, "Bad API key.")


def require_admin(x_admin_token: str = Header(default="")):
    # If ADMIN_TOKEN is empty we allow it, which is only OK while bound to 127.0.0.1.
    if ADMIN_TOKEN and not hmac.compare_digest(x_admin_token, ADMIN_TOKEN):
        raise HTTPException(401, "Admin token required.")


# ---------------- read endpoints (used by the dashboard) ----------------
@app.get("/api/health")
def health():
    return {"ok": True, "storage": os.getenv("STORAGE", "local")}


@app.get("/api/vehicles")
def vehicles():
    return store.list("Vehicles")


@app.get("/api/detections")
def detections():
    return sorted(store.list("Detections"), key=lambda r: str(r.get("timestamp")), reverse=True)[:500]


@app.get("/api/live")
def live():
    """Light poll for Live AI Monitoring: newest rows, plus what is needed to label them."""
    det = sorted(store.list("Detections")[-400:], key=lambda r: tracking.to_ms(r.get("timestamp")), reverse=True)
    return {"detections": det, "vehicles": store.list("Vehicles"), "cameras": cameras(), "feed": feed_state()}


def feed_state():
    return {r["key"]: r["value"] for r in store.list("FeedState")}


@app.get("/api/feed")
def feed():
    return feed_state()


@app.get("/api/violations")
def violations():
    return sorted(store.list("Violations"), key=lambda r: f"{r.get('date')} {r.get('time')}", reverse=True)


@app.get("/api/cameras")
def cameras():
    out = []
    for c in store.list("Cameras"):
        try:
            age = time.time() - datetime.fromisoformat(str(c["last_seen"])).timestamp()
        except Exception:
            age = 1e9
        out.append({**c, "status": "Connected" if age < CAMERA_TIMEOUT else "Disconnected"})
    return out


# ---------------- admin actions ----------------
@app.post("/api/vehicles", dependencies=[Depends(require_admin)])
def register_vehicle(v: VehicleIn):
    plate = normalize_plate(v.plate_number)
    if any(normalize_plate(str(r["plate_number"])) == plate for r in store.list("Vehicles")):
        raise HTTPException(409, "That plate is already registered.")
    row = {**v.model_dump(), "plate_number": plate, "last_location": "", "last_detection": ""}
    store.append("Vehicles", row)
    return row


@app.post("/api/violations", dependencies=[Depends(require_admin)])
def create_violation(v: ViolationIn):
    n = now_iso()
    row = {"violation_id": "VIO-" + uuid.uuid4().hex[:8].upper(), **v.model_dump(),
           "plate_number": normalize_plate(v.plate_number), "date": n[:10], "time": n[11:19],
           "review_status": "Pending", "reviewer": "", "remarks": ""}
    store.append("Violations", row)
    return row


@app.post("/api/feed/clear", dependencies=[Depends(require_admin)])
def clear_feed(r: ReviewIn, camera_id: str = "all"):
    """Clears the Latest detections DISPLAY only. Stores a cutoff per camera; no detection, violation, vehicle or
    camera row is touched. The cutoff is the newest detection time already on file for that camera (the camera
    program's own clock), so anything detected or updated afterwards appears again."""
    newest: dict = {}
    for d in store.list("Detections")[-600:]:
        c, t = d.get("camera_id"), tracking.to_ms(d.get("timestamp"))
        if camera_id not in ("", "all") and c != camera_id:
            continue
        newest[c] = max(newest.get(c, 0), t)
    n, done = now_iso(), {}
    with _ingest_lock:
        for c, t in newest.items():
            iso = datetime.fromtimestamp(t / 1000, timezone.utc).isoformat(timespec="seconds")
            row = {"key": "cleared:" + c, "value": iso, "updated_at": n, "updated_by": r.reviewer}
            if not store.update("FeedState", "key", row["key"], row):
                store.append("FeedState", row)
            done[c] = iso
    store.append("AuditLog", {"timestamp": n, "action": "Cleared live feed", "record_id": camera_id, "reviewer": r.reviewer,
                              "remarks": "Display only. Detections, violations, vehicles and camera logs were kept."})
    return {"ok": True, "cleared": done}


def _review(vid: str, status: str, r: ReviewIn):
    rec = next((x for x in store.list("Violations") if x["violation_id"] == vid), None)
    if not rec:
        raise HTTPException(404, "Violation not found.")
    if rec["review_status"] != "Pending":
        raise HTTPException(409, f"Already {rec['review_status']}.")
    if status == "Rejected" and not r.remarks.strip():
        raise HTTPException(422, "A remark is required to reject.")
    upd = {"review_status": status, "reviewer": r.reviewer, "remarks": r.remarks}
    store.update("Violations", "violation_id", vid, upd)
    store.append("AuditLog", {"timestamp": now_iso(), "action": status, "record_id": vid,
                              "reviewer": r.reviewer, "remarks": r.remarks})
    return {**rec, **upd}


@app.post("/api/violations/{vid}/approve", dependencies=[Depends(require_admin)])
def approve(vid: str, r: ReviewIn):
    return _review(vid, "Confirmed", r)


@app.post("/api/violations/{vid}/reject", dependencies=[Depends(require_admin)])
def reject(vid: str, r: ReviewIn):
    return _review(vid, "Rejected", r)


# ---------------- ingest endpoints (used by the AI bridge) ----------------
@app.post("/api/ingest/camera", dependencies=[Depends(require_ingest)])
def camera_heartbeat(c: CameraIn):
    row = {**c.model_dump(), "last_seen": now_iso()}
    if not store.update("Cameras", "camera_id", c.camera_id, {k: v for k, v in row.items() if v != "" or k == "last_seen"}):
        store.append("Cameras", row)
    return {"ok": True}


@app.post("/api/ingest/detection", dependencies=[Depends(require_ingest)])
def ingest_detection(d: DetectionIn):
    """One Detections row = one tracked vehicle on one camera. A repeat sighting UPDATES that row (timestamp = last
    detected, hits + 1, confidences, plate) instead of adding another. See tracking.py for the identity rules."""
    ts = d.timestamp or now_iso()
    plate = normalize_plate(d.plate_number)
    track_key = f"{d.run_id}:{d.track_id}" if d.track_id is not None else ""
    rnd = lambda x: "" if x is None else round(x, 3)
    key = {"ts_ms": tracking.to_ms(ts) or time.time() * 1000, "track_key": track_key, "plate": plate,
           "box": tracking.parse_box(d.leanbot_box), "label": d.leanbot_label}
    with _ingest_lock:
        cands = [r for r in store.list("Detections")[-TAIL_ROWS:] if r.get("camera_id") == d.camera_id]
        m = tracking.find_match(cands, key, normalize_plate)
        if m:
            upd = {"hits": (int(m.get("hits") or 1)) + 1}
            if not m.get("first_seen"):
                upd["first_seen"] = m.get("timestamp", ts)
            if key["ts_ms"] >= tracking.to_ms(m.get("timestamp")):   # a late message must not move "last detected" back
                upd.update(timestamp=ts, leanbot_confidence=rnd(d.leanbot_confidence), leanbot_box=d.leanbot_box or m.get("leanbot_box", ""))
                if d.track_id is not None:
                    upd.update(track_id=d.track_id, track_key=track_key)
            old_p = normalize_plate(str(m.get("plate_number", "")))
            old_c = -1 if m.get("plate_confidence") in ("", None) else float(m["plate_confidence"])
            new_c = -1 if d.plate_confidence is None else d.plate_confidence
            if plate:    # a readable plate is never erased by an unreadable frame
                if not old_p or old_p == plate or new_c > old_c:
                    best = max(new_c, old_c) if old_p == plate else new_c
                    upd.update(plate_number=plate, plate_text_source=d.plate_text_source,
                               plate_confidence="" if best < 0 else round(best, 3), plate_box=d.plate_box or m.get("plate_box", ""))
            elif d.plate_confidence is not None and not old_p:
                upd.update(plate_confidence=rnd(d.plate_confidence), plate_box=d.plate_box or m.get("plate_box", ""))
            store.update("Detections", "detection_id", m["detection_id"], upd)
            det_id, status = m["detection_id"], "updated"
        else:
            det_id, status = "DET-" + uuid.uuid4().hex[:8].upper(), "saved"
            store.append("Detections", {"detection_id": det_id, "timestamp": ts, "camera_id": d.camera_id,
                "leanbot_label": d.leanbot_label, "leanbot_confidence": rnd(d.leanbot_confidence), "plate_number": plate,
                "plate_confidence": rnd(d.plate_confidence), "plate_text_source": d.plate_text_source,
                "track_id": d.track_id if d.track_id is not None else "", "leanbot_box": d.leanbot_box or "",
                "plate_box": d.plate_box or "", "first_seen": ts, "hits": 1, "track_key": track_key})
    if plate:
        veh = next((v for v in store.list("Vehicles") if normalize_plate(str(v["plate_number"])) == plate), None)
        if veh:
            loc = next((c["location"] for c in store.list("Cameras") if c["camera_id"] == d.camera_id), "")
            store.update("Vehicles", "leanbot_id", veh["leanbot_id"], {"last_detection": ts, "last_location": loc})
    return {"status": status, "detection_id": det_id}
