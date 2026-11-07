"""VERITAS bridge: runs the team's YOLO model on a camera, draws boxes like veritascli.py,
sends Leanbot/Plate detections to the backend and serves the annotated video for the dashboard.

It only LOADS the model file. It never imports or edits veritascli.py.
Run:  python veritas_bridge.py --model ../veritas-cv-main/models/best.pt --camera 0
Stop: press q in the preview window (or Ctrl+C)."""
import argparse, json, os, queue, threading, time
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from random import randint, seed

import cv2 as cv
import numpy as np
import requests
from dotenv import load_dotenv
from ultralytics import YOLO

import camera_utils
import plate_ocr
from track_gate import TrackGate

load_dotenv()
def _env_num(name, kind=int):
    try:
        return kind(os.getenv(name, "") or 0)
    except ValueError:
        raise SystemExit(f"{name} in .env must be a number.")


p = argparse.ArgumentParser()
p.add_argument("--model", required=True)
p.add_argument("--camera", default=os.getenv("CAMERA", ""),
               help="USB camera number (run 5-LIST-CAMERAS.bat to see them), or a video file / stream URL. Also CAMERA in .env")
p.add_argument("--camera-name", default=os.getenv("CAMERA_NAME", ""), help="part of the camera's name, e.g. Logitech (Windows)")
p.add_argument("--camera-backend", default=os.getenv("CAMERA_BACKEND", ""), help="dshow (default on Windows), msmf or auto")
p.add_argument("--width", type=int, default=_env_num("CAMERA_WIDTH"), help="requested camera width, 0 = camera default")
p.add_argument("--height", type=int, default=_env_num("CAMERA_HEIGHT"), help="requested camera height, 0 = camera default")
p.add_argument("--fps", type=float, default=_env_num("CAMERA_FPS", float), help="requested frame rate, 0 = camera default")
p.add_argument("--fourcc", default=os.getenv("CAMERA_FOURCC", ""), help="optional, e.g. MJPG for smoother HD on USB cameras")
p.add_argument("--camera-id", default="CAM-001")
p.add_argument("--location", default="")
p.add_argument("--backend", default=os.getenv("BACKEND_URL", "http://127.0.0.1:8000"),
               help="Google Apps Script /exec URL (or the old local backend URL)")
p.add_argument("--stream-port", type=int, default=8001)
p.add_argument("--conf", type=float, default=0.4)
p.add_argument("--send-every", type=float, default=5, help="seconds between updates of the same tracked Leanbot (the backend UPDATES one record per vehicle)")
p.add_argument("--min-hits", type=int, default=int(os.getenv("MIN_HITS", "3") or 3),
               help="a tracker id must be seen in this many frames before it is sent (filters one-frame false boxes)")
p.add_argument("--allow-untracked", action="store_true", help="also send boxes that have no tracker id (not recommended)")
p.add_argument("--stats", action="store_true", help="print a detection summary every 30 s (frames, untracked boxes, distinct ids)")
p.add_argument("--ocr", action="store_true", help="try to read plate text (needs easyocr)")
p.add_argument("--no-preview", action="store_true")
a = p.parse_args()

KEY = os.getenv("INGEST_KEY", "")
if not KEY:
    raise SystemExit("INGEST_KEY is missing. Put it in .env (same value as the backend).")
HDR = {"X-API-Key": KEY}
APPS_SCRIPT = "script.google.com" in a.backend  # Apps Script takes one URL; path and key travel in the body


def colour(n):  # same idea as veritascli.get_color
    seed(n)
    return tuple(randint(0, 255) for _ in range(3))


# ---- video stream for the dashboard (MJPEG) ----
latest = {"jpg": None}


