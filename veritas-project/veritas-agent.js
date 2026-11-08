/* VERITAS AI action controller (browser side). Load AFTER the main script in admin.html:  <script src="veritas-agent.js"></script>
   It only calls functions that already exist in admin.html (render, load, call, ask, toast ...) and the 3 server paths in Agent.gs.
   The AI never runs code: it returns tool names; this file runs ONLY the executors listed in EXEC below. */
(function () {
  "use strict";
  const MON = { active: false, paused: false, timer: 0 };
  let AH = [];                                   // command conversation memory (last 8 turns) so "it" / "the other camera" resolve
  const PAGE_NAME = { overview: "Dashboard Overview", map: "Traffic Map", live: "Live AI Monitoring", vmon: "Vehicle Monitoring", vehicles: "Vehicle Database", violations: "Violation Management", peds: "Pedestrian Safety", opt: "Traffic Optimization", signals: "Smart Traffic Signals", calendar: "Calendar", reports: "Reports & Analytics", health: "System Health", settings: "Settings" };
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const camName = s => (CAMERAS.find(c => String(c.slot) === String(s)) || {}).name || "Camera " + s;
  const backendOk = () => MODE === "live";

  async function go(page) {
    if (location.hash === "#" + page) render(); else { location.hash = "#" + page; await wait(80); }
    if (location.hash !== "#" + page) throw new Error("The page did not open.");
  }
  const localDay = ms => { const d = new Date(ms); return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0"); };
  const vioMs = v => Date.parse(v.date + "T" + v.time + "Z");
  const inPeriod = (ms, p) => isFinite(ms) && (p === "all" || (p === "today" ? localDay(ms) === localDay(Date.now()) : ms >= Date.now() - 7 * 864e5));
  async function fresh() { if (!READY) throw new Error("No backend URL is set."); await load(); if (MODE !== "live") throw new Error("The Google Sheet is unreachable right now" + (ERR ? " (" + ERR + ")" : "") + ", so I can't read real data."); }
  const camStatus = c => { const hb = DB.cameras.find(x => x.camera_id === c.id); return hb ? hb.status + " (last heartbeat " + when(hb.last_seen) + ")" : "never connected"; };
  const audit = (action, detail) => call("agent/audit", { action: action, detail: detail, reviewer: ADMIN }).catch(() => {});

  /* ---------- risk-aware progress lines: shown BEFORE each step runs ---------- */
  const PROGRESS = {
    "nav.open": a => "Opening " + (PAGE_NAME[a.page] || a.page) + "…", "cam.select": a => "Switching to " + (a.camera === "both" ? "both cameras" : camName(a.camera)) + "…",
    "filter.violations": a => "Filtering violations: " + a.status + "…", "filter.detections": a => "Filtering detected vehicles: " + a.registration + "…",
    "search.vehicles": a => "Searching vehicles for “" + a.query + "”…", "search.violations": a => "Searching violations for “" + a.query + "”…",
    "violation.open": a => "Opening violation " + a.id + "…", "data.camera_status": () => "Checking camera status…", "data.summary": () => "Retrieving records from the Google Sheet…",
    "data.latest": a => "Retrieving the latest " + a.what + "…", "report.generate": () => "Generating your traffic report from saved records…",
    "monitoring.start": () => "Starting live monitoring…", "monitoring.stop": () => "Stopping live monitoring…", "feed.clear": () => "Clearing the Latest detections feed…",
    "violation.approve": a => "Confirming violation " + a.id + "…", "violation.reject": a => "Rejecting violation " + a.id + "…", "vehicle.unregister": a => "Unregistering vehicle " + a.id + "…"
  };

  /* ---------- executors. Each returns {ok, text}. text is built from what actually happened. ---------- */
  const EXEC = {
    async "nav.open"(a) { await go(a.page); return { ok: true, text: "Opened **" + PAGE_NAME[a.page] + "**." }; },

    async "cam.select"(a) {
      await go("live"); camSel = a.camera === "both" ? "" : a.camera; render();
      const shown = document.querySelectorAll('[id^="cs"]').length;
      if (!shown) return { ok: false, text: "The Live AI Monitoring page opened but no camera panels appeared." };
      const cams = a.camera === "both" ? CAMERAS : CAMERAS.filter(c => String(c.slot) === a.camera);
      return { ok: true, text: "Showing **" + (a.camera === "both" ? "both cameras" : camName(a.camera)) + "**.\n" + cams.map(c => "• " + c.name + " (" + c.hw + "): " + camStatus(c)).join("\n") };
    },

    async "filter.violations"(a) {
      vF = a.status; selV = null; await go("violations"); render();
      const n = DB.violations.filter(v => a.status === "all" || st(v.review_status) === a.status).length;
      return { ok: true, text: "Showing **" + a.status + "** violations: " + n + " record" + (n === 1 ? "" : "s") + "." };
    },
    async "filter.detections"(a) {
      dF = a.registration; await go("vmon"); render();
      return { ok: true, text: "Vehicle Monitoring is now filtered to **" + a.registration + "** detections." };
    },
    async "search.vehicles"(a) {
      q = a.query; await go("vehicles"); render();
      const k = norm(a.query), n = DB.vehicles.filter(v => norm(v.plate_number).includes(k) || st(v.robot_name).includes(st(a.query)) || st(v.leanbot_id).includes(st(a.query))).length;
      return { ok: true, text: "Searched the Vehicle Database for **" + a.query + "**: " + n + " match" + (n === 1 ? "" : "es") + "." };
    },
    async "search.violations"(a) {
      vq = a.query; vF = "all"; selV = null; await go("violations"); render();
      const k = norm(a.query), n = DB.violations.filter(v => norm(v.plate_number).includes(k) || st(v.violation_type).includes(st(a.query))).length;
      return { ok: true, text: "Searched violations for **" + a.query + "**: " + n + " match" + (n === 1 ? "" : "es") + "." };
    },
    async "violation.open"(a) {
      await fresh(); const v = DB.violations.find(x => x.violation_id === a.id);
      if (!v) return { ok: false, text: "I couldn't find violation **" + a.id + "** in the records." };
      selV = v.violation_id; vF = "all"; vq = ""; await go("violations"); render();
      return { ok: true, text: "Opened **" + v.violation_id + "**: " + (v.violation_type || "violation") + ", plate " + (v.plate_number || "unread") + ", status " + v.review_status + "." };
    },

    async "data.camera_status"() {
      await fresh();
      return { ok: true, text: "**Camera status** (from the backend heartbeat):\n" + CAMERAS.map(c => "• " + c.name + " (" + c.hw + "): " + camStatus(c)).join("\n") };
    },
    async "data.summary"(a) {
      await fresh(); const P = a.scope === "today" ? "today" : "all";
      const d = DB.detections.filter(x => inPeriod(Date.parse(x.timestamp), P)), v = DB.violations.filter(x => inPeriod(vioMs(x), P));
      const s = k => v.filter(x => st(x.review_status) === k).length;
      return { ok: true, text: "**" + (P === "today" ? "Today" : "All saved records") + "**: " + d.length + " detection" + (d.length === 1 ? "" : "s") + " (latest 500 loaded), " + v.length + " violation" + (v.length === 1 ? "" : "s") + " — pending " + s("pending") + ", confirmed " + s("confirmed") + ", rejected " + s("rejected") + "." };
    },
    async "data.latest"(a) {
      await fresh(); const n = a.count || 5;
      if (a.what === "detections") {
        const cid = a.camera === "any" ? "" : (CAMERAS.find(c => String(c.slot) === a.camera) || {}).id;
        const l = DB.detections.filter(d => !cid || d.camera_id === cid).slice(0, n);
        return { ok: true, text: l.length ? "**Latest detections:**\n" + l.map(d => "• " + when(d.timestamp) + " · " + d.camera_id + " · plate " + (d.plate_number || "unread") + " · confidence " + pct(d.leanbot_confidence)).join("\n") : "No detections are saved yet." };
      }
      const l = DB.violations.slice(0, n);
      return { ok: true, text: l.length ? "**Latest violations:**\n" + l.map(v => "• " + v.violation_id + " · " + (v.violation_type || "–") + " · " + (v.plate_number || "unread") + " · " + v.review_status).join("\n") : "No violations are recorded yet." };
    },

    async "report.generate"(a) {
      await fresh(); const P = a.period;
      const d = DB.detections.filter(x => inPeriod(Date.parse(x.timestamp), P)), v = DB.violations.filter(x => inPeriod(vioMs(x), P));
      const csv = r => r.map(c => '"' + String(c == null ? "" : c).replace(/"/g, '""') + '"').join(",");
      const rows = [["VERITAS traffic report", P, new Date().toISOString()], [], ["VIOLATIONS"], ["violation_id", "plate", "type", "date", "time(UTC)", "location", "camera", "status", "reviewer", "remarks"]]
        .concat(v.map(x => [x.violation_id, x.plate_number, x.violation_type, x.date, x.time, x.location, x.camera_id, x.review_status, x.reviewer, x.remarks]))
        .concat([[], ["DETECTIONS"], ["detection_id", "time", "camera", "plate", "vehicle_conf", "plate_conf"]])
        .concat(d.map(x => [x.detection_id, x.timestamp, x.camera_id, x.plate_number, x.leanbot_confidence, x.plate_confidence]));
      const url = URL.createObjectURL(new Blob([rows.map(csv).join("\n")], { type: "text/csv" })), l = document.createElement("a");
      l.href = url; l.download = "veritas-report-" + P + "-" + localDay(Date.now()) + ".csv"; document.body.appendChild(l); l.click(); l.remove(); setTimeout(() => URL.revokeObjectURL(url), 4000);
      audit("report.generate", P);
      return { ok: true, text: "Report downloaded (**" + l.download + "**): " + v.length + " violation(s) and " + d.length + " detection(s) from the Google Sheet." };
    },

    async "monitoring.start"() {
      MON.paused = false; MON.active = true; await go("live"); render(); await load().catch(() => {});
      clearInterval(MON.timer); MON.timer = setInterval(() => { if (MON.active && location.hash === "#live" && !document.hidden && !$("#dlg").open) load(); }, 4000);
      const want = CAMERAS.filter(c => (camSel || "both") === "both" || String(c.slot) === camSel);
      for (let i = 0; i < 8 && want.some(c => camInfo(c).stream && !streamOK[c.slot]); i++) await wait(500);
      audit("monitoring.start", "live");
      return { ok: true, text: "Live monitoring is **on** (refreshing every 4 s).\n" + want.map(c => { const hasUrl = !!camInfo(c).stream; return "• " + c.name + ": " + (!hasUrl ? "no video address configured yet" : streamOK[c.slot] ? "video receiving" : "no video yet") + "; backend says " + camStatus(c); }).join("\n") };
    },
    async "monitoring.stop"() {
      if (!MON.active && !MON.paused) return { ok: true, text: "Live monitoring was already off." };
      MON.active = false; MON.paused = true; clearInterval(MON.timer); MON.timer = 0;
      Object.keys(streamEls).forEach(k => { try { streamEls[k].removeAttribute("src"); } catch (e) {} delete streamEls[k]; });
      if (location.hash === "#live") render();
      audit("monitoring.stop", "live");
      return { ok: true, text: "Live monitoring is **off** in this dashboard: video disconnected, auto-refresh stopped. The camera program itself keeps running and saving detections." };
    }
  };
  const _mount = window.mountStreams;                      // while paused, don't re-attach the video
  window.mountStreams = function () {
    if (!MON.paused) return _mount.apply(this, arguments);
    CAMERAS.forEach(c => { const b = $("#cs" + c.slot); if (b) b.innerHTML = '<div class="mut" style="padding:24px;text-align:center">Monitoring is off. Say “start live monitoring” to reconnect.</div>'; });
  };

  /* ---------- server-side (confirmed) actions ---------- */
  async function serverAction(item, said) {
    if (!backendOk()) return { ok: false, text: "The Google Sheet is unreachable, so nothing was changed." };
    const a = item.args; let conf;
    if (item.tool === "feed.clear") {
      const cid = a.camera === "all" ? "" : (CAMERAS.find(c => String(c.slot) === a.camera) || {}).id, n = DB.detections.filter(d => !cid || d.camera_id === cid).length;
      conf = await ask({ title: "Clear Latest detections" + (cid ? " (" + camName(a.camera) + ")" : " (all cameras)") + "?", body: "This hides " + n + " saved detection row" + (n === 1 ? "" : "s") + " from the Latest detections list. <b>Nothing is deleted</b>: detections, violations, vehicles and camera logs stay in the sheet. It is recorded in the audit log.", ok: "Clear feed", cls: "pri" });
    } else if (item.tool === "vehicle.unregister") {
      const v = DB.vehicles.find(x => x.leanbot_id === a.id);
      if (!v) return { ok: false, text: "I couldn't find vehicle **" + a.id + "** in the registry." };
      conf = await ask({ title: "Unregister " + esc(v.plate_number) + "?", body: "Removes " + esc(v.plate_number) + " (" + esc(v.robot_name || v.leanbot_id) + ") from the registry. Past detections and violations stay on record.", ok: "Unregister", cls: "dng" });
    } else {
      const v = DB.violations.find(x => x.violation_id === a.id), ap = item.tool === "violation.approve";
      if (!v) return { ok: false, text: "I couldn't find violation **" + a.id + "** in the records." };
      if (v.review_status !== "Pending") return { ok: false, text: "**" + v.violation_id + "** is already " + v.review_status + ". Reviewed records can't be reviewed again." };
      conf = await ask({ title: (ap ? "Confirm" : "Reject") + " violation " + esc(v.violation_id) + "?", body: (ap ? "This records " + esc(v.violation_type) + " for " + esc(v.plate_number || "an unread plate") + " as officially confirmed." : "This dismisses the AI's detection. A remark explaining why is required."), ok: ap ? "Confirm violation" : "Reject violation", cls: ap ? "dng" : "pri", need: !ap });
    }
    if (!conf) return { ok: false, text: "Cancelled. Nothing was changed." };
    ADMIN = conf.reviewer || ADMIN;
    try {
      await call("agent/exec", { tool: item.tool, args: a, ticket: item.ticket, confirmed: true, reviewer: conf.reviewer, remarks: conf.remarks, said: said });
    } catch (e) { await load().catch(() => {}); return { ok: false, text: e.status === 409 ? "Someone already handled this: " + e.message : "The server refused it: " + e.message }; }
    await load().catch(() => {});
    return { ok: true, text: ({ "feed.clear": "Latest detections cleared. Records were kept.", "vehicle.unregister": "Vehicle **" + a.id + "** unregistered.", "violation.approve": "Violation **" + a.id + "** confirmed.", "violation.reject": "Violation **" + a.id + "** rejected." })[item.tool] + " Logged in the audit trail." };
  }

  async function runCall(item, said) {
    const w = sys(PROGRESS[item.tool] ? PROGRESS[item.tool](item.args) : item.tool);
    let r;
    try {
      if (item.server) r = await serverAction(item, said);
      else if (item.risk === "moderate") {
        const c = await ask({ title: item.tool === "monitoring.start" ? "Start live monitoring?" : "Stop live monitoring?", body: item.tool === "monitoring.start" ? "Opens Live AI Monitoring, connects the camera video and refreshes every 4 seconds." : "Disconnects the camera video and stops auto-refresh in this dashboard. The camera program keeps running and saving detections.", ok: item.tool === "monitoring.start" ? "Start" : "Stop", cls: "pri" });
        r = c ? await EXEC[item.tool](item.args) : { ok: false, text: "Cancelled. Nothing was changed." };
      } else r = await EXEC[item.tool](item.args);
    } catch (e) { r = { ok: false, text: "That failed: " + (e && e.message || e) }; }
    w.remove(); msg((r.ok ? "" : "⚠ ") + r.text, "a"); return r;
  }

  /* ---------- entry: same path for typed and spoken text ---------- */
  const CMD = /^\s*(please\s+|can you\s+|could you\s+)?(veritas[ ,:!]*)?(open|show|go|take me|navigate|switch|change|select|run|start|stop|pause|resume|clear|generate|create|make|download|export|find|search|filter|check|confirm|approve|reject|unregister|remove|delete|view|display|list|bring|only|turn|connect|disconnect|refresh|reload|pull up|give me|mark|start it|stop it)\b/i;
  const wantsAgent = t => CMD.test(t) || /[^\x00-\x7F]/.test(t) || (typeof LANG !== "undefined" && LANG !== "auto" && LANG !== "en");

  async function route(text, fallback) {
    if (!wantsAgent(text) || !READY) return fallback(text);
    if (!document.querySelector("#nb") ) return fallback(text);
    const um = msg(text, "u"), tb = msg('<span class="think"><i></i><i></i><i></i><span class="tl">Understanding your command…</span></span>', "a t");
    let plan;
    try {
      plan = await call("agent", { messages: AH.concat([{ role: "user", content: text }]), lang: LANG, tzOffsetMin: new Date().getTimezoneOffset(),
        state: { page: curPage, camera: camSel || "both", vfilter: vF, monitoring: MON.active, selected: selV || "" } }, 60000);
    } catch (e) { tb.remove(); um.remove(); if (e.status === 401 || e.status === 403) sys("Commands are unavailable: " + e.message); return fallback(text); }
    tb.remove();
    if (plan.intent !== "command") { um.remove(); return fallback(text); }          // a question: the existing assistant answers it
    AH.push({ role: "user", content: text });
    if (!plan.calls || !plan.calls.length) { const s = plan.say || "I can't do that from here."; msg(s, "a"); AH.push({ role: "assistant", content: s }); AH = AH.slice(-8); return; }
    const done = [];
    for (const item of plan.calls) {
      const r = await runCall(item, text); done.push((r.ok ? "Done: " : "Failed: ") + item.tool + " " + JSON.stringify(item.args));
      if (!r.ok) break;                                                                // stop the chain at the first failure
    }
    const summary = done.join("; "); AH.push({ role: "assistant", content: summary }); AH = AH.slice(-8);
    try { HIST.push({ role: "user", content: text }, { role: "assistant", content: summary }); HIST = HIST.slice(-10); } catch (e) {}
  }

  /* ---------- voice: push-to-talk. The transcript goes through the SAME form submit, so the same routing, permissions and confirmations apply.
     A spoken command can never confirm anything: confirmation dialogs need a click. ---------- */
  function initVoice() {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition, form = $("#cf");
    if (!SR || !form || $("#mic")) return;
    const b = document.createElement("button"); b.type = "button"; b.id = "mic"; b.title = "Speak a command (say “VERITAS, …”)"; b.setAttribute("aria-label", "Voice command"); b.textContent = "🎤";
    form.insertBefore(b, form.querySelector("button")); let rec = null;
    const LM = { en: "en-US", fil: "fil-PH", vi: "vi-VN", es: "es-ES", fr: "fr-FR", de: "de-DE", ja: "ja-JP", ko: "ko-KR", zh: "zh-CN", pt: "pt-PT", ar: "ar-SA" };
    b.onclick = () => {
      if (rec) { rec.stop(); return; }
      rec = new SR(); rec.lang = LM[LANG] || navigator.language || "en-US"; rec.interimResults = false; rec.maxAlternatives = 1;
      b.classList.add("on"); b.textContent = "⏺";
      rec.onresult = e => { let t = (e.results[0] && e.results[0][0] && e.results[0][0].transcript || "").trim().replace(/^(hey\s+)?veritas[\s,.:!]*/i, ""); if (!t) return; $("#ci").value = t; form.requestSubmit ? form.requestSubmit() : form.dispatchEvent(new Event("submit", { cancelable: true })); };
      rec.onerror = e => { toast(e.error === "not-allowed" ? "Microphone permission was denied." : "Voice input failed: " + e.error); };
      rec.onend = () => { rec = null; b.classList.remove("on"); b.textContent = "🎤"; };
      try { rec.start(); } catch (e) { rec = null; }
    };
  }
  initVoice();
  /* Take over the chat form's submit (capture phase, so admin.html needs no edit besides loading this file).
     Anything that is not a command goes straight to the original chatAsk, exactly as before. */
  document.addEventListener("submit", function (e) {
    if (!e.target || e.target.id !== "cf") return;
    const inp = $("#ci"), v = inp && inp.value.trim(); if (!v) return;
    e.preventDefault(); e.stopImmediatePropagation(); inp.value = "";
    route(v, chatAsk);
  }, true);
  window.VeritasAgent = { route: route, state: MON, tools: EXEC };
})();
