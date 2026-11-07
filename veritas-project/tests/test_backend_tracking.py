import sys,types
sys.path.insert(0,__import__("os").path.join(__import__("os").path.dirname(__import__("os").path.abspath(__file__)),"..","veritas-backend"))
# minimal stand-ins for packages that are not installed in this sandbox
fa=types.ModuleType("fastapi")
class _App:
    def __init__(s,**k):pass
    def add_middleware(s,*a,**k):pass
    def _d(s,*a,**k):return lambda f:f
    get=post=_d
fa.FastAPI=_App;fa.Depends=lambda f=None:f;fa.Header=lambda default="":default
class HTTPException(Exception):pass
fa.HTTPException=HTTPException
cm=types.ModuleType("fastapi.middleware");cc=types.ModuleType("fastapi.middleware.cors");cc.CORSMiddleware=object
de=types.ModuleType("dotenv");de.load_dotenv=lambda *a,**k:None
sys.modules.update({"fastapi":fa,"fastapi.middleware":cm,"fastapi.middleware.cors":cc,"dotenv":de})
import main
from models import DetectionIn, ReviewIn
from datetime import datetime,timezone,timedelta
T0=datetime(2026,11,7,7,0,0,tzinfo=timezone.utc)
iso=lambda s:(T0+timedelta(seconds=s)).isoformat(timespec="seconds")
def ing(**k):
    k.setdefault("leanbot_confidence",.7);return main.ingest_detection(DetectionIn(**k))
rows=lambda cam=None:[r for r in main.store.list("Detections") if not cam or r["camera_id"]==cam]
box=lambda x,y=100:[x,y,x+100,y+80]
r=ing(camera_id="CAM-001",run_id="r1",track_id=5,timestamp=iso(0),leanbot_box=box(100));assert r["status"]=="saved"
for i in range(1,5):
    r=ing(camera_id="CAM-001",run_id="r1",track_id=5,timestamp=iso(i*3),leanbot_confidence=.6+i/100,leanbot_box=box(100+i));assert r["status"]=="updated"
d=rows("CAM-001");assert len(d)==1 and d[0]["hits"]==5 and d[0]["timestamp"]==iso(12) and d[0]["first_seen"]==iso(0),d
ing(camera_id="CAM-001",run_id="r1",track_id=5,timestamp=iso(15),plate_number="abc1234",plate_confidence=.8,plate_text_source="ocr")
ing(camera_id="CAM-001",run_id="r1",track_id=5,timestamp=iso(18))
d=rows("CAM-001");assert len(d)==1 and d[0]["plate_number"]=="ABC 1234" and d[0]["plate_confidence"]==.8
ing(camera_id="CAM-001",run_id="r1",track_id=9,timestamp=iso(30),plate_number="ABC1234",plate_confidence=.7,leanbot_box=box(600))
d=rows("CAM-001");assert len(d)==1 and d[0]["track_id"]==9 and d[0]["hits"]==8
ing(camera_id="CAM-001",run_id="r1",track_id=12,timestamp=iso(31),plate_number="XYZ999",plate_confidence=.9,leanbot_box=box(600));assert len(rows("CAM-001"))==2
ing(camera_id="CAM-001",run_id="r1",track_id=20,timestamp=iso(100),leanbot_box=box(50));ing(camera_id="CAM-001",run_id="r1",track_id=21,timestamp=iso(100),leanbot_box=box(400));assert len(rows("CAM-001"))==4
ing(camera_id="CAM-001",run_id="r1",track_id=22,timestamp=iso(102),leanbot_box=box(52));assert len(rows("CAM-001"))==4
ing(camera_id="CAM-001",run_id="r1",track_id=30,timestamp=iso(200),leanbot_box=box(300));ing(camera_id="CAM-001",run_id="r1",track_id=31,timestamp=iso(200),leanbot_box=box(330))
n=len(rows("CAM-001"));ing(camera_id="CAM-001",run_id="r1",track_id=32,timestamp=iso(201),leanbot_box=box(315));assert len(rows("CAM-001"))==n+1
ing(camera_id="CAM-PI",run_id="r1",track_id=5,timestamp=iso(13),plate_number="ABC1234",plate_confidence=.9,leanbot_box=box(100));assert len(rows("CAM-PI"))==1
ing(camera_id="CAM-001",run_id="r2",track_id=5,timestamp=iso(400),leanbot_box=box(500));assert [r for r in rows("CAM-001") if r["timestamp"]==iso(400)][0]["hits"]==1
ing(camera_id="CAM-001",run_id="r2",track_id=5,timestamp=iso(405));ing(camera_id="CAM-001",run_id="r2",track_id=5,timestamp=iso(401))
assert [r for r in rows("CAM-001") if r["track_key"]=="r2:5"][0]["timestamp"]==iso(405)
nb=len(rows());res=main.clear_feed(ReviewIn(reviewer="t"),camera_id="all")
assert res["ok"] and len(rows())==nb and set(main.feed_state())=={"cleared:CAM-001","cleared:CAM-PI"},main.feed_state()
assert main.live()["detections"] and "feed" in main.live()
print("ALL PY TESTS PASSED; rows:",nb)
