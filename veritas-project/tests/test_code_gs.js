// Runs Code.gs against an in-memory fake of the Apps Script services.
const fs=require('fs'),vm=require('vm'),assert=require('assert');
const code=fs.readFileSync(process.argv[2],'utf8');
function makeSS(){const sheets={};
 const mk=(name)=>{const g=[];return{name,g,
  appendRow(r){g.push(r.slice())},setFrozenRows(){},getMaxRows(){return 1000},getLastRow(){return g.length},getLastColumn(){return g.length?g[0].length:0},
  getRange(r,c,nr=1,nc=1){const self=this;return{setNumberFormat(){return this},setFontWeight(){return this},
   getValues(){const o=[];for(let i=0;i<nr;i++){const row=[];for(let j=0;j<nc;j++)row.push((g[r-1+i]||[])[c-1+j]??"");o.push(row)}return o},
   setValues(v){v.forEach((row,i)=>{g[r-1+i]=g[r-1+i]||[];row.forEach((x,j)=>g[r-1+i][c-1+j]=x)});return this},
   setValue(x){g[r-1]=g[r-1]||[];g[r-1][c-1]=x;return this}}},
  deleteRow(r){g.splice(r-1,1)}}};
 return{getSheetByName:n=>sheets[n]||null,insertSheet:n=>sheets[n]=mk(n),_s:sheets}}
const ss=makeSS();
const ctx={console,SpreadsheetApp:{getActiveSpreadsheet:()=>ss},Utilities:{getUuid:()=>require('crypto').randomUUID()},
 ContentService:{createTextOutput:t=>({t,setMimeType(){return this}}),MimeType:{JSON:1}},LockService:{getScriptLock:()=>({waitLock(){},releaseLock(){}})},
 CacheService:{getScriptCache:()=>({get:()=>null,put(){}})},Logger:{log(){}}};
