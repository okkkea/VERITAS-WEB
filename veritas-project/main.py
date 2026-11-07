"""VERITAS backend. Run:  uvicorn main:app --host 127.0.0.1 --port 8000
The dashboard (admin.html) reads the /api/* GET endpoints; the AI bridge posts to /api/ingest/*."""
import hmac, os, threading, time, uuid
from datetime import datetime, timezone

from dotenv import load_dotenv
from fastapi import Depends, FastAPI, Header, HTTPException
from fastapi.middleware.cors import CORSMiddleware

from models import CameraIn, DetectionIn, ReviewIn, VehicleIn, ViolationIn, normalize_plate
from store import make_store

load_dotenv()
store = make_store()
INGEST_KEY = os.getenv("INGEST_KEY", "")
ADMIN_TOKEN = os.getenv("ADMIN_TOKEN", "")
DEDUPE_SECONDS = int(os.getenv("DEDUPE_SECONDS", "30"))
CAMERA_TIMEOUT = 30  # seconds without a heartbeat -> "Disconnected"

app = FastAPI(title="VERITAS API")
# "*" lets admin.html work when opened by double-click. Tighten this when you host it.
app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"])

_seen: dict = {}
_seen_lock = threading.Lock()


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


@app.delete("/api/vehicles/{leanbot_id}", dependencies=[Depends(require_admin)])
def unregister_vehicle(leanbot_id: str):
    # Only removes the registration. Past detections and violations stay on record.
    if not store.delete("Vehicles", "leanbot_id", leanbot_id):
        raise HTTPException(404, "Vehicle not found.")
    store.append("AuditLog", {"timestamp": now_iso(), "action": "Unregistered", "record_id": leanbot_id,
                              "reviewer": "Admin", "remarks": ""})
    return {"ok": True}


@app.post("/api/violations", dependencies=[Depends(require_admin)])
def create_violation(v: ViolationIn):
    n = now_iso()
    row = {"violation_id": "VIO-" + uuid.uuid4().hex[:8].upper(), **v.model_dump(),
           "plate_number": normalize_plate(v.plate_number), "date": n[:10], "time": n[11:19],
           "review_status": "Pending", "reviewer": "", "remarks": ""}
    store.append("Violations", row)
    return row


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
    # Skip repeats of the same tracked Leanbot on the same camera.
    if d.track_id is not None:
        k, t = (d.camera_id, d.track_id), time.time()
        with _seen_lock:
            if t - _seen.get(k, 0) < DEDUPE_SECONDS:
                return {"status": "duplicate"}
            _seen[k] = t
    ts = d.timestamp or now_iso()
    plate = normalize_plate(d.plate_number)
    row = {"detection_id": "DET-" + uuid.uuid4().hex[:8].upper(), "timestamp": ts, "camera_id": d.camera_id,
           "leanbot_label": d.leanbot_label, "leanbot_confidence": round(d.leanbot_confidence, 3),
           "plate_number": plate,
           "plate_confidence": "" if d.plate_confidence is None else round(d.plate_confidence, 3),
           "plate_text_source": d.plate_text_source, "track_id": d.track_id if d.track_id is not None else "",
           "leanbot_box": d.leanbot_box or "", "plate_box": d.plate_box or ""}
    store.append("Detections", row)
    if plate:
        veh = next((v for v in store.list("Vehicles") if normalize_plate(str(v["plate_number"])) == plate), None)
        if veh:
            loc = next((c["location"] for c in store.list("Cameras") if c["camera_id"] == d.camera_id), "")
            store.update("Vehicles", "leanbot_id", veh["leanbot_id"], {"last_detection": ts, "last_location": loc})
    return {"status": "saved", "detection_id": row["detection_id"]}
