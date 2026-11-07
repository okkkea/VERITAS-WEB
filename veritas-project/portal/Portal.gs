/**
 * VERITAS Driver Portal backend. Add this file to the SAME Apps Script project as Code.gs
 * (Extensions > Apps Script > "+" > Script > name it Portal). It reuses Code.gs's sheet helpers
 * (readAll, appendRow, updateRow, deleteRow, normalizePlate, nowIso, out, fail) and the same Google Sheet.
 *
 * HOW IT FITS
 *   Camera bridge -> Code.gs ingest -> Detections / Vehicles          (UNCHANGED)
 *   Admin creates + approves a violation -> Violations tab            (UNCHANGED)
 *   Driver Portal reads the SAME Violations + Vehicles tabs and joins them to an owner through the new
 *   OwnerVehicles tab. There is no second violation table. A violation is shown to a driver only when
 *     1. an administrator confirmed it (review_status = Confirmed), AND
 *     2. its plate is in the Vehicles registry, AND
 *     3. that plate is linked to exactly one ADMIN-VERIFIED owner, AND
 *     4. it happened inside that owner's ownership window (effective_from .. ended_at).
 *   Anything else (unread plate, unregistered plate, unverified claim) stays in the admin's system.
 *
 * ALL portal calls are POSTs to the same /exec URL with  {"path":"portal/...", "token":"..."}.
 * Secrets live in Script Properties (Project Settings), never in this file. Run portalSetup() once.
 */

/* ===== PORTAL SETTINGS (not secret) ===== */
const PORTAL = {
  SESSION_HOURS: 8,          // login lasts this long
  OTP_MINUTES: 10,           // verification / reset codes expire after this
  OTP_MAX_TRIES: 5,          // wrong guesses allowed per code
  OTP_RESEND_SECONDS: 60,    // minimum gap between codes
  LOGIN_MAX_FAILS: 5,        // wrong passwords before a temporary lock
  LOCK_MINUTES: 15,
  PW_ITERATIONS: 1000,       // PBKDF2 rounds. Apps Script is slow; run portalBenchmarkHash() and raise it if you can.
  PENDING_HOLD_HOURS: 24,    // an unpaid online checkout stops blocking a new payment after this long
  RECENT_DAYS: 30,
  MAIL_PER_HOUR: 40,         // global cap on codes sent per hour so signup spam cannot burn the daily email quota
  CURRENCY: "PHP",
  METHODS: { gcash: ["gcash"], maya: ["paymaya"], online_banking: ["dob", "dob_ubp"] }   // -> PayMongo payment_method_types
};
/* ======================================== */

/* =====================================================================================
 *  Entry point (called from doPost in Code.gs for every path that starts with "portal/")
 * ===================================================================================== */
function portalHandle(b) {
  try {
    const name = String(b.path).slice(7);
    const r = Object.prototype.hasOwnProperty.call(PORTAL_ROUTES, name) ? PORTAL_ROUTES[name] : null;
    if (!r) return fail(404, "Unknown portal path.");
    const user = r.auth ? authUser(b.token, r.auth === "admin") : null;
    const res = r.write ? pLock(function () { return r.fn(b, user); }) : r.fn(b, user);
    return out(res);
  } catch (err) {
    if (err && err.http) return out({ error: err.message, status: err.http, code: err.code || undefined, field: err.field || undefined });
    Logger.log("portal error: " + (err && err.stack || err));
    return fail(500, "Something went wrong. Please try again.");   // never leak internals to the browser
  }
}

function pErr(code, msg, tag, field) { const e = new Error(msg); e.http = code; e.code = tag; e.field = field; return e; }   // field = which form input is wrong (lets the page jump to it)
function pLock(fn) {
  const lock = LockService.getScriptLock();
  try { lock.waitLock(15000); } catch (e) { throw pErr(503, "The system is busy. Please try again."); }
  try { return fn(); } finally { lock.releaseLock(); }
}

/* ---------- secrets, hashing, tokens ---------- */
function pProp(name) { return PropertiesService.getScriptProperties().getProperty(name) || ""; }
function pSecret() {
  const s = pProp("PORTAL_SECRET");
  if (!s) throw pErr(503, "The portal is not set up yet. The administrator must run portalSetup().");
  return s;
}
function pHex(bytes) { return bytes.map(function (x) { return ("0" + (x & 0xFF).toString(16)).slice(-2); }).join(""); }
function pBytes(str) { return Utilities.base64Decode(Utilities.base64Encode(str)); }   // UTF-8 bytes
function pHmac(key, msg) { return pHex(Utilities.computeHmacSha256Signature(msg, key)); }
function pEq(a, b) {                                                                   // constant-time-ish compare
  a = String(a); b = String(b);
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
function pRandHex(n) { let s = ""; while (s.length < n) s += Utilities.getUuid().replace(/-/g, ""); return s.slice(0, n); }
function pId(prefix) { return prefix + pRandHex(10).toUpperCase(); }
function pDigits(n) { const h = pRandHex(n * 2); let s = ""; for (let i = 0; i < n; i++) s += String(parseInt(h.substr(i * 2, 2), 16) % 10); return s; }

/** PBKDF2-HMAC-SHA256 (one 32-byte block) then HMAC'd with a server-only pepper, so a copy of the sheet alone cannot be cracked. */
function pHashPassword(pw, saltHex, iters) {
  const P = pBytes(pw), salt = Utilities.base64Decode(Utilities.base64Encode(saltHex));
  let u = Utilities.computeHmacSha256Signature(salt.concat([0, 0, 0, 1]), P), t = u.slice();
  for (let i = 1; i < iters; i++) {
    u = Utilities.computeHmacSha256Signature(u, P);
    for (let j = 0; j < t.length; j++) t[j] = t[j] ^ u[j];
  }
  return pHmac(pSecret(), "pw." + pHex(t));
}
function pMakeHash(pw) {
  const salt = pRandHex(32), it = PORTAL.PW_ITERATIONS;
  return "p1$" + it + "$" + salt + "$" + pHashPassword(pw, salt, it);
}
function pCheckPassword(pw, stored) {
  const p = String(stored || "").split("$");
  if (p.length !== 4 || p[0] !== "p1") { pHashPassword(String(pw), "0".repeat(32), PORTAL.PW_ITERATIONS); return false; }   // keep timing similar
  return pEq(pHashPassword(String(pw), p[2], Number(p[1])), p[3]);
}

function pSign(user) {
  const payload = { u: user.user_id, e: Date.now() + PORTAL.SESSION_HOURS * 3600000, v: Number(user.token_version || 0) };
  const body = Utilities.base64EncodeWebSafe(JSON.stringify(payload));
  return body + "." + pHmac(pSecret(), "tok." + body);
}
/** Returns the CURRENT user row for a valid token. Role and status are always re-read from the sheet, never trusted from the token. */
function authUser(token, needAdmin) {
  const bad = function () { return pErr(401, "Please log in again.", "auth"); };
  const parts = String(token || "").split(".");
  if (parts.length !== 2) throw bad();
  if (!pEq(pHmac(pSecret(), "tok." + parts[0]), parts[1])) throw bad();
  let p;
  try { p = JSON.parse(Utilities.newBlob(Utilities.base64DecodeWebSafe(parts[0])).getDataAsString()); } catch (e) { throw bad(); }
  if (!p || !p.u || !(p.e > Date.now())) throw bad();
  const u = pUserById(p.u);
  if (!u || u.status !== "Active" || Number(u.token_version || 0) !== Number(p.v)) throw bad();
  if (needAdmin && u.role !== "admin") throw pErr(403, "Administrator access required.", "forbidden");
  return u;
}

/* ---------- small validators ---------- */
function pStr(v, max) { return String(v === undefined || v === null ? "" : v).replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max || 200); }
function pEmail(v) {
  const e = pStr(v, 120).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e)) throw pErr(422, "Enter a valid email address.", undefined, "email");
  return e;
}
function pMobile(v) {
  let s = String(v || "").replace(/[\s\-().]/g, "");
  if (/^09\d{9}$/.test(s)) s = "+63" + s.slice(1);
  else if (/^639\d{9}$/.test(s)) s = "+" + s;
  else if (/^9\d{9}$/.test(s)) s = "+63" + s;
  if (!/^\+\d{8,15}$/.test(s)) throw pErr(422, "Enter a valid mobile number, for example 0917 123 4567.", undefined, "mobile");
  return s;
}
function pDate(v, label, field) {
  const s = pStr(v, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || isNaN(Date.parse(s + "T00:00:00Z"))) throw pErr(422, label + " must be a valid date (YYYY-MM-DD).", undefined, field);
  return s;
}
function pPassword(pw, email) {
  pw = String(pw || "");
  if (pw.length < 8 || pw.length > 100) throw pErr(422, "Password must be 8 to 100 characters.", undefined, "password");
  if (!/[A-Za-z]/.test(pw) || !/\d/.test(pw)) throw pErr(422, "Password needs at least one letter and one number.", undefined, "password");
  if (email && pw.toLowerCase() === String(email).toLowerCase()) throw pErr(422, "Password cannot be your email address.", undefined, "password");
}
function pPlate(v) {
  const k = normalizePlate(v);
  if (!/^[A-Z0-9 ]{4,10}$/.test(k) || k.replace(/ /g, "").length < 4) throw pErr(422, "Enter a valid plate number, for example PXR 2418.", undefined, "plate_number");
  return k;
}
function pNeed(b, fields) {
  fields.forEach(function (f) { if (!pStr(b[f])) throw pErr(422, "Please fill in: " + f.replace(/_/g, " ") + ".", undefined, f); });
}