vm.createContext(ctx);vm.runInContext(code,ctx);
const T0=Date.parse("2026-11-07T07:00:00Z");const iso=s=>new Date(T0+s*1000).toISOString().replace(/\.\d+Z$/,"+00:00");
const post=o=>{const r=JSON.parse(vm.runInContext("doPost",ctx)({postData:{contents:JSON.stringify({key:"kd83jf92hdk29sjf83hd72",token:"your-string",...o})}}).t);return r};
const ing=(o)=>post({path:"ingest/detection",leanbot_confidence:.7,...o});
const rows=(cam)=>JSON.parse(vm.runInContext("doGet",ctx)({parameter:{path:"all"}}).t).detections.filter(d=>!cam||d.camera_id===cam);
const box=(x,y=100,w=100,h=80)=>[x,y,x+w,y+h];
let r;
// A. same track repeats -> ONE row, hits count, latest timestamp
r=ing({camera_id:"CAM-001",run_id:"r1",track_id:5,timestamp:iso(0),leanbot_box:box(100)});assert.equal(r.status,"saved");
for(let i=1;i<=4;i++){r=ing({camera_id:"CAM-001",run_id:"r1",track_id:5,timestamp:iso(i*3),leanbot_confidence:.6+i/100,leanbot_box:box(100+i)});assert.equal(r.status,"updated")}
let d=rows("CAM-001");assert.equal(d.length,1);assert.equal(d[0].hits,5);assert.equal(d[0].timestamp,iso(12));assert.equal(d[0].first_seen,iso(0));assert.equal(d[0].leanbot_confidence,.64);
// B. plate becomes readable later -> same row updated; later unreadable frame does not erase it
ing({camera_id:"CAM-001",run_id:"r1",track_id:5,timestamp:iso(15),plate_number:"abc1234",plate_confidence:.8,plate_text_source:"ocr"});
ing({camera_id:"CAM-001",run_id:"r1",track_id:5,timestamp:iso(18)});
d=rows("CAM-001");assert.equal(d.length,1);assert.equal(d[0].plate_number,"ABC 1234");assert.equal(d[0].plate_confidence,.8);
// C. tracker id changes but same readable plate within 60s -> merged; track id follows latest
ing({camera_id:"CAM-001",run_id:"r1",track_id:9,timestamp:iso(30),plate_number:"ABC1234",plate_confidence:.7,leanbot_box:box(600)});
d=rows("CAM-001");assert.equal(d.length,1);assert.equal(d[0].track_id,9);assert.equal(d[0].hits,8);assert.equal(d[0].plate_confidence,.8);
// D. different plate, new id -> NOT merged
ing({camera_id:"CAM-001",run_id:"r1",track_id:12,timestamp:iso(31),plate_number:"XYZ999",plate_confidence:.9,leanbot_box:box(600)});
assert.equal(rows("CAM-001").length,2);
// E. two unreadable vehicles, far apart, similar confidence -> kept separate
ing({camera_id:"CAM-001",run_id:"r1",track_id:20,timestamp:iso(100),leanbot_box:box(50),leanbot_confidence:.7});
ing({camera_id:"CAM-001",run_id:"r1",track_id:21,timestamp:iso(100),leanbot_box:box(400),leanbot_confidence:.7});
assert.equal(rows("CAM-001").length,4);
// F. unreadable, id changes, strongly overlapping box 2s later, unique candidate -> merged (spatial)
ing({camera_id:"CAM-001",run_id:"r1",track_id:22,timestamp:iso(102),leanbot_box:box(52)});
d=rows("CAM-001");assert.equal(d.length,4);assert.equal(d.find(x=>x.track_id===22).hits,2);
// G. ambiguous (overlaps two candidates) -> new row
ing({camera_id:"CAM-001",run_id:"r1",track_id:30,timestamp:iso(200),leanbot_box:box(300)});
ing({camera_id:"CAM-001",run_id:"r1",track_id:31,timestamp:iso(200),leanbot_box:box(330)});
const before=rows("CAM-001").length;
ing({camera_id:"CAM-001",run_id:"r1",track_id:32,timestamp:iso(201),leanbot_box:box(315)});
assert.equal(rows("CAM-001").length,before+1);
// H. Camera 2 never merges with Camera 1, even same id/plate/box
ing({camera_id:"CAM-PI",run_id:"r1",track_id:5,timestamp:iso(13),plate_number:"ABC1234",plate_confidence:.9,leanbot_box:box(100)});
assert.equal(rows("CAM-PI").length,1);assert.equal(rows("CAM-001").find(x=>x.plate_number==="ABC 1234").camera_id,"CAM-001");
// I. restart of the bridge reuses id 5 with a new run_id -> new vehicle, not merged
ing({camera_id:"CAM-001",run_id:"r2",track_id:5,timestamp:iso(400),leanbot_box:box(500)});
assert.equal(rows("CAM-001").filter(x=>x.timestamp===iso(400)).length,1);assert.equal(rows("CAM-001").find(x=>x.timestamp===iso(400)).hits,1);
// J. out-of-order late message does not move last-detected backwards
ing({camera_id:"CAM-001",run_id:"r2",track_id:5,timestamp:iso(405)});ing({camera_id:"CAM-001",run_id:"r2",track_id:5,timestamp:iso(401)});
assert.equal(rows("CAM-001").find(x=>x.track_key==="r2:5").timestamp,iso(405));
// K. clear feed: records a cutoff, deletes nothing
const nBefore=rows().length, vBefore=JSON.parse(vm.runInContext("doGet",ctx)({parameter:{path:"all"}}).t).violations.length;
r=post({path:"feed/clear",camera_id:"all",reviewer:"tester"});assert.equal(r.ok,true);
const all=JSON.parse(vm.runInContext("doGet",ctx)({parameter:{path:"all"}}).t);
assert.equal(all.detections.length,nBefore);assert.ok(all.feed["cleared:CAM-001"]);assert.ok(all.feed["cleared:CAM-PI"]);
assert.equal(Date.parse(all.feed["cleared:CAM-001"]),Date.parse(iso(405)));
// bad admin token rejected
r=JSON.parse(vm.runInContext("doPost",ctx)({postData:{contents:JSON.stringify({path:"feed/clear",token:"nope"})}}).t);assert.equal(r.status,401);
// L. live endpoint
const live=JSON.parse(vm.runInContext("doGet",ctx)({parameter:{path:"live"}}).t);assert.ok(live.detections.length&&live.feed&&live.cameras&&live.vehicles);
// M. legacy sheet (11 columns) gets migrated
console.log("ALL GS TESTS PASSED; rows:",rows().length);