class Feed(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path != "/video_feed":
            self.send_error(404)
            return
        self.send_response(200)
        self.send_header("Content-Type", "multipart/x-mixed-replace; boundary=frame")
        self.end_headers()
        try:
            while True:
                if latest["jpg"]:
                    self.wfile.write(b"--frame\r\nContent-Type: image/jpeg\r\n\r\n" + latest["jpg"] + b"\r\n")
                time.sleep(0.05)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def log_message(self, *x):
        pass


srv = ThreadingHTTPServer(("127.0.0.1", a.stream_port), Feed)
threading.Thread(target=srv.serve_forever, daemon=True).start()

# ---- background sender so a slow network never freezes the camera ----
q = queue.Queue(maxsize=50)


def sender():
    while True:
        path, body = q.get()
        try:
            if APPS_SCRIPT:
                r = requests.post(a.backend, data=json.dumps({**body, "path": path.replace("/api/", "", 1), "key": KEY}),
                                  headers={"Content-Type": "text/plain;charset=utf-8"}, timeout=30)
                r.raise_for_status()
                err = r.json().get("error") if r.content else None
                if err:
                    print(f"[send] sheet said: {err}")
            else:
                requests.post(a.backend + path, json=body, headers=HDR, timeout=5).raise_for_status()
        except Exception as e:
            print(f"[send] failed: {e}")


threading.Thread(target=sender, daemon=True).start()


cam_state = {"ok": False}  # the dashboard should only say "Connected" while the camera really gives pictures


def heartbeat():
    last = 0
    while True:
        if cam_state["ok"] and time.time() - last >= 30:  # Apps Script has a daily run-time quota, so beat gently
            last = time.time()
            try:
                q.put_nowait(("/api/ingest/camera", {"camera_id": a.camera_id, "location": a.location,
                                                     "stream_url": f"http://127.0.0.1:{a.stream_port}/video_feed"}))
            except queue.Full:
                pass
        time.sleep(1)


threading.Thread(target=heartbeat, daemon=True).start()

# ---- main loop ----
CAM = dict(source=a.camera, name=a.camera_name, backend=a.camera_backend,
           width=a.width, height=a.height, fps=a.fps, fourcc=a.fourcc)
try:
    cap, cam_info = camera_utils.open_camera(**CAM)
except camera_utils.CameraError as e:
    raise SystemExit(f"\n[camera] ERROR: {e}\n")
is_device = cam_info["kind"] == "device"
print(f"[camera] using {cam_info['label']} at {cam_info['width']}x{cam_info['height']}"
      + (f", {cam_info['fps']:g} fps" if cam_info["fps"] else "") + f" (backend: {cam_info['backend']})")
for w_ in cam_info["warnings"]:
    print(f"[camera] WARNING: {w_}")
cam_state["ok"] = True
WIN = f"VERITAS bridge - {cam_info['label']} (q to quit)"


def down_frame(msg):
    img = np.zeros((480, 854, 3), np.uint8)
    cv.putText(img, "CAMERA DISCONNECTED", (40, 200), cv.FONT_HERSHEY_SIMPLEX, 1.4, (0, 0, 255), 3)
    cv.putText(img, msg[:60], (40, 260), cv.FONT_HERSHEY_SIMPLEX, 0.7, (255, 255, 255), 2)
    cv.putText(img, "Trying to reconnect. Not switching to any other camera.", (40, 310),
               cv.FONT_HERSHEY_SIMPLEX, 0.7, (255, 255, 255), 2)
    return img


model = YOLO(a.model)
use_ocr = a.ocr and plate_ocr.available()
plate_text = {}  # tracker id -> plate text already read, so OCR retries stop once a plate is known
gate = TrackGate(min_hits=a.min_hits, send_every=a.send_every, allow_untracked=a.allow_untracked)
run_id = str(int(time.time()))  # tracker ids restart from 1 on every start; the backend uses this to tell runs apart
last_stats = time.time()
fails, last_retry, last_note = 0, 0.0, 0.0
print(f"Running. Dashboard stream: http://127.0.0.1:{a.stream_port}/video_feed  OCR: {'on' if use_ocr else 'off'}")

try:
    while True:
        ok, frame = cap.read()
        if not ok:
            if not is_device:
                break  # a video file simply ended
            fails += 1
            if fails < 15:  # ignore a few dropped frames
                time.sleep(0.03)
                continue
            now = time.time()
            if cam_state["ok"]:
                cam_state["ok"] = False
                last_note = now
                print(f"[camera] ERROR: lost {cam_info['label']}. Waiting for it to come back. "
                      "NOT switching to another camera.")
            elif now - last_note >= 15:
                last_note = now
                print("[camera] still waiting for the camera...")
            img = down_frame(cam_info["label"])
            ok2, jpg = cv.imencode(".jpg", img)
            if ok2:
                latest["jpg"] = jpg.tobytes()
            if now - last_retry >= 3:
                last_retry = now
                cap.release()
                try:
                    cap, cam_info = camera_utils.open_camera(**CAM)  # same choice, re-resolved, never another camera
                    cam_state["ok"], fails = True, 0
                    print(f"[camera] back: {cam_info['label']} at {cam_info['width']}x{cam_info['height']}")
                except camera_utils.CameraError:
                    pass
            if not a.no_preview:
                cv.imshow(WIN, img)
                if cv.waitKey(1) & 0xFF == ord("q"):
                    break
            else:
                time.sleep(0.05)
            continue
        fails = 0
        raw = frame.copy()
        res = model.track(frame, persist=True, verbose=False)[0]
        bots, plates = [], []
        for b in res.boxes:
            conf = float(b.conf[0])
            if conf <= a.conf:
                continue
            x1, y1, x2, y2 = map(int, b.xyxy[0])
            cls = int(b.cls[0])
            name = res.names[cls]
            tid = int(b.id[0]) if b.id is not None else None
            c = colour(cls)
            cv.rectangle(frame, (x1, y1), (x2, y2), c, 2)
            cv.putText(frame, f"{name} {conf:.2f}", (x1, max(y1 - 10, 20)), cv.FONT_HERSHEY_SIMPLEX, 0.6, c, 2)
            item = {"name": name, "conf": conf, "box": [x1, y1, x2, y2], "id": tid}
            (plates if name.lower() == "plate" else bots).append(item)

        now = time.time()
        for bot in bots:
            bx1, by1, bx2, by2 = bot["box"]
            mine = [pl for pl in plates
                    if bx1 <= (pl["box"][0] + pl["box"][2]) / 2 <= bx2 and by1 <= (pl["box"][1] + pl["box"][3]) / 2 <= by2]
            known_plate = bool(bot["id"] is not None and plate_text.get(bot["id"]))
            if not gate.offer(bot["id"], known_plate, now):
                continue
            pl = max(mine, key=lambda z: z["conf"]) if mine else None
            text, src_tag = "", "none"
            if pl and use_ocr:
                x1, y1, x2, y2 = pl["box"]
                got = plate_ocr.read_plate(raw[max(y1, 0):y2, max(x1, 0):x2])
                if got:
                    text, src_tag = got[0], "ocr"
                    if bot["id"] is not None:
                        plate_text[bot["id"]] = text
            body = {"camera_id": a.camera_id, "leanbot_label": bot["name"], "leanbot_confidence": bot["conf"],
                    "plate_confidence": pl["conf"] if pl else None, "plate_number": text, "plate_text_source": src_tag,
                    "leanbot_box": bot["box"], "plate_box": pl["box"] if pl else None, "track_id": bot["id"], "run_id": run_id,
                    "timestamp": datetime.now(timezone.utc).isoformat(timespec="seconds")}
            try:
                q.put_nowait(("/api/ingest/detection", body))
            except queue.Full:
                print("[send] queue full, dropped one detection")

        gate.see_frame(now)
        if a.stats and now - last_stats >= 30:
            last_stats = now
            print(gate.summary())
        ok2, jpg = cv.imencode(".jpg", frame, [cv.IMWRITE_JPEG_QUALITY, 80])
        if ok2:
            latest["jpg"] = jpg.tobytes()
        if not a.no_preview:
            cv.imshow(WIN, frame)
            if cv.waitKey(1) & 0xFF == ord("q"):
                break
except KeyboardInterrupt:
    pass
finally:
    cap.release()
    cv.destroyAllWindows()
    srv.shutdown()