/* ---------- row lookups ---------- */
function pUsers() { return readAll("Users"); }
function pUserById(id) { return pUsers().filter(function (u) { return u.user_id === id; })[0] || null; }
function pUserByEmail(e) { return pUsers().filter(function (u) { return u.email === e && u.status !== "Deleted"; })[0] || null; }
function pAudit(action, id, who, remarks) {
  appendRow("AuditLog", { timestamp: nowIso(), action: "Portal: " + action, record_id: id, reviewer: who || "", remarks: remarks || "" });
}
function pMask(s, keep) { s = String(s || ""); return s ? "\u2022".repeat(Math.max(0, s.length - keep)) + s.slice(-keep) : ""; }
function pName(u) { return [u.first_name, u.middle_name, u.last_name].filter(Boolean).join(" "); }
function pVerified(u) { return u.email_verified === "yes" || u.mobile_verified === "yes"; }

function pPublicUser(u) {
  return { user_id: u.user_id, email: u.email, mobile: u.mobile, role: u.role, first_name: u.first_name, middle_name: u.middle_name,
    last_name: u.last_name, full_name: pName(u), birth_date: u.birth_date, address: u.address, city: u.city, province: u.province,
    postal_code: u.postal_code, license_masked: pMask(u.license_number, 3), license_expiry: u.license_expiry, license_type: u.license_type,
    email_verified: u.email_verified === "yes", mobile_verified: u.mobile_verified === "yes", pending_email: u.pending_email || "",
    pending_mobile: u.pending_mobile || "", member_since: u.created_at };
}

/* ---------- one-time codes (CacheService, auto-expiring) ---------- */
function pOtpKey(purpose, uid, channel) { return "otp:" + purpose + ":" + uid + ":" + channel; }
function pSmsConfigured() { return !!pProp("SEMAPHORE_API_KEY"); }
function pSendOtp(user, channel, purpose, target) {
  const cache = CacheService.getScriptCache(), key = pOtpKey(purpose, user.user_id, channel);
  if (cache.get("otpc:" + key)) throw pErr(429, "Please wait a minute before asking for another code.");
  const used = Number(cache.get("mailbudget") || 0);
  if (used >= PORTAL.MAIL_PER_HOUR) throw pErr(429, "Too many codes were requested. Please try again later.");
  cache.put("mailbudget", String(used + 1), 3600);
  const code = pDigits(6);
  cache.put(key, pHmac(pSecret(), "otp." + code + "." + key), PORTAL.OTP_MINUTES * 60);
  cache.put("otpc:" + key, "1", PORTAL.OTP_RESEND_SECONDS);
  cache.remove("otpf:" + key);
  const why = purpose === "reset" ? "reset your password" : "verify your account";
  const msg = "Your VERITAS code to " + why + " is " + code + ". It expires in " + PORTAL.OTP_MINUTES + " minutes. If you did not ask for this, ignore this message.";
  try {
    if (channel === "email") MailApp.sendEmail({ to: target, subject: "VERITAS verification code", body: msg, name: "VERITAS Traffic Management" });
    else {
      if (!pSmsConfigured()) throw new Error("sms not configured");
      const r = UrlFetchApp.fetch("https://api.semaphore.co/api/v4/messages", { method: "post", muteHttpExceptions: true,
        payload: { apikey: pProp("SEMAPHORE_API_KEY"), number: target, message: msg, sendername: pProp("SEMAPHORE_SENDER") || "VERITAS" } });
      if (r.getResponseCode() >= 300) throw new Error("sms provider " + r.getResponseCode());
    }
  } catch (e) {
    cache.remove(key); cache.remove("otpc:" + key);
    Logger.log("otp send failed: " + e);
    throw pErr(502, "We could not send the code. Please try again shortly.");
  }
}
function pCheckOtp(purpose, uid, channel, code) {
  const cache = CacheService.getScriptCache(), key = pOtpKey(purpose, uid, channel), fk = "otpf:" + key;
  const stored = cache.get(key), tries = Number(cache.get(fk) || 0);
  if (!stored || tries >= PORTAL.OTP_MAX_TRIES) throw pErr(400, "That code has expired. Request a new one.", "otp_expired");
  if (!pEq(stored, pHmac(pSecret(), "otp." + String(code || "").trim() + "." + key))) {
    cache.put(fk, String(tries + 1), PORTAL.OTP_MINUTES * 60);
    throw pErr(400, "That code is not correct.", "otp_wrong");
  }
  cache.remove(key); cache.remove(fk);
}

/* =====================================================================================
 *  Setup helpers (run from the Apps Script editor, not from the web)
 * ===================================================================================== */
/** Run once: creates the tabs, generates the signing secret, and installs the payment-reconcile trigger. */
function portalSetup() {
  Object.keys(SCHEMA).forEach(sheetFor);
  const props = PropertiesService.getScriptProperties();
  if (!props.getProperty("PORTAL_SECRET")) props.setProperty("PORTAL_SECRET", pRandHex(64));
  const has = ScriptApp.getProjectTriggers().some(function (t) { return t.getHandlerFunction() === "portalReconcile"; });
  if (!has) ScriptApp.newTrigger("portalReconcile").timeBased().everyMinutes(10).create();
  Logger.log("Portal ready. Next: sign up on the portal, then make yourself the first administrator: add Script property ADMIN_SETUP_CODE and open portal-admin.html (or add ADMIN_EMAIL and run portalMakeAdmin).");
}
/** Run in the editor to see how long one password hash takes, then tune PORTAL.PW_ITERATIONS (aim for under ~1.5 s). */
function portalBenchmarkHash() {
  const t = Date.now(); pHashPassword("benchmark1", pRandHex(32), PORTAL.PW_ITERATIONS);
  Logger.log(PORTAL.PW_ITERATIONS + " iterations took " + (Date.now() - t) + " ms");
}

/* =====================================================================================
 *  Public routes
 * ===================================================================================== */
function rConfig() {
  return { sms: pSmsConfigured(), gateway: !!pProp("PAYMONGO_SECRET_KEY") && !!pProp("PORTAL_BASE_URL"),
    methods: ["gcash", "maya", "online_banking"], currency: PORTAL.CURRENCY };
}

function rSignup(b) {
  pNeed(b, ["email", "mobile", "password", "first_name", "last_name", "birth_date", "address", "city", "province",
    "license_number", "license_expiry", "plate_number", "make", "model", "or_number", "cr_number"]);
  const email = pEmail(b.email), mobile = pMobile(b.mobile);
  pPassword(b.password, email);
  const birth = pDate(b.birth_date, "Date of birth", "birth_date"), lexp = pDate(b.license_expiry, "License expiry date", "license_expiry");
  const age = (Date.now() - Date.parse(birth + "T00:00:00Z")) / 31557600000;
  if (age < 16 || age > 110) throw pErr(422, "Check the date of birth. Drivers must be at least 16.", undefined, "birth_date");
  const lic = pStr(b.license_number, 30).toUpperCase();
  if (!/^[A-Z0-9\- ]{5,30}$/.test(lic)) throw pErr(422, "Enter a valid driver's license number (letters, numbers, dashes and spaces only, 5 to 30 characters).", undefined, "license_number");
  const veh = pVehicleFields(b);
  pAssertClaimable(null, veh.plate_number);                         // fail before anything is written
  const all = pUsers();
  if (all.some(function (u) { return u.email === email && u.status !== "Deleted"; })) throw pErr(409, "That email is already registered. If you already started signing up, log in, or request a new verification code from the log-in page.", undefined, "email");
  if (all.some(function (u) { return u.mobile === mobile && u.status !== "Deleted"; })) throw pErr(409, "That mobile number is already registered.", undefined, "mobile");
  const user = { user_id: pId("USR-"), email: email, mobile: mobile, password_hash: pMakeHash(String(b.password)), role: "user", status: "Active",
    token_version: 0, first_name: pStr(b.first_name, 60), middle_name: pStr(b.middle_name, 60), last_name: pStr(b.last_name, 60),
    birth_date: birth, address: pStr(b.address, 160), city: pStr(b.city, 80), province: pStr(b.province, 80), postal_code: pStr(b.postal_code, 12),
    license_number: lic, license_expiry: lexp, license_type: ["Student", "Non-Professional", "Professional"].indexOf(b.license_type) >= 0 ? b.license_type : "Non-Professional",
    email_verified: "", mobile_verified: "", pending_email: "", pending_mobile: "", created_at: nowIso() };
  appendRow("Users", user);
  const link = pClaimVehicle(user, veh);
  let emailSent = true;
  try { pSendOtp(user, "email", "verify", email); } catch (e) { emailSent = false; }   // account exists; the screen offers "Resend code"
  let smsSent = false;
  if (pSmsConfigured()) { try { pSendOtp(user, "sms", "verify", mobile); smsSent = true; } catch (e) { /* email code is enough */ } }
  return { ok: true, email: email, email_sent: emailSent, sms_sent: smsSent, plate_number: link.plate_number };
}

function rVerify(b) {
  const email = pEmail(b.email), channel = b.channel === "sms" ? "sms" : "email";
  const u = pUserByEmail(email);
  if (!u || u.status !== "Active") throw pErr(400, "That code is not correct.", "otp_wrong");   // same answer as a wrong code
  pCheckOtp("verify", u.user_id, channel, b.code);
  updateRow("Users", "user_id", u.user_id, channel === "sms" ? { mobile_verified: "yes" } : { email_verified: "yes" });
  return { ok: true, verified: channel === "sms" ? "mobile" : "email" };
}

function rResend(b) {
  const generic = { ok: true };
  let email; try { email = pEmail(b.email); } catch (e) { return generic; }
  const u = pUserByEmail(email);
  if (!u || u.status !== "Active") return generic;                 // never reveal whether an account exists
  const channel = b.channel === "sms" && pSmsConfigured() ? "sms" : "email";
  if (channel === "email" ? u.email_verified === "yes" : u.mobile_verified === "yes") return generic;
  pSendOtp(u, channel, "verify", channel === "sms" ? u.mobile : u.email);
  return generic;
}

function rLogin(b) {
  const email = String(b.email || "").trim().toLowerCase(), cache = CacheService.getScriptCache(), lk = "lf:" + email;
  if (Number(cache.get(lk) || 0) >= PORTAL.LOGIN_MAX_FAILS)
    throw pErr(429, "Too many attempts. Try again in " + PORTAL.LOCK_MINUTES + " minutes, or reset your password.", "locked");
  const u = pUserByEmail(email);
  const ok = u ? pCheckPassword(b.password, u.password_hash) : (pCheckPassword(b.password, ""), false);
  if (!u || !ok || u.status !== "Active") {
    cache.put(lk, String(Number(cache.get(lk) || 0) + 1), PORTAL.LOCK_MINUTES * 60);
    throw pErr(401, "Incorrect email or password.", "badlogin");
  }
  cache.remove(lk);
  if (!pVerified(u)) throw pErr(403, "Please verify your email or mobile number first.", "unverified");
  return { ok: true, token: pSign(u), user: pPublicUser(u) };
}

function rForgot(b) {
  const generic = { ok: true };                                     // identical answer whether or not the account exists
  let email; try { email = pEmail(b.email); } catch (e) { return generic; }
  const u = pUserByEmail(email);
  if (u && u.status === "Active") { try { pSendOtp(u, "email", "reset", u.email); } catch (e) { /* swallow: do not reveal */ } }
  return generic;
}

function rReset(b) {
  const email = pEmail(b.email), u = pUserByEmail(email);
  if (!u || u.status !== "Active") throw pErr(400, "That code is not correct.", "otp_wrong");
  pPassword(b.new_password, email);
  pCheckOtp("reset", u.user_id, "email", b.code);
  updateRow("Users", "user_id", u.user_id, { password_hash: pMakeHash(String(b.new_password)), token_version: Number(u.token_version || 0) + 1,
    email_verified: "yes" });                                       // proving the mailbox also verifies it
  CacheService.getScriptCache().remove("lf:" + email);
  return { ok: true };
}

/* =====================================================================================
 *  Account (signed-in user)
 * ===================================================================================== */
function rMe(b, u) { return { user: pPublicUser(u), admin_setup: u.role !== "admin" && pAdminSetupOpen() }; }

function rProfileUpdate(b, u) {
  const upd = {}, notes = [];
  ["address", "city", "province", "postal_code"].forEach(function (f) { if (b[f] !== undefined) upd[f] = pStr(b[f], f === "address" ? 160 : 80); });
  if (upd.address === "") throw pErr(422, "Address cannot be empty.");
  if (b.mobile !== undefined && pStr(b.mobile)) {
    const m = pMobile(b.mobile);
    if (m !== u.mobile) {
      if (pUsers().some(function (x) { return x.mobile === m && x.user_id !== u.user_id && x.status !== "Deleted"; })) throw pErr(409, "That mobile number is already registered.", undefined, "mobile");
      if (pSmsConfigured()) { upd.pending_mobile = m; pSendOtp(u, "sms", "contact", m); notes.push("sms"); }
      else { upd.mobile = m; upd.mobile_verified = ""; notes.push("mobile_unverified"); }   // no SMS provider: save it, but mark it unverified (email stays the verified channel)
    }
  }
  if (b.email !== undefined && pStr(b.email)) {
    const e = pEmail(b.email);
    if (e !== u.email) {
      if (pUsers().some(function (x) { return x.email === e && x.user_id !== u.user_id && x.status !== "Deleted"; })) throw pErr(409, "That email is already registered.");
      upd.pending_email = e;
      pSendOtp(u, "email", "contact", e); notes.push("email");
    }
  }
  if (Object.keys(upd).length) updateRow("Users", "user_id", u.user_id, upd);
  return { ok: true, codes_sent: notes, user: pPublicUser(pUserById(u.user_id)) };
}

/** Confirms a changed email/mobile with the code sent to the NEW address; the old one stays active until then. */
function rContactVerify(b, u) {
  const channel = b.channel === "sms" ? "sms" : "email", target = channel === "sms" ? u.pending_mobile : u.pending_email;
  if (!target) throw pErr(400, "There is nothing to verify.");
  pCheckOtp("contact", u.user_id, channel, b.code);
  updateRow("Users", "user_id", u.user_id, channel === "sms" ? { mobile: target, pending_mobile: "", mobile_verified: "yes" } : { email: target, pending_email: "", email_verified: "yes" });
  return { ok: true, user: pPublicUser(pUserById(u.user_id)) };
}

/** Lets a signed-in user who verified one channel verify the other (e.g. add mobile verification later). */
function rVerifyLater(b, u) {
  const channel = b.channel === "sms" ? "sms" : "email";
  if (channel === "sms" && !pSmsConfigured()) throw pErr(400, "Mobile verification is not available yet.");
  if (b.code) { pCheckOtp("verify", u.user_id, channel, b.code); updateRow("Users", "user_id", u.user_id, channel === "sms" ? { mobile_verified: "yes" } : { email_verified: "yes" }); return { ok: true, user: pPublicUser(pUserById(u.user_id)) }; }
  pSendOtp(u, channel, "verify", channel === "sms" ? u.mobile : u.email);
  return { ok: true, sent: true };
}

function rPasswordChange(b, u) {
  if (!pCheckPassword(b.current_password, u.password_hash)) throw pErr(403, "Your current password is not correct.", "badpw");
  pPassword(b.new_password, u.email);
  const nv = Number(u.token_version || 0) + 1;
  updateRow("Users", "user_id", u.user_id, { password_hash: pMakeHash(String(b.new_password)), token_version: nv });
  return { ok: true, token: pSign(Object.assign({}, u, { token_version: nv })) };    // other sessions are now invalid
}

function rLogoutAll(b, u) {
  updateRow("Users", "user_id", u.user_id, { token_version: Number(u.token_version || 0) + 1 });
  return { ok: true };
}

function rAccountClose(b, u) {
  if (!pCheckPassword(b.password, u.password_hash)) throw pErr(403, "Your password is not correct.", "badpw");
  const snap = pSnapshot(u.user_id);
  const owing = snap.violations.filter(function (v) { return v.status === "Unpaid" || v.status === "Pending Payment" || v.status === "Disputed"; });
  if (owing.length) throw pErr(409, "You still have " + owing.length + " open penalty record(s). Settle or resolve them before closing your account.");
  const now = nowIso();
  snap.links.forEach(function (l) { if (!l.ended_at) updateRow("OwnerVehicles", "link_id", l.link_id, { ended_at: now }); });
  updateRow("Users", "user_id", u.user_id, { status: "Closed", license_number: "", birth_date: "", address: "", token_version: Number(u.token_version || 0) + 1,
    email: "closed+" + u.user_id.toLowerCase() + "@closed.invalid", mobile: "closed-" + u.user_id, pending_email: "", pending_mobile: "" });
  pAudit("Account closed", u.user_id, u.user_id, "License and address erased; payment records retained.");
  return { ok: true };
}

/* =====================================================================================
 *  Vehicles
 * ===================================================================================== */
function pVehicleFields(b) {
  const year = pStr(b.year, 4);
  if (year && (!/^\d{4}$/.test(year) || Number(year) < 1950 || Number(year) > new Date().getFullYear() + 1)) throw pErr(422, "Enter a valid model year.", undefined, "year");
  const rexp = pStr(b.registration_expiry, 10);
  return { plate_number: pPlate(b.plate_number), vehicle_type: pStr(b.vehicle_type, 30) || "Car", make: pStr(b.make, 40), model: pStr(b.model, 40), year: year,
    color: pStr(b.color, 30), or_number: pStr(b.or_number, 30).toUpperCase(), cr_number: pStr(b.cr_number, 30).toUpperCase(),
    registration_expiry: rexp ? pDate(rexp, "Registration expiry", "registration_expiry") : "" };
}

function pAssertClaimable(userId, plate) {
  const links = readAll("OwnerVehicles").filter(function (l) { return normalizePlate(l.plate_number) === plate; });
  if (userId && links.some(function (l) { return l.user_id === userId && !l.ended_at && l.verification_status !== "Rejected"; })) throw pErr(409, "You already registered that plate.", undefined, "plate_number");
  if (links.some(function (l) { return l.verification_status === "Verified" && !l.ended_at; }))
    throw pErr(409, "That plate is already registered to another verified account. If it is your vehicle, contact the administrator.", undefined, "plate_number");
}
/** Removes the "Pending Verification" registry row a claim created, but only if nobody else is still claiming that plate. */
function pDropPlaceholder(plate, exceptLinkId) {
  const reg = readAll("Vehicles").filter(function (v) { return normalizePlate(v.plate_number) === plate; })[0];
  const others = readAll("OwnerVehicles").some(function (x) { return x.link_id !== exceptLinkId && normalizePlate(x.plate_number) === plate && x.verification_status !== "Rejected" && !x.ended_at; });
  if (reg && reg.status === "Pending Verification" && !others) deleteRow("Vehicles", "leanbot_id", reg.leanbot_id);
}
function pEnsureRegistry(plate, f, status) {
  let reg = readAll("Vehicles").filter(function (v) { return normalizePlate(v.plate_number) === plate; })[0];
  if (!reg) {
    const top = readAll("Vehicles").reduce(function (m, v) { return Math.max(m, parseInt(String(v.leanbot_id).replace(/\D/g, ""), 10) || 0); }, 0);
    reg = { leanbot_id: "LB-" + ("000" + (top + 1)).slice(-3), plate_number: plate, robot_name: ((f.make || "") + " " + (f.model || "")).trim(),
      vehicle_type: f.vehicle_type || "Car", status: status, last_location: "", last_detection: "" };
    appendRow("Vehicles", reg);
  }
  return reg;
}
/** Creates a PENDING ownership claim. It never makes the plate a verified owner by itself. */
function pClaimVehicle(user, f) {
  const plate = f.plate_number;
  pAssertClaimable(user.user_id, plate);
  const reg = pEnsureRegistry(plate, f, "Pending Verification");   // the central registry the camera system checks, flagged until verified
  const link = { link_id: pId("OWN-"), user_id: user.user_id, leanbot_id: reg.leanbot_id, plate_number: plate, vehicle_type: f.vehicle_type, make: f.make,
    model: f.model, year: f.year, color: f.color, or_number: f.or_number, cr_number: f.cr_number, registration_expiry: f.registration_expiry,
    verification_status: "Pending", effective_from: nowIso(), ended_at: "", decided_by: "", decided_at: "", remarks: "", created_at: nowIso() };
  appendRow("OwnerVehicles", link);
  return link;
}

function pVehicleView(l, reg, vios) {
  const mine = vios.filter(function (v) { return normalizePlate(v.plate_number) === normalizePlate(l.plate_number); });
  return { link_id: l.link_id, plate_number: l.plate_number, vehicle_type: l.vehicle_type, make: l.make, model: l.model, year: l.year, color: l.color,
    or_number_masked: pMask(l.or_number, 3), cr_number_masked: pMask(l.cr_number, 3), registration_expiry: l.registration_expiry,
    verification_status: l.verification_status, remarks: l.verification_status === "Rejected" ? l.remarks : "", registry_status: reg ? reg.status : "Not in registry",
    last_detection: reg ? reg.last_detection : "", last_location: reg ? reg.last_location : "", added: l.created_at, ended_at: l.ended_at,
    violation_count: mine.length, unpaid_count: mine.filter(function (v) { return v.status === "Unpaid"; }).length };
}

function rVehicles(b, u) {
  const s = pSnapshot(u.user_id);
  return { vehicles: s.links.filter(function (l) { return !l.ended_at; }).map(function (l) { return pVehicleView(l, s.registry[normalizePlate(l.plate_number)], s.violations); }) };
}
function rVehicleAdd(b, u) {
  pNeed(b, ["plate_number", "make", "model", "or_number", "cr_number"]);
  const l = pClaimVehicle(u, pVehicleFields(b));
  return { ok: true, vehicle: pVehicleView(l, readAll("Vehicles").filter(function (v) { return v.leanbot_id === l.leanbot_id; })[0], []) };
}
function rVehicleUpdate(b, u) {                                     // only descriptive fields; plate/ownership documents need re-registration
  const l = readAll("OwnerVehicles").filter(function (x) { return x.link_id === b.link_id && x.user_id === u.user_id && !x.ended_at; })[0];
  if (!l) throw pErr(404, "Vehicle not found.");
  const upd = {};
  if (b.color !== undefined) upd.color = pStr(b.color, 30);
  if (b.registration_expiry !== undefined) upd.registration_expiry = pStr(b.registration_expiry) ? pDate(b.registration_expiry, "Registration expiry", "registration_expiry") : "";
  if (Object.keys(upd).length) updateRow("OwnerVehicles", "link_id", l.link_id, upd);
  return { ok: true };
}
function rVehicleRemove(b, u) {
  const l = readAll("OwnerVehicles").filter(function (x) { return x.link_id === b.link_id && x.user_id === u.user_id && !x.ended_at; })[0];
  if (!l) throw pErr(404, "Vehicle not found.");
  const s = pSnapshot(u.user_id), open = s.violations.filter(function (v) { return normalizePlate(v.plate_number) === normalizePlate(l.plate_number) && (v.status === "Unpaid" || v.status === "Pending Payment" || v.status === "Disputed"); });
  if (open.length) throw pErr(409, "This vehicle has unpaid or disputed penalties. Settle them before removing it.");
  updateRow("OwnerVehicles", "link_id", l.link_id, { ended_at: nowIso() });   // history stays; future violations no longer reach this account
  if (l.verification_status === "Pending") pDropPlaceholder(normalizePlate(l.plate_number), l.link_id);
  return { ok: true };
}

/* =====================================================================================
 *  Violation <-> owner association (the heart of the camera integration)
 * ===================================================================================== */
function pFine(type, fines) {
  const f = fines[String(type || "").trim().toLowerCase()];
  return f === undefined || !(f > 0) ? null : f;
}
function pStale(p) { return p.status === "Pending" && Date.now() - Date.parse(p.created_at) > PORTAL.PENDING_HOLD_HOURS * 3600000; }
/** Epoch ms of a violation, tolerant of a cell that Google Sheets turned into a date/time. NaN if unreadable. */
function pWhen(v) {
  const d = String(v.date || "").slice(0, 10), m = String(v.time || "").match(/(\d{2}):(\d{2}):(\d{2})/);
  return /^\d{4}-\d{2}-\d{2}$/.test(d) && m ? Date.parse(d + "T" + m[0] + "Z") : NaN;
}
function pSafeUrl(u) { u = String(u || "").trim(); return /^https?:\/\/[^\s"'<>]+$/i.test(u) ? u : ""; }

/** Everything the portal knows about one user, derived live from the central tabs. */
function pSnapshot(userId) {
  const links = readAll("OwnerVehicles").filter(function (l) { return l.user_id === userId; });
  const registry = {};
  readAll("Vehicles").forEach(function (v) { registry[normalizePlate(v.plate_number)] = v; });
  const fines = {};
  readAll("Fines").forEach(function (f) { fines[String(f.violation_type).trim().toLowerCase()] = Number(f.amount); });
  const payments = readAll("Payments"), disputes = readAll("Disputes");
  const out_ = [];
  readAll("Violations").forEach(function (v) {
    if (v.review_status !== "Confirmed") return;                    // only administrator-authorised violations
    const plate = normalizePlate(v.plate_number);
    if (!plate || !registry[plate]) return;                         // unread or unregistered plate: stays with the admin
    const t = pWhen(v);
    if (isNaN(t)) return;
    const link = links.filter(function (l) {
      return l.verification_status === "Verified" && normalizePlate(l.plate_number) === plate && t >= Date.parse(l.effective_from) && (!l.ended_at || t <= Date.parse(l.ended_at));
    })[0];
    if (!link) return;                                              // not (yet) provably this user's vehicle
    const amount = pFine(v.violation_type, fines);
    const cover = payments.filter(function (p) { return p.violation_ids.split(",").indexOf(v.violation_id) >= 0; });
    const paid = cover.filter(function (p) { return p.status === "Paid"; })[0];
    const hold = cover.filter(function (p) { return p.status === "Under Review" || (p.status === "Pending" && !pStale(p)); })[0];
    const ds = disputes.filter(function (d) { return d.violation_id === v.violation_id; }).sort(function (a, c) { return String(c.created_at).localeCompare(String(a.created_at)); });
    const dispute = ds[0];
    let status = "Unpaid";
    if (dispute && dispute.status === "Open") status = "Disputed";
    else if (dispute && dispute.status === "Waived") status = "Waived";
    else if (paid) status = "Paid";
    else if (hold) status = "Pending Payment";
    out_.push({ violation_id: v.violation_id, violation_type: v.violation_type, date: v.date, time: v.time, occurred_at: new Date(t).toISOString(),
      location: v.location, plate_number: plate, evidence_url: pSafeUrl(v.evidence_url), amount: amount, currency: PORTAL.CURRENCY, status: status,
      payable: status === "Unpaid" && amount !== null, payment_id: paid ? paid.payment_id : (hold ? hold.payment_id : ""),
      dispute_status: dispute ? dispute.status : "", dispute_note: dispute && dispute.status !== "Open" ? dispute.resolution_note : "", link_id: link.link_id });
  });
  out_.sort(function (a, c) { return c.occurred_at.localeCompare(a.occurred_at); });
  return { links: links, registry: registry, violations: out_, payments: payments.filter(function (p) { return p.user_id === userId; }), fines: fines };
}

function pSum(list) { return Math.round(list.reduce(function (s, v) { return s + (v.amount || 0); }, 0) * 100) / 100; }

function rDashboard(b, u) {
  const s = pSnapshot(u.user_id), v = s.violations, by = function (st) { return v.filter(function (x) { return x.status === st; }); };
  const active = s.links.filter(function (l) { return !l.ended_at; });
  return { user: { full_name: pName(u), verified: pVerified(u) },
    vehicles: { total: active.length, verified: active.filter(function (l) { return l.verification_status === "Verified"; }).length,
      pending: active.filter(function (l) { return l.verification_status === "Pending"; }).length },
    violations: { total: v.length, unpaid: by("Unpaid").length, disputed: by("Disputed").length },
    unpaid: { count: by("Unpaid").length, amount: pSum(by("Unpaid")) },
    paid: { count: by("Paid").length, amount: pSum(by("Paid")) },
    pending: { count: by("Pending Payment").length, amount: pSum(by("Pending Payment")) },
    recent: v.slice(0, 5), currency: PORTAL.CURRENCY };
}

function rViolations(b, u) {
  const s = pSnapshot(u.user_id), f = String(b.filter || "all").toLowerCase(), cut = Date.now() - PORTAL.RECENT_DAYS * 86400000;
  const keep = { all: function () { return true; }, recent: function (v) { return Date.parse(v.occurred_at) >= cut; },
    unpaid: function (v) { return v.status === "Unpaid"; }, pending: function (v) { return v.status === "Pending Payment"; },
    paid: function (v) { return v.status === "Paid"; }, disputed: function (v) { return v.status === "Disputed"; } }[f] || function () { return true; };
  const counts = { all: s.violations.length };
  ["recent", "unpaid", "pending", "paid", "disputed"].forEach(function (k) {
    counts[k] = s.violations.filter(k === "recent" ? function (v) { return Date.parse(v.occurred_at) >= cut; } : function (v) { return v.status.toLowerCase().split(" ")[0] === k; }).length;
  });
  return { violations: s.violations.filter(keep), counts: counts };
}

function rViolationGet(b, u) {
  const s = pSnapshot(u.user_id), v = s.violations.filter(function (x) { return x.violation_id === b.violation_id; })[0];
  if (!v) throw pErr(404, "Violation not found.");               // same answer for "does not exist" and "belongs to someone else"
  const pays = s.payments.filter(function (p) { return p.violation_ids.split(",").indexOf(v.violation_id) >= 0; }).map(pPaymentView);
  return { violation: v, payments: pays };
}

/* =====================================================================================
 *  Disputes
 * ===================================================================================== */
function rDisputeCreate(b, u) {
  const s = pSnapshot(u.user_id), v = s.violations.filter(function (x) { return x.violation_id === b.violation_id; })[0];
  if (!v) throw pErr(404, "Violation not found.");
  const reason = pStr(b.reason, 1000);
  if (reason.length < 10) throw pErr(422, "Please explain why you are disputing this (at least 10 characters).");
  if (v.status === "Paid") throw pErr(409, "This penalty is already paid. Contact the administrator about a refund.");
  if (v.status === "Disputed") throw pErr(409, "This violation already has an open dispute.");
  if (v.status === "Pending Payment") throw pErr(409, "A payment is in progress. Cancel it before filing a dispute.");
  if (v.status === "Waived") throw pErr(409, "This penalty has already been waived.");
  if (v.dispute_status === "Upheld") throw pErr(409, "This violation was already reviewed and upheld.");
  const d = { dispute_id: pId("DSP-"), violation_id: v.violation_id, user_id: u.user_id, reason: reason, status: "Open", created_at: nowIso(), resolved_by: "", resolved_at: "", resolution_note: "" };
  appendRow("Disputes", d);
  return { ok: true, dispute_id: d.dispute_id };
}

/* =====================================================================================
 *  Payments
 *  A payment is "Paid" ONLY when (a) the payment provider's own API says so, or (b) a signed-in
 *  administrator verifies it. Nothing a driver types or uploads can mark it Paid.
 * ===================================================================================== */
function pPaymentView(p) {
  return { payment_id: p.payment_id, violation_ids: p.violation_ids ? p.violation_ids.split(",") : [], amount: Number(p.amount), currency: p.currency, method: p.method,
    provider: p.provider, txn_ref: p.txn_ref, user_ref: p.user_ref, status: p.status, created_at: p.created_at, paid_at: p.paid_at,
    verified_via: p.verified_via, receipt_no: p.status === "Paid" ? p.receipt_no : "", checkout_url: p.status === "Pending" && !pStale(p) ? p.checkout_url : "" };
}
function pPayAuth() { return "Basic " + Utilities.base64Encode(pProp("PAYMONGO_SECRET_KEY") + ":"); }
function pGateway() { return !!pProp("PAYMONGO_SECRET_KEY") && !!pProp("PORTAL_BASE_URL"); }
function pPayJson(method, path, body) {
  const opts = { method: method, muteHttpExceptions: true, contentType: "application/json", headers: { Authorization: pPayAuth(), accept: "application/json" } };
  if (body) opts.payload = JSON.stringify(body);
  const r = UrlFetchApp.fetch("https://api.paymongo.com/v1" + path, opts);
  let j = null; try { j = JSON.parse(r.getContentText()); } catch (e) { /* fall through */ }
  if (r.getResponseCode() >= 300 || !j) { Logger.log("paymongo " + path + " -> " + r.getResponseCode() + " " + r.getContentText().slice(0, 300)); throw pErr(502, "The payment provider is not reachable right now. Please try again."); }
  return j;
}

function rPaymentCreate(b, u) {
  const method = String(b.method || ""), ids = (Array.isArray(b.violation_ids) ? b.violation_ids : []).map(String).filter(function (x, i, a) { return a.indexOf(x) === i; });
  if (!PORTAL.METHODS[method]) throw pErr(422, "Choose GCash, Maya, or online banking.");
  if (!ids.length || ids.length > 20) throw pErr(422, "Choose between 1 and 20 violations to pay.");
  pRefreshPending(u.user_id);                                       // if an earlier checkout actually got paid, find out before creating another
  const s = pSnapshot(u.user_id), items = ids.map(function (id) { return s.violations.filter(function (v) { return v.violation_id === id; })[0]; });
  if (items.some(function (v) { return !v; })) throw pErr(404, "Violation not found.");
  items.forEach(function (v) {
    if (v.status !== "Unpaid") throw pErr(409, v.violation_id + " cannot be paid right now (" + v.status + ").");
    if (!v.payable) throw pErr(409, v.violation_id + " has no assessed amount yet. Please contact the administrator.");
  });
  const total = Math.round(items.reduce(function (t, v) { return t + v.amount * 100; }, 0)) / 100;   // server-side amount: the browser never sends one
  const p = { payment_id: pId("PAY-"), user_id: u.user_id, violation_ids: ids.join(","), amount: total.toFixed(2), currency: PORTAL.CURRENCY, method: method,
    provider: pGateway() ? "paymongo" : "manual", provider_session: "", checkout_url: "", txn_ref: "TXN-" + pRandHex(10).toUpperCase(), user_ref: "", payer_name: pName(u),
    status: "Pending", created_at: nowIso(), paid_at: "", verified_by: "", verified_via: "", remarks: "", receipt_no: "" };
  if (pGateway()) {
    const base = pProp("PORTAL_BASE_URL").replace(/\/+$/, "");
    const j = pPayJson("post", "/checkout_sessions", { data: { attributes: {
      line_items: items.map(function (v) { return { currency: PORTAL.CURRENCY, amount: Math.round(v.amount * 100), name: "Traffic penalty " + v.violation_id, quantity: 1, description: v.violation_type + " - " + v.plate_number }; }),
      payment_method_types: PORTAL.METHODS[method], description: "VERITAS traffic penalty " + p.txn_ref, reference_number: p.txn_ref, send_email_receipt: false,
      success_url: base + "/app.html#/pay-return/" + p.payment_id, cancel_url: base + "/app.html#/pay-cancel/" + p.payment_id,
      metadata: { payment_id: p.payment_id } } } });
    p.provider_session = j.data.id; p.checkout_url = j.data.attributes.checkout_url;
  }
  appendRow("Payments", p);
  return { ok: true, payment: pPaymentView(p), gateway: pGateway(), checkout_url: p.checkout_url, instructions: pGateway() ? "" : pProp("MANUAL_PAY_INSTRUCTIONS") };
}

/** Asks PayMongo directly. Returns "paid" | "mismatch" | "open" | "expired". A browser can never fake this answer. */
function pProviderState(p) {
  const j = pPayJson("get", "/checkout_sessions/" + encodeURIComponent(p.provider_session)), a = (j.data && j.data.attributes) || {};
  const paid = (a.payments || []).filter(function (x) { return x.attributes && x.attributes.status === "paid"; })[0];
  if (paid) {
    const okAmt = Number(paid.attributes.amount) === Math.round(Number(p.amount) * 100) && String(paid.attributes.currency || PORTAL.CURRENCY).toUpperCase() === PORTAL.CURRENCY;
    const okRef = !a.reference_number || a.reference_number === p.txn_ref;
    return okAmt && okRef ? "paid" : "mismatch";
  }
  return a.status === "expired" ? "expired" : "open";
}
function pReceiptNo() { return "RCT-" + nowIso().slice(0, 10).replace(/-/g, "") + "-" + pRandHex(5).toUpperCase(); }
function pMarkPaid(p, via, who, remarks) {
  const upd = { status: "Paid", paid_at: nowIso(), verified_via: via, verified_by: who, receipt_no: pReceiptNo(), remarks: remarks || p.remarks };
  updateRow("Payments", "payment_id", p.payment_id, upd);
  pAudit("Payment verified (" + via + ")", p.payment_id, who, "txn " + p.txn_ref + " amount " + p.amount);
  return Object.assign({}, p, upd);
}
/** Re-checks one gateway payment with the provider and updates our record. Never throws for provider outages. */
function pVerifyOne(p) {
  if (p.provider !== "paymongo" || p.status === "Paid" || p.status === "Cancelled" || !p.provider_session) return p;
  let st; try { st = pProviderState(p); } catch (e) { return p; }
  if (st === "paid") return pMarkPaid(p, "provider", "paymongo", "");
  if (st === "mismatch") { updateRow("Payments", "payment_id", p.payment_id, { status: "Under Review", remarks: "Provider reports a payment that does not match amount/reference. Needs an administrator." }); return Object.assign({}, p, { status: "Under Review" }); }
  if (st === "expired" && p.status === "Pending") { updateRow("Payments", "payment_id", p.payment_id, { status: "Expired" }); return Object.assign({}, p, { status: "Expired" }); }
  return p;
}
function pRefreshPending(userId) {
  readAll("Payments").filter(function (p) { return p.user_id === userId && p.status === "Pending" && p.provider === "paymongo"; }).forEach(pVerifyOne);
}

function pOwnPayment(b, u) {
  const p = readAll("Payments").filter(function (x) { return x.payment_id === b.payment_id && x.user_id === u.user_id; })[0];
  if (!p) throw pErr(404, "Payment not found.");
  return p;
}
function rPaymentVerify(b, u) { const p = pVerifyOne(pOwnPayment(b, u)); return { payment: pPaymentView(p) }; }

/** Manual mode (no gateway): the driver reports the reference number from GCash/Maya/bank. This only moves it to "Under Review". */
function rPaymentSubmitRef(b, u) {
  const p = pOwnPayment(b, u);
  if (p.provider !== "manual") throw pErr(409, "This payment is confirmed automatically. No reference is needed.");
  if (p.status !== "Pending" && p.status !== "Under Review") throw pErr(409, "This payment can no longer be changed.");
  const ref = pStr(b.user_ref, 40);
  if (!/^[A-Za-z0-9\- ]{6,40}$/.test(ref)) throw pErr(422, "Enter the reference number shown in your GCash, Maya or bank receipt.");
  updateRow("Payments", "payment_id", p.payment_id, { user_ref: ref, payer_name: pStr(b.payer_name, 80) || p.payer_name, status: "Under Review" });
  return { payment: pPaymentView(readAll("Payments").filter(function (x) { return x.payment_id === p.payment_id; })[0]) };
}
function rPaymentCancel(b, u) {
  const p = pOwnPayment(b, u);
  if (p.status !== "Pending") throw pErr(409, "Only an unpaid payment can be cancelled.");
  const now = pVerifyOne(p);                                        // last look: it might have been paid a moment ago
  if (now.status === "Paid") return { payment: pPaymentView(now), note: "That payment had already gone through." };
  updateRow("Payments", "payment_id", p.payment_id, { status: "Cancelled" });
  return { payment: pPaymentView(Object.assign({}, p, { status: "Cancelled" })) };
}
function rPayments(b, u) {
  const list = readAll("Payments").filter(function (p) { return p.user_id === u.user_id; }).sort(function (a, c) { return String(c.created_at).localeCompare(String(a.created_at)); });
  return { payments: list.map(pPaymentView), instructions: pProp("MANUAL_PAY_INSTRUCTIONS") };   // shown only to signed-in drivers
}
function rReceipt(b, u) {
  const p = pOwnPayment(b, u);
  if (p.status !== "Paid") throw pErr(409, "A receipt is only available once the payment is verified.");
  const s = pSnapshot(u.user_id), ids = p.violation_ids.split(",");
  return { receipt: { receipt_no: p.receipt_no, payment_id: p.payment_id, txn_ref: p.txn_ref, provider_ref: p.provider === "paymongo" ? p.provider_session : p.user_ref, method: p.method,
    amount: Number(p.amount), currency: p.currency, paid_at: p.paid_at, verified_via: p.verified_via, payer: pName(u), email: u.email,
    items: ids.map(function (id) { const v = s.violations.filter(function (x) { return x.violation_id === id; })[0]; return v ? { violation_id: id, violation_type: v.violation_type, plate_number: v.plate_number, date: v.date, time: v.time, location: v.location, amount: v.amount } : { violation_id: id }; }) } };
}

/** Time trigger (installed by portalSetup): re-checks online payments the driver never came back to confirm. */
function portalReconcile() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return;
  try {
    readAll("Payments").filter(function (p) { return p.status === "Pending" && p.provider === "paymongo"; }).forEach(function (p) {
      const r = pVerifyOne(p);
      if (r.status === "Pending" && pStale(p)) updateRow("Payments", "payment_id", p.payment_id, { status: "Expired" });
    });
  } finally { lock.releaseLock(); }
}

/* =====================================================================================
 *  How administrators are created
 *  Every account starts as a regular user. Nobody can promote themselves through the website, EXCEPT in the
 *  one-time first-admin setup below, which needs a secret only the owner of the Apps Script project can set.
 *   A. First admin, from the browser:  add Script property ADMIN_SETUP_CODE (12+ characters you invent), log in to
 *      the portal, open portal-admin.html and enter it. It works only while NO administrator exists, is
 *      deleted the moment it is used, and is rate-limited.
 *   B. From the Apps Script editor (recovery, or adding more admins): add Script property ADMIN_EMAIL, then run
 *      portalMakeAdmin. Only people who can edit this script can do that. portalRevokeAdmin removes one.
 * ===================================================================================== */
function pHasAdmin() { return pUsers().some(function (u) { return u.role === "admin" && u.status === "Active"; }); }
function pAdminSetupOpen() { return pProp("ADMIN_SETUP_CODE").length >= 12 && !pHasAdmin(); }

function rAdminClaim(b, u) {
  if (u.role === "admin") return { ok: true, already: true };
  const cache = CacheService.getScriptCache(), uk = "claimf:" + u.user_id, gk = "claimf:all";
  if (Number(cache.get(uk) || 0) >= 5 || Number(cache.get(gk) || 0) >= 20)
    throw pErr(429, "Too many attempts. Try again in " + PORTAL.LOCK_MINUTES + " minutes.", "locked");
  if (pHasAdmin()) throw pErr(403, "An administrator already exists, so this setup is closed. Ask an existing administrator, or the site owner, to grant access.", "closed");
  const code = pProp("ADMIN_SETUP_CODE");
  if (code.length < 12) throw pErr(403, "Administrator setup is not switched on. The site owner must add ADMIN_SETUP_CODE (12 or more characters) in the Apps Script project settings.", "disabled");
  // compare keyed hashes, so the comparison does not depend on the guess's length
  if (!pEq(pHmac(pSecret(), "adm." + String(b.code || "")), pHmac(pSecret(), "adm." + code))) {
    cache.put(uk, String(Number(cache.get(uk) || 0) + 1), PORTAL.LOCK_MINUTES * 60);
    cache.put(gk, String(Number(cache.get(gk) || 0) + 1), 3600);
    throw pErr(403, "That setup code is not correct.", "badcode");
  }
  updateRow("Users", "user_id", u.user_id, { role: "admin" });
  PropertiesService.getScriptProperties().deleteProperty("ADMIN_SETUP_CODE");          // one use only
  cache.remove(uk); cache.remove(gk);
  pAudit("Administrator granted (setup code)", u.user_id, u.email, "First administrator; setup code deleted.");
  return { ok: true };
}

/** Editor-run: promotes the ACTIVE, VERIFIED user whose email is in Script property ADMIN_EMAIL. */
function portalMakeAdmin() {
  const lock = LockService.getScriptLock(); lock.waitLock(15000);
  try {
    const email = pProp("ADMIN_EMAIL").trim().toLowerCase();
    if (!email) { Logger.log("Add a Script property named ADMIN_EMAIL (the email the person signed up with), then run this again."); return; }
    const u = pUserByEmail(email);
    if (!u || u.status !== "Active") { Logger.log("No active portal account uses " + email + ". They must sign up on the portal first. Nothing was changed."); return; }
    if (!pVerified(u)) { Logger.log(email + " has not verified their email or mobile yet. Nothing was changed."); return; }
    updateRow("Users", "user_id", u.user_id, { role: "admin" });
    PropertiesService.getScriptProperties().deleteProperty("ADMIN_EMAIL");
    pAudit("Administrator granted (editor)", u.user_id, "apps-script-editor", email);
    Logger.log(email + " is now an administrator. They can open portal-admin.html right away.");
  } finally { lock.releaseLock(); }
}
/** Editor-run: removes admin rights from the email in ADMIN_EMAIL. Refuses to remove the last administrator. */
function portalRevokeAdmin() {
  const lock = LockService.getScriptLock(); lock.waitLock(15000);
  try {
    const email = pProp("ADMIN_EMAIL").trim().toLowerCase(), u = email ? pUserByEmail(email) : null;
    if (!u || u.role !== "admin") { Logger.log("ADMIN_EMAIL is empty or is not an administrator. Nothing was changed."); return; }
    if (pUsers().filter(function (x) { return x.role === "admin" && x.status === "Active"; }).length < 2) { Logger.log("That is the only administrator. Make another one first. Nothing was changed."); return; }
    updateRow("Users", "user_id", u.user_id, { role: "user", token_version: Number(u.token_version || 0) + 1 });
    PropertiesService.getScriptProperties().deleteProperty("ADMIN_EMAIL");
    pAudit("Administrator revoked (editor)", u.user_id, "apps-script-editor", email);
    Logger.log(email + " is no longer an administrator.");
  } finally { lock.releaseLock(); }
}

/* =====================================================================================
 *  Administrator routes (role = admin, checked from the sheet on every call)
 * ===================================================================================== */
function pUserBrief(users, id, full) {
  const u = users.filter(function (x) { return x.user_id === id; })[0];
  if (!u) return { user_id: id, name: "(deleted)" };
  const o = { user_id: u.user_id, name: pName(u), email: u.email, mobile: u.mobile };
  if (full) { o.license_number = u.license_number; o.license_expiry = u.license_expiry; o.license_type = u.license_type; o.address = [u.address, u.city, u.province, u.postal_code].filter(Boolean).join(", "); o.birth_date = u.birth_date; }
  return o;
}

function rAdminOverview() {
  const links = readAll("OwnerVehicles"), pays = readAll("Payments"), disp = readAll("Disputes");
  return { pending_vehicles: links.filter(function (l) { return l.verification_status === "Pending" && !l.ended_at; }).length,
    payments_to_verify: pays.filter(function (p) { return p.status === "Under Review"; }).length, pending_payments: pays.filter(function (p) { return p.status === "Pending"; }).length,
    open_disputes: disp.filter(function (d) { return d.status === "Open"; }).length, users: pUsers().filter(function (u) { return u.role === "user" && u.status === "Active"; }).length,
    unassigned_violations: rAdminUnassigned().violations.length };
}

function rAdminVehicles(b) {
  const users = pUsers(), reg = {};
  readAll("Vehicles").forEach(function (v) { reg[normalizePlate(v.plate_number)] = v; });
  const rows = readAll("OwnerVehicles").filter(function (l) { return b.status ? l.verification_status === b.status : true; })
    .sort(function (a, c) { return String(c.created_at).localeCompare(String(a.created_at)); }).slice(0, 300);
  return { vehicles: rows.map(function (l) {
    return Object.assign({}, l, { owner: pUserBrief(users, l.user_id, l.verification_status === "Pending"), registry_status: reg[normalizePlate(l.plate_number)] ? reg[normalizePlate(l.plate_number)].status : "Not in registry",
      competing_claims: readAll("OwnerVehicles").filter(function (x) { return x.link_id !== l.link_id && normalizePlate(x.plate_number) === normalizePlate(l.plate_number) && x.verification_status === "Pending" && !x.ended_at; }).length }); }) };
}

function rAdminVehicleDecide(b, a) {
  const l = readAll("OwnerVehicles").filter(function (x) { return x.link_id === b.link_id; })[0];
  if (!l) throw pErr(404, "Claim not found.");
  const d = String(b.decision), remarks = pStr(b.remarks, 300), now = nowIso(), plate = normalizePlate(l.plate_number);
  if (d === "verify") {
    if (l.verification_status !== "Pending") throw pErr(409, "Already " + l.verification_status + ".");
    if (readAll("OwnerVehicles").some(function (x) { return x.link_id !== l.link_id && normalizePlate(x.plate_number) === plate && x.verification_status === "Verified" && !x.ended_at; }))
      throw pErr(409, "This plate already has a verified owner. End that ownership first.");
    let since = l.effective_from;
    if (b.effective_from) { since = pDate(b.effective_from, "Owner-since date", "effective_from") + "T00:00:00+00:00"; }
    updateRow("OwnerVehicles", "link_id", l.link_id, { verification_status: "Verified", effective_from: since, decided_by: a.email, decided_at: now, remarks: remarks });
    readAll("OwnerVehicles").forEach(function (x) {                  // one verified owner per plate: close competing pending claims
      if (x.link_id !== l.link_id && normalizePlate(x.plate_number) === plate && x.verification_status === "Pending" && !x.ended_at)
        updateRow("OwnerVehicles", "link_id", x.link_id, { verification_status: "Rejected", decided_by: a.email, decided_at: now, remarks: "Another owner was verified for this plate." });
    });
    const reg = pEnsureRegistry(plate, l, "Active");
    if (reg.status === "Pending Verification") updateRow("Vehicles", "leanbot_id", reg.leanbot_id, { status: "Active" });
    pAudit("Ownership verified", l.link_id, a.email, plate + " owner-since " + since + (remarks ? " | " + remarks : ""));
  } else if (d === "reject") {
    if (l.verification_status !== "Pending") throw pErr(409, "Already " + l.verification_status + ".");
    if (!remarks) throw pErr(422, "A reason is required to reject a claim.");
    updateRow("OwnerVehicles", "link_id", l.link_id, { verification_status: "Rejected", decided_by: a.email, decided_at: now, remarks: remarks, ended_at: now });
    pDropPlaceholder(plate, l.link_id);                              // remove the placeholder row this claim created
    pAudit("Ownership rejected", l.link_id, a.email, plate + " | " + remarks);
  } else if (d === "end") {
    if (l.verification_status !== "Verified" || l.ended_at) throw pErr(409, "Only an active verified owner can be ended.");
    updateRow("OwnerVehicles", "link_id", l.link_id, { ended_at: now, decided_by: a.email, decided_at: now, remarks: remarks || "Ownership ended by administrator." });
    pAudit("Ownership ended", l.link_id, a.email, plate + (remarks ? " | " + remarks : ""));
  } else throw pErr(422, "Unknown decision.");
  return { ok: true };
}

/** Confirmed violations that cannot be shown to any driver, with the reason, so an administrator can follow up. */
function rAdminUnassigned() {
  const reg = {}; readAll("Vehicles").forEach(function (v) { reg[normalizePlate(v.plate_number)] = v; });
  const links = readAll("OwnerVehicles"), rows = [];
  readAll("Violations").forEach(function (v) {
    if (v.review_status !== "Confirmed") return;
    const plate = normalizePlate(v.plate_number), t = pWhen(v);
    let why = "";
    if (!plate) why = "Plate could not be read";
    else if (!reg[plate]) why = "Plate is not in the vehicle registry";
    else if (isNaN(t)) why = "Violation date/time is invalid";
    else {
      const mine = links.filter(function (l) { return normalizePlate(l.plate_number) === plate && l.verification_status !== "Rejected"; });
      const ok = mine.some(function (l) { return l.verification_status === "Verified" && t >= Date.parse(l.effective_from) && (!l.ended_at || t <= Date.parse(l.ended_at)); });
      if (ok) return;
      why = !mine.length ? "Registered, but no portal account has claimed this plate" : mine.some(function (l) { return l.verification_status === "Pending"; }) ? "Ownership claim is waiting for verification" : "Happened outside any verified owner's ownership dates";
    }
    rows.push({ violation_id: v.violation_id, plate_number: v.plate_number, violation_type: v.violation_type, date: v.date, time: v.time, location: v.location, reason: why });
  });
  return { violations: rows };
}

function rAdminPayments(b) {
  const users = pUsers();
  const rows = readAll("Payments").filter(function (p) { return b.status ? p.status === b.status : true; })
    .sort(function (a, c) { return String(c.created_at).localeCompare(String(a.created_at)); }).slice(0, 300);
  return { payments: rows.map(function (p) { return Object.assign({}, pPaymentView(p), { payer: pUserBrief(users, p.user_id), remarks: p.remarks, payer_name: p.payer_name, provider_session: p.provider_session }); }) };
}
function rAdminPaymentDecide(b, a) {
  const p = readAll("Payments").filter(function (x) { return x.payment_id === b.payment_id; })[0];
  if (!p) throw pErr(404, "Payment not found.");
  const remarks = pStr(b.remarks, 300);
  if (b.decision === "recheck") { const r = pVerifyOne(p); return { ok: true, payment: pPaymentView(r) }; }
  if (p.status === "Paid") throw pErr(409, "Already verified.");
  if (b.decision === "verify") {
    if (!remarks) throw pErr(422, "Write how you verified it (for example: matched GCash statement, ref no.).");
    if (p.provider === "manual" && !p.user_ref) throw pErr(409, "The driver has not submitted a reference number yet.");
    // Guard: never let two payments mark the same violation paid.
    const ids = p.violation_ids.split(",");
    const clash = readAll("Payments").some(function (x) { return x.payment_id !== p.payment_id && x.status === "Paid" && x.violation_ids.split(",").some(function (i) { return ids.indexOf(i) >= 0; }); });
    if (clash) throw pErr(409, "One of these violations is already paid by another payment.");
    pMarkPaid(p, "admin", a.email, remarks);
  } else if (b.decision === "reject") {
    if (!remarks) throw pErr(422, "A reason is required.");
    updateRow("Payments", "payment_id", p.payment_id, { status: "Failed", verified_by: a.email, remarks: remarks });
    pAudit("Payment rejected", p.payment_id, a.email, remarks);
  } else throw pErr(422, "Unknown decision.");
  return { ok: true };
}

function rAdminDisputes(b) {
  const users = pUsers(), vios = readAll("Violations");
  const rows = readAll("Disputes").filter(function (d) { return b.status ? d.status === b.status : true; }).sort(function (x, y) { return String(y.created_at).localeCompare(String(x.created_at)); });
  return { disputes: rows.map(function (d) {
    const v = vios.filter(function (x) { return x.violation_id === d.violation_id; })[0] || {};
    return Object.assign({}, d, { violation: { violation_type: v.violation_type, plate_number: v.plate_number, date: v.date, time: v.time, location: v.location, evidence_url: pSafeUrl(v.evidence_url) }, user: pUserBrief(users, d.user_id) }); }) };
}
function rAdminDisputeResolve(b, a) {
  const d = readAll("Disputes").filter(function (x) { return x.dispute_id === b.dispute_id; })[0];
  if (!d) throw pErr(404, "Dispute not found.");
  if (d.status !== "Open") throw pErr(409, "Already " + d.status + ".");
  const outcome = b.outcome === "waive" ? "Waived" : b.outcome === "uphold" ? "Upheld" : "";
  const note = pStr(b.note, 500);
  if (!outcome) throw pErr(422, "Choose uphold or waive.");
  if (!note) throw pErr(422, "Write a note explaining the decision. The driver will see it.");
  updateRow("Disputes", "dispute_id", d.dispute_id, { status: outcome, resolved_by: a.email, resolved_at: nowIso(), resolution_note: note });
  pAudit("Dispute " + outcome.toLowerCase(), d.dispute_id, a.email, d.violation_id + " | " + note);
  return { ok: true };
}

function rAdminFines() {
  const types = {};
  readAll("Violations").forEach(function (v) { if (v.violation_type) types[String(v.violation_type).trim()] = true; });
  const set = {}; readAll("Fines").forEach(function (f) { set[String(f.violation_type).trim().toLowerCase()] = Number(f.amount); });
  readAll("Fines").forEach(function (f) { types[String(f.violation_type).trim()] = true; });
  return { fines: Object.keys(types).sort().map(function (t) { return { violation_type: t, amount: set[t.toLowerCase()] || 0 }; }), currency: PORTAL.CURRENCY };
}
function rAdminFineSet(b, a) {
  const t = pStr(b.violation_type, 80), amt = Number(b.amount);
  if (!t) throw pErr(422, "Violation type is required.");
  if (!(amt >= 0) || amt > 1000000) throw pErr(422, "Enter a valid amount.");
  if (!updateRow("Fines", "violation_type", t, { amount: amt.toFixed(2) })) appendRow("Fines", { violation_type: t, amount: amt.toFixed(2) });
  pAudit("Fine set", t, a.email, "PHP " + amt.toFixed(2));
  return { ok: true };
}

/* ---------- route table ---------- */
const PORTAL_ROUTES = {
  "config":            { fn: rConfig },
  "signup":            { fn: rSignup, write: true },
  "verify":            { fn: rVerify, write: true },
  "resend":            { fn: rResend, write: true },
  "login":             { fn: rLogin },
  "forgot":            { fn: rForgot, write: true },
  "reset":             { fn: rReset, write: true },
  "me":                { fn: rMe, auth: "user" },
  "profile/update":    { fn: rProfileUpdate, auth: "user", write: true },
  "contact/verify":    { fn: rContactVerify, auth: "user", write: true },
  "verify/later":      { fn: rVerifyLater, auth: "user", write: true },
  "password/change":   { fn: rPasswordChange, auth: "user", write: true },
  "logout/all":        { fn: rLogoutAll, auth: "user", write: true },
  "account/close":     { fn: rAccountClose, auth: "user", write: true },
  "dashboard":         { fn: rDashboard, auth: "user" },
  "vehicles":          { fn: rVehicles, auth: "user" },
  "vehicles/add":      { fn: rVehicleAdd, auth: "user", write: true },
  "vehicles/update":   { fn: rVehicleUpdate, auth: "user", write: true },
  "vehicles/remove":   { fn: rVehicleRemove, auth: "user", write: true },
  "violations":        { fn: rViolations, auth: "user" },
  "violations/get":    { fn: rViolationGet, auth: "user" },
  "disputes/create":   { fn: rDisputeCreate, auth: "user", write: true },
  "payments":          { fn: rPayments, auth: "user" },
  "payments/create":   { fn: rPaymentCreate, auth: "user", write: true },
  "payments/verify":   { fn: rPaymentVerify, auth: "user", write: true },
  "payments/submit_ref": { fn: rPaymentSubmitRef, auth: "user", write: true },
  "payments/cancel":   { fn: rPaymentCancel, auth: "user", write: true },
  "payments/receipt":  { fn: rReceipt, auth: "user" },
  "admin/claim":       { fn: rAdminClaim, auth: "user", write: true },     // first-admin setup (see above); refuses once an admin exists
  "admin/overview":    { fn: rAdminOverview, auth: "admin" },
  "admin/vehicles":    { fn: rAdminVehicles, auth: "admin" },
  "admin/vehicles/decide": { fn: rAdminVehicleDecide, auth: "admin", write: true },
  "admin/unassigned":  { fn: rAdminUnassigned, auth: "admin" },
  "admin/payments":    { fn: rAdminPayments, auth: "admin" },
  "admin/payments/decide": { fn: rAdminPaymentDecide, auth: "admin", write: true },
  "admin/disputes":    { fn: rAdminDisputes, auth: "admin" },
  "admin/disputes/resolve": { fn: rAdminDisputeResolve, auth: "admin", write: true },
  "admin/fines":       { fn: rAdminFines, auth: "admin" },
  "admin/fines/set":   { fn: rAdminFineSet, auth: "admin", write: true }
};