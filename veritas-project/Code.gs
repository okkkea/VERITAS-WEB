/**
 * VERITAS backend on Google Apps Script + Google Sheets.
 * Replaces the Python backend (main.py / store.py). Paste this whole file into the
 * Apps Script editor of your Google Sheet (Extensions > Apps Script).
 *
 * Tabs are created for you the first time anything runs.
 * Apps Script web apps only accept GET and POST, so everything goes through one URL:
 *   GET   <url>?path=all            -> everything the dashboard needs
 *   POST  <url>  body {"path": "...", ...}   (sent as text/plain so browsers skip the preflight check)
 */

// ===== SETTINGS =====
const INGEST_KEY = "/**
 * VERITAS backend on Google Apps Script + Google Sheets.
 * Replaces the Python backend (main.py / store.py). Paste this whole file into the
 * Apps Script editor of your Google Sheet (Extensions > Apps Script).
 *
 * Tabs are created for you the first time anything runs.
 * Apps Script web apps only accept GET and POST, so everything goes through one URL:
 *   GET   <url>?path=all            -> everything the dashboard needs
 *   POST  <url>  body {"path": "...", ...}   (sent as text/plain so browsers skip the preflight check)
 */

// ===== SETTINGS =====
const INGEST_KEY = "kd83jf92hdk29sjf83hd72";  // the camera program sends this. Same value goes in veritas-bridge/.env
const ADMIN_TOKEN = "your-string";                  // optional. If set, put the same value in admin.html (ADMIN_TOKEN)
const DEDUPE_SECONDS = 30;               // same tracked robot on same camera is saved once per this many seconds
const CAMERA_TIMEOUT = 90;               // seconds without a heartbeat -> "Disconnected"
// Old 3-REGISTER.html lets ANYONE register ANY plate with no login. Leave true until the Driver Portal
// is live, then set to false so plates can only be claimed through portal accounts (admin-verified).
const ALLOW_LEGACY_OPEN_REGISTRATION = true;
// ====================

const SCHEMA = {
  Vehicles: ["leanbot_id", "plate_number", "robot_name", "vehicle_type", "status", "last_location", "last_detection"],
  Detections: ["detection_id", "timestamp", "camera_id", "leanbot_label", "leanbot_confidence", "plate_number",
    "plate_confidence", "plate_text_source", "track_id", "leanbot_box", "plate_box"],
  Violations: ["violation_id", "plate_number", "violation_type", "date", "time", "location", "camera_id",
    "ai_confidence", "evidence_url", "review_status", "reviewer", "remarks"],
  Cameras: ["camera_id", "location", "stream_url", "last_seen"],
  AuditLog: ["timestamp", "action", "record_id", "reviewer", "remarks"],
  // ---- Driver Portal tabs (see Portal.gs). Nothing in doGet reads these, so ?path=all never exposes them. ----
  Users: ["user_id", "email", "mobile", "password_hash", "role", "status", "token_version", "first_name", "middle_name",
    "last_name", "birth_date", "address", "city", "province", "postal_code", "license_number", "license_expiry",
    "license_type", "email_verified", "mobile_verified", "pending_email", "pending_mobile", "created_at"],
  OwnerVehicles: ["link_id", "user_id", "leanbot_id", "plate_number", "vehicle_type", "make", "model", "year", "color",
    "or_number", "cr_number", "registration_expiry", "verification_status", "effective_from", "ended_at",
    "decided_by", "decided_at", "remarks", "created_at"],
  Payments: ["payment_id", "user_id", "violation_ids", "amount", "currency", "method", "provider", "provider_session",
    "checkout_url", "txn_ref", "user_ref", "payer_name", "status", "created_at", "paid_at", "verified_by",
    "verified_via", "remarks", "receipt_no"],
  Disputes: ["dispute_id", "violation_id", "user_id", "reason", "status", "created_at", "resolved_by", "resolved_at",
    "resolution_note"],
  Fines: ["violation_type", "amount"]
};
const NUMERIC = ["leanbot_confidence", "plate_confidence", "ai_confidence", "track_id"];

/* ---------- entry points ---------- */
function doGet(e) {
  try {
    const path = (e && e.parameter && e.parameter.path) || "health";
    switch (path) {
      case "health":     return out({ ok: true, storage: "sheets" });
      case "all":        return out({ vehicles: listVehicles(), detections: listDetections(),
                                      violations: listViolations(), cameras: listCameras() });
      case "vehicles":   return out(listVehicles());
      case "detections": return out(listDetections());
      case "violations": return out(listViolations());
      case "cameras":    return out(listCameras());
      case "ai_status":  return out(aiStatus_());                           // VERITAS AI (AI.gs)
      default:           return fail(404, "Unknown path: " + path);
    }
  } catch (err) { return fail(500, String(err && err.message || err)); }
}

function doPost(e) {
  let body;
  try { body = JSON.parse(e.postData.contents); } catch (err) { return fail(400, "Body must be JSON."); }
  if (typeof body.path === "string" && body.path.indexOf("portal/") === 0) return portalHandle(body);   // Driver Portal (Portal.gs)
  if (body.path === "chat" || body.path === "translate") return aiRoute_(body);   // VERITAS AI (AI.gs): read-only, before the write lock
  const lock = LockService.getScriptLock();
  try { lock.waitLock(15000); } catch (err) { return fail(503, "Busy, try again."); }
  try {
    switch (body.path) {
      case "vehicles":
        if (!ALLOW_LEGACY_OPEN_REGISTRATION) return fail(401, "Registration is locked. Use the Driver Portal.");
        return registerVehicle(body);                                    // open: the old 3-REGISTER.html uses this
      case "vehicles/delete":  requireAdmin(body); return unregisterVehicle(body);
      case "violations":       requireAdmin(body); return createViolation(body);
      case "violations/approve": requireAdmin(body); return review(body, "Confirmed");
      case "violations/reject":  requireAdmin(body); return review(body, "Rejected");
      case "ingest/camera":    requireIngest(body); return cameraHeartbeat(body);
      case "ingest/detection": requireIngest(body); return ingestDetection(body);
      default:                 return fail(404, "Unknown path: " + body.path);
    }
  } catch (err) {
    if (err && err.http) return fail(err.http, err.message);
    return fail(500, String(err && err.message || err));
  } finally { lock.releaseLock(); }
}

/** Run this once from the editor (select "setup" and press Run) to create the tabs and approve permissions. */
function setup() {
  Object.keys(SCHEMA).forEach(sheetFor);
  Logger.log("Tabs ready: " + Object.keys(SCHEMA).join(", "));
}

/* ---------- auth ---------- */
function httpError(code, msg) { const e = new Error(msg); e.http = code; return e; }
function requireAdmin(b) { if (ADMIN_TOKEN && b.token !== ADMIN_TOKEN) throw httpError(401, "Admin token required."); }
function requireIngest(b) {
  if (!INGEST_KEY) throw httpError(503, "INGEST_KEY is not set.");
  if (b.key !== INGEST_KEY) throw httpError(401, "Bad API key.");
}

/* ---------- output ---------- */
function out(obj) { return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON); }
function fail(status, msg) { return out({ error: msg, status: status }); }

/* ---------- sheet helpers ---------- */
function sheetFor(tab) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(tab);
  const cols = SCHEMA[tab];
  if (!sh) {
    sh = ss.insertSheet(tab);
    sh.appendRow(cols);
    sh.setFrozenRows(1);
    sh.getRange(1, 1, 1, cols.length).setFontWeight("bold");
    // Plain-text cells so Sheets never turns "2026-11-04" or "ABC 123" into something else.
    sh.getRange(2, 1, sh.getMaxRows() - 1, cols.length).setNumberFormat("@");
  }
  return sh;
}

function readAll(tab) {
  const cols = SCHEMA[tab], sh = sheetFor(tab), last = sh.getLastRow();
  if (last < 2) return [];
  const vals = sh.getRange(2, 1, last - 1, cols.length).getValues();
  const rows = [];
  vals.forEach(function (r) {
    if (r[0] === "" || r[0] === null) return;
    const o = {};
    cols.forEach(function (c, i) {
      let v = r[i];
      if (v instanceof Date) v = v.toISOString();
      if (NUMERIC.indexOf(c) >= 0 && v !== "" && !isNaN(Number(v))) v = Number(v);
      o[c] = v;
    });
    rows.push(o);
  });
  return rows;
}

function cell(v) {
  if (v === null || v === undefined) return "";
  if (typeof v === "object") return JSON.stringify(v);
  return v;
}

function appendRow(tab, row) {
  const sh = sheetFor(tab), cols = SCHEMA[tab];
  const r = sh.getLastRow() + 1;
  const rng = sh.getRange(r, 1, 1, cols.length);
  rng.setNumberFormat("@");
  rng.setValues([cols.map(function (c) { return cell(row[c]); })]);
}

function findRow(sh, colIndex, key) {   // returns sheet row number or 0
  const last = sh.getLastRow();
  if (last < 2) return 0;
  const keys = sh.getRange(2, colIndex, last - 1, 1).getValues();
  for (let i = 0; i < keys.length; i++) if (String(keys[i][0]) === String(key)) return i + 2;
  return 0;
}

function updateRow(tab, keyField, key, updates) {
  const sh = sheetFor(tab), cols = SCHEMA[tab];
  const r = findRow(sh, cols.indexOf(keyField) + 1, key);
  if (!r) return false;
  Object.keys(updates).forEach(function (f) {
    const i = cols.indexOf(f);
    if (i >= 0) sh.getRange(r, i + 1).setNumberFormat("@").setValue(cell(updates[f]));
  });
  return true;
}

function deleteRow(tab, keyField, key) {
  const sh = sheetFor(tab), cols = SCHEMA[tab];
  const r = findRow(sh, cols.indexOf(keyField) + 1, key);
  if (!r) return false;
  sh.deleteRow(r);
  return true;
}

function nowIso() { return new Date().toISOString().replace(/\.\d+Z$/, "+00:00"); }
function shortId(prefix) { return prefix + Utilities.getUuid().replace(/-/g, "").slice(0, 8).toUpperCase(); }

function normalizePlate(text) {
  const s = String(text || "").replace(/[^A-Za-z0-9]/g, "").toUpperCase();
  const m = s.match(/^([A-Z]+)(\d+)$/);
  return m ? m[1] + " " + m[2] : s;
}

/* ---------- reads ---------- */
function listVehicles() { return readAll("Vehicles"); }
function listDetections() {
  return readAll("Detections").sort(function (a, b) { return String(b.timestamp).localeCompare(String(a.timestamp)); }).slice(0, 500);
}
function listViolations() {
  return readAll("Violations").sort(function (a, b) {
    return (b.date + " " + b.time).localeCompare(a.date + " " + a.time);
  });
}
function listCameras() {
  return readAll("Cameras").map(function (c) {
    const age = (Date.now() - new Date(String(c.last_seen)).getTime()) / 1000;
    c.status = (isFinite(age) && age < CAMERA_TIMEOUT) ? "Connected" : "Disconnected";
    return c;
  });
}

/* ---------- writes ---------- */
function registerVehicle(b) {
  const plate = normalizePlate(b.plate_number);
  if (!plate) return fail(422, "Plate number is required.");
  const all = readAll("Vehicles");
  if (all.some(function (v) { return normalizePlate(v.plate_number) === plate; }))
    return fail(409, "That plate is already registered.");
  let id = String(b.leanbot_id || "").trim();
  if (!id) {   // next LB-00N
    const top = all.reduce(function (m, v) { return Math.max(m, parseInt(String(v.leanbot_id).replace(/\D/g, ""), 10) || 0); }, 0);
    id = "LB-" + ("000" + (top + 1)).slice(-3);
  }
  const row = { leanbot_id: id, plate_number: plate, robot_name: String(b.robot_name || "").trim(),
    vehicle_type: b.vehicle_type || "Leanbot", status: b.status || "Active", last_location: "", last_detection: "" };
  appendRow("Vehicles", row);
  return out(row);
}

function unregisterVehicle(b) {
  // Only removes the registration. Past detections and violations stay on record.
  if (!deleteRow("Vehicles", "leanbot_id", b.id)) return fail(404, "Vehicle not found.");
  appendRow("AuditLog", { timestamp: nowIso(), action: "Unregistered", record_id: b.id, reviewer: "Admin", remarks: "" });
  return out({ ok: true });
}

function createViolation(b) {
  const n = nowIso();
  const row = { violation_id: shortId("VIO-"), plate_number: normalizePlate(b.plate_number),
    violation_type: b.violation_type || "", date: n.slice(0, 10), time: n.slice(11, 19), location: b.location || "",
    camera_id: b.camera_id || "", ai_confidence: b.ai_confidence === undefined ? "" : b.ai_confidence,
    evidence_url: b.evidence_url || "", review_status: "Pending", reviewer: "", remarks: "" };
  appendRow("Violations", row);
  return out(row);
}

function review(b, status) {
  const rec = readAll("Violations").filter(function (v) { return v.violation_id === b.id; })[0];
  if (!rec) return fail(404, "Violation not found.");
  if (rec.review_status !== "Pending") return fail(409, "Already " + rec.review_status + ".");
  const remarks = String(b.remarks || "");
  if (status === "Rejected" && !remarks.trim()) return fail(422, "A remark is required to reject.");
  const upd = { review_status: status, reviewer: b.reviewer || "Admin", remarks: remarks };
  updateRow("Violations", "violation_id", b.id, upd);
  appendRow("AuditLog", { timestamp: nowIso(), action: status, record_id: b.id, reviewer: upd.reviewer, remarks: remarks });
  return out(Object.assign({}, rec, upd));
}

/* ---------- camera program (AI bridge) ---------- */
function cameraHeartbeat(b) {
  if (!b.camera_id) return fail(422, "camera_id is required.");
  const upd = { last_seen: nowIso() };
  if (b.location) upd.location = b.location;
  if (b.stream_url) upd.stream_url = b.stream_url;
  if (!updateRow("Cameras", "camera_id", b.camera_id, upd))
    appendRow("Cameras", { camera_id: b.camera_id, location: b.location || "", stream_url: b.stream_url || "", last_seen: upd.last_seen });
  return out({ ok: true });
}

function ingestDetection(b) {
  const camera = b.camera_id || "CAM-001";
  const hasTrack = b.track_id !== null && b.track_id !== undefined && b.track_id !== "";
  if (hasTrack) {
    const cache = CacheService.getScriptCache(), k = "seen:" + camera + ":" + b.track_id;
    if (cache.get(k)) return out({ status: "duplicate" });
    cache.put(k, "1", DEDUPE_SECONDS);
  }
  const ts = b.timestamp || nowIso(), plate = normalizePlate(b.plate_number);
  const rnd = function (x) { return (x === null || x === undefined || x === "") ? "" : Math.round(Number(x) * 1000) / 1000; };
  const row = { detection_id: shortId("DET-"), timestamp: ts, camera_id: camera,
    leanbot_label: b.leanbot_label || "Leanbot", leanbot_confidence: rnd(b.leanbot_confidence), plate_number: plate,
    plate_confidence: rnd(b.plate_confidence), plate_text_source: b.plate_text_source || "none",
    track_id: hasTrack ? b.track_id : "", leanbot_box: b.leanbot_box || "", plate_box: b.plate_box || "" };
  appendRow("Detections", row);
  if (plate) {
    const veh = readAll("Vehicles").filter(function (v) { return normalizePlate(v.plate_number) === plate; })[0];
    if (veh) {
      const cam = readAll("Cameras").filter(function (c) { return c.camera_id === camera; })[0];
      updateRow("Vehicles", "leanbot_id", veh.leanbot_id, { last_detection: ts, last_location: cam ? cam.location : "" });
    }
  }
  return out({ status: "saved", detection_id: row.detection_id });
}";  // the camera program sends this. Same value goes in veritas-bridge/.env
const ADMIN_TOKEN = "your-string";                  // optional. If set, put the same value in admin.html (ADMIN_TOKEN)
const DEDUPE_SECONDS = 30;               // same tracked robot on same camera is saved once per this many seconds
const CAMERA_TIMEOUT = 90;               // seconds without a heartbeat -> "Disconnected"
// Old 3-REGISTER.html lets ANYONE register ANY plate with no login. Leave true until the Driver Portal
// is live, then set to false so plates can only be claimed through portal accounts (admin-verified).
const ALLOW_LEGACY_OPEN_REGISTRATION = true;
// ====================

const SCHEMA = {
  Vehicles: ["leanbot_id", "plate_number", "robot_name", "vehicle_type", "status", "last_location", "last_detection"],
  Detections: ["detection_id", "timestamp", "camera_id", "leanbot_label", "leanbot_confidence", "plate_number",
    "plate_confidence", "plate_text_source", "track_id", "leanbot_box", "plate_box"],
  Violations: ["violation_id", "plate_number", "violation_type", "date", "time", "location", "camera_id",
    "ai_confidence", "evidence_url", "review_status", "reviewer", "remarks"],
  Cameras: ["camera_id", "location", "stream_url", "last_seen"],
  AuditLog: ["timestamp", "action", "record_id", "reviewer", "remarks"],
  // ---- Driver Portal tabs (see Portal.gs). Nothing in doGet reads these, so ?path=all never exposes them. ----
  Users: ["user_id", "email", "mobile", "password_hash", "role", "status", "token_version", "first_name", "middle_name",
    "last_name", "birth_date", "address", "city", "province", "postal_code", "license_number", "license_expiry",
    "license_type", "email_verified", "mobile_verified", "pending_email", "pending_mobile", "created_at"],
  OwnerVehicles: ["link_id", "user_id", "leanbot_id", "plate_number", "vehicle_type", "make", "model", "year", "color",
    "or_number", "cr_number", "registration_expiry", "verification_status", "effective_from", "ended_at",
    "decided_by", "decided_at", "remarks", "created_at"],
  Payments: ["payment_id", "user_id", "violation_ids", "amount", "currency", "method", "provider", "provider_session",
    "checkout_url", "txn_ref", "user_ref", "payer_name", "status", "created_at", "paid_at", "verified_by",
    "verified_via", "remarks", "receipt_no"],
  Disputes: ["dispute_id", "violation_id", "user_id", "reason", "status", "created_at", "resolved_by", "resolved_at",
    "resolution_note"],
  Fines: ["violation_type", "amount"]
};
const NUMERIC = ["leanbot_confidence", "plate_confidence", "ai_confidence", "track_id"];

/* ---------- entry points ---------- */
function doGet(e) {
  try {
    const path = (e && e.parameter && e.parameter.path) || "health";
    switch (path) {
      case "health":     return out({ ok: true, storage: "sheets" });
      case "all":        return out({ vehicles: listVehicles(), detections: listDetections(),
                                      violations: listViolations(), cameras: listCameras() });
      case "vehicles":   return out(listVehicles());
      case "detections": return out(listDetections());
      case "violations": return out(listViolations());
      case "cameras":    return out(listCameras());
      case "ai_status":  return out(aiStatus_());                           // VERITAS AI (AI.gs)
      default:           return fail(404, "Unknown path: " + path);
    }
  } catch (err) { return fail(500, String(err && err.message || err)); }
}

function doPost(e) {
  let body;
  try { body = JSON.parse(e.postData.contents); } catch (err) { return fail(400, "Body must be JSON."); }
  if (typeof body.path === "string" && body.path.indexOf("portal/") === 0) return portalHandle(body);   // Driver Portal (Portal.gs)
  if (body.path === "chat" || body.path === "translate") return aiRoute_(body);   // VERITAS AI (AI.gs): read-only, before the write lock
  const lock = LockService.getScriptLock();
  try { lock.waitLock(15000); } catch (err) { return fail(503, "Busy, try again."); }
  try {
    switch (body.path) {
      case "vehicles":
        if (!ALLOW_LEGACY_OPEN_REGISTRATION) return fail(401, "Registration is locked. Use the Driver Portal.");
        return registerVehicle(body);                                    // open: the old 3-REGISTER.html uses this
      case "vehicles/delete":  requireAdmin(body); return unregisterVehicle(body);
      case "violations":       requireAdmin(body); return createViolation(body);
      case "violations/approve": requireAdmin(body); return review(body, "Confirmed");
      case "violations/reject":  requireAdmin(body); return review(body, "Rejected");
      case "ingest/camera":    requireIngest(body); return cameraHeartbeat(body);
      case "ingest/detection": requireIngest(body); return ingestDetection(body);
      default:                 return fail(404, "Unknown path: " + body.path);
    }
  } catch (err) {
    if (err && err.http) return fail(err.http, err.message);
    return fail(500, String(err && err.message || err));
  } finally { lock.releaseLock(); }
}

/** Run this once from the editor (select "setup" and press Run) to create the tabs and approve permissions. */
function setup() {
  Object.keys(SCHEMA).forEach(sheetFor);
  Logger.log("Tabs ready: " + Object.keys(SCHEMA).join(", "));
}

/* ---------- auth ---------- */
function httpError(code, msg) { const e = new Error(msg); e.http = code; return e; }
function requireAdmin(b) { if (ADMIN_TOKEN && b.token !== ADMIN_TOKEN) throw httpError(401, "Admin token required."); }
function requireIngest(b) {
  if (!INGEST_KEY) throw httpError(503, "INGEST_KEY is not set.");
  if (b.key !== INGEST_KEY) throw httpError(401, "Bad API key.");
}

/* ---------- output ---------- */
function out(obj) { return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON); }
function fail(status, msg) { return out({ error: msg, status: status }); }

/* ---------- sheet helpers ---------- */
function sheetFor(tab) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(tab);
  const cols = SCHEMA[tab];
  if (!sh) {
    sh = ss.insertSheet(tab);
    sh.appendRow(cols);
    sh.setFrozenRows(1);
    sh.getRange(1, 1, 1, cols.length).setFontWeight("bold");
    // Plain-text cells so Sheets never turns "2026-11-04" or "ABC 123" into something else.
    sh.getRange(2, 1, sh.getMaxRows() - 1, cols.length).setNumberFormat("@");
  }
  return sh;
}

function readAll(tab) {
  const cols = SCHEMA[tab], sh = sheetFor(tab), last = sh.getLastRow();
  if (last < 2) return [];
  const vals = sh.getRange(2, 1, last - 1, cols.length).getValues();
  const rows = [];
  vals.forEach(function (r) {
    if (r[0] === "" || r[0] === null) return;
    const o = {};
    cols.forEach(function (c, i) {
      let v = r[i];
      if (v instanceof Date) v = v.toISOString();
      if (NUMERIC.indexOf(c) >= 0 && v !== "" && !isNaN(Number(v))) v = Number(v);
      o[c] = v;
    });
    rows.push(o);
  });
  return rows;
}

function cell(v) {
  if (v === null || v === undefined) return "";
  if (typeof v === "object") return JSON.stringify(v);
  return v;
}

function appendRow(tab, row) {
  const sh = sheetFor(tab), cols = SCHEMA[tab];
  const r = sh.getLastRow() + 1;
  const rng = sh.getRange(r, 1, 1, cols.length);
  rng.setNumberFormat("@");
  rng.setValues([cols.map(function (c) { return cell(row[c]); })]);
}

function findRow(sh, colIndex, key) {   // returns sheet row number or 0
  const last = sh.getLastRow();
  if (last < 2) return 0;
  const keys = sh.getRange(2, colIndex, last - 1, 1).getValues();
  for (let i = 0; i < keys.length; i++) if (String(keys[i][0]) === String(key)) return i + 2;
  return 0;
}

function updateRow(tab, keyField, key, updates) {
  const sh = sheetFor(tab), cols = SCHEMA[tab];
  const r = findRow(sh, cols.indexOf(keyField) + 1, key);
  if (!r) return false;
  Object.keys(updates).forEach(function (f) {
    const i = cols.indexOf(f);
    if (i >= 0) sh.getRange(r, i + 1).setNumberFormat("@").setValue(cell(updates[f]));
  });
  return true;
}

function deleteRow(tab, keyField, key) {
  const sh = sheetFor(tab), cols = SCHEMA[tab];
  const r = findRow(sh, cols.indexOf(keyField) + 1, key);
  if (!r) return false;
  sh.deleteRow(r);
  return true;
}

function nowIso() { return new Date().toISOString().replace(/\.\d+Z$/, "+00:00"); }
function shortId(prefix) { return prefix + Utilities.getUuid().replace(/-/g, "").slice(0, 8).toUpperCase(); }

function normalizePlate(text) {
  const s = String(text || "").replace(/[^A-Za-z0-9]/g, "").toUpperCase();
  const m = s.match(/^([A-Z]+)(\d+)$/);
  return m ? m[1] + " " + m[2] : s;
}

/* ---------- reads ---------- */
function listVehicles() { return readAll("Vehicles"); }
function listDetections() {
  return readAll("Detections").sort(function (a, b) { return String(b.timestamp).localeCompare(String(a.timestamp)); }).slice(0, 500);
}
function listViolations() {
  return readAll("Violations").sort(function (a, b) {
    return (b.date + " " + b.time).localeCompare(a.date + " " + a.time);
  });
}
function listCameras() {
  return readAll("Cameras").map(function (c) {
    const age = (Date.now() - new Date(String(c.last_seen)).getTime()) / 1000;
    c.status = (isFinite(age) && age < CAMERA_TIMEOUT) ? "Connected" : "Disconnected";
    return c;
  });
}

/* ---------- writes ---------- */
function registerVehicle(b) {
  const plate = normalizePlate(b.plate_number);
  if (!plate) return fail(422, "Plate number is required.");
  const all = readAll("Vehicles");
  if (all.some(function (v) { return normalizePlate(v.plate_number) === plate; }))
    return fail(409, "That plate is already registered.");
  let id = String(b.leanbot_id || "").trim();
  if (!id) {   // next LB-00N
    const top = all.reduce(function (m, v) { return Math.max(m, parseInt(String(v.leanbot_id).replace(/\D/g, ""), 10) || 0); }, 0);
    id = "LB-" + ("000" + (top + 1)).slice(-3);
  }
  const row = { leanbot_id: id, plate_number: plate, robot_name: String(b.robot_name || "").trim(),
    vehicle_type: b.vehicle_type || "Leanbot", status: b.status || "Active", last_location: "", last_detection: "" };
  appendRow("Vehicles", row);
  return out(row);
}

function unregisterVehicle(b) {
  // Only removes the registration. Past detections and violations stay on record.
  if (!deleteRow("Vehicles", "leanbot_id", b.id)) return fail(404, "Vehicle not found.");
  appendRow("AuditLog", { timestamp: nowIso(), action: "Unregistered", record_id: b.id, reviewer: "Admin", remarks: "" });
  return out({ ok: true });
}

function createViolation(b) {
  const n = nowIso();
  const row = { violation_id: shortId("VIO-"), plate_number: normalizePlate(b.plate_number),
    violation_type: b.violation_type || "", date: n.slice(0, 10), time: n.slice(11, 19), location: b.location || "",
    camera_id: b.camera_id || "", ai_confidence: b.ai_confidence === undefined ? "" : b.ai_confidence,
    evidence_url: b.evidence_url || "", review_status: "Pending", reviewer: "", remarks: "" };
  appendRow("Violations", row);
  return out(row);
}

function review(b, status) {
  const rec = readAll("Violations").filter(function (v) { return v.violation_id === b.id; })[0];
  if (!rec) return fail(404, "Violation not found.");
  if (rec.review_status !== "Pending") return fail(409, "Already " + rec.review_status + ".");
  const remarks = String(b.remarks || "");
  if (status === "Rejected" && !remarks.trim()) return fail(422, "A remark is required to reject.");
  const upd = { review_status: status, reviewer: b.reviewer || "Admin", remarks: remarks };
  updateRow("Violations", "violation_id", b.id, upd);
  appendRow("AuditLog", { timestamp: nowIso(), action: status, record_id: b.id, reviewer: upd.reviewer, remarks: remarks });
  return out(Object.assign({}, rec, upd));
}

/* ---------- camera program (AI bridge) ---------- */
function cameraHeartbeat(b) {
  if (!b.camera_id) return fail(422, "camera_id is required.");
  const upd = { last_seen: nowIso() };
  if (b.location) upd.location = b.location;
  if (b.stream_url) upd.stream_url = b.stream_url;
  if (!updateRow("Cameras", "camera_id", b.camera_id, upd))
    appendRow("Cameras", { camera_id: b.camera_id, location: b.location || "", stream_url: b.stream_url || "", last_seen: upd.last_seen });
  return out({ ok: true });
}

function ingestDetection(b) {
  const camera = b.camera_id || "CAM-001";
  const hasTrack = b.track_id !== null && b.track_id !== undefined && b.track_id !== "";
  if (hasTrack) {
    const cache = CacheService.getScriptCache(), k = "seen:" + camera + ":" + b.track_id;
    if (cache.get(k)) return out({ status: "duplicate" });
    cache.put(k, "1", DEDUPE_SECONDS);
  }
  const ts = b.timestamp || nowIso(), plate = normalizePlate(b.plate_number);
  const rnd = function (x) { return (x === null || x === undefined || x === "") ? "" : Math.round(Number(x) * 1000) / 1000; };
  const row = { detection_id: shortId("DET-"), timestamp: ts, camera_id: camera,
    leanbot_label: b.leanbot_label || "Leanbot", leanbot_confidence: rnd(b.leanbot_confidence), plate_number: plate,
    plate_confidence: rnd(b.plate_confidence), plate_text_source: b.plate_text_source || "none",
    track_id: hasTrack ? b.track_id : "", leanbot_box: b.leanbot_box || "", plate_box: b.plate_box || "" };
  appendRow("Detections", row);
  if (plate) {
    const veh = readAll("Vehicles").filter(function (v) { return normalizePlate(v.plate_number) === plate; })[0];
    if (veh) {
      const cam = readAll("Cameras").filter(function (c) { return c.camera_id === camera; })[0];
      updateRow("Vehicles", "leanbot_id", veh.leanbot_id, { last_detection: ts, last_location: cam ? cam.location : "" });
    }
  }
  return out({ status: "saved", detection_id: row.detection_id });
}