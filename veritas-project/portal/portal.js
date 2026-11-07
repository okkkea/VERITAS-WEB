/* VERITAS Driver Portal: shared client code (API calls, session, small helpers). */
const PORTAL_API = "https://script.google.com/macros/s/AKfycbygrbOpLjmZEbl7ClK6fmVO0_K7kH8slpUff5PJZK-9XUSFyLRxgS0mfHEWw1V-0oQIWA/exec"; // same Web app URL as admin.html
const V = (() => {
  const KEY = "veritas.portal.token";
  const store = { get: () => { try { return sessionStorage.getItem(KEY) || ""; } catch (e) { return ""; } }, set: t => { try { sessionStorage.setItem(KEY, t); } catch (e) {} }, clear: () => { try { sessionStorage.removeItem(KEY); } catch (e) {} } };
  const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const money = (n, cur) => n == null ? "Pending assessment" : new Intl.NumberFormat("en-PH", { style: "currency", currency: cur || "PHP" }).format(n);
  const dt = (iso, o) => { const d = new Date(iso); return isNaN(d) ? "-" : d.toLocaleString("en-PH", o || { dateStyle: "medium", timeStyle: "short" }); };
  const date = iso => dt(iso, { dateStyle: "medium" }), time = iso => dt(iso, { timeStyle: "short" });
  const plate = (p, big) => `<span class="plate${big ? " lg" : ""}">${esc(p || "UNREAD")}</span>`;
  const BADGE = { Unpaid: "bad", "Pending Payment": "warn", Paid: "ok", Disputed: "info", Waived: "mute", Verified: "ok", Pending: "warn", Rejected: "bad", "Under Review": "warn", Failed: "bad", Cancelled: "mute", Expired: "mute", Open: "info", Upheld: "bad", Active: "ok", "Pending Verification": "warn" };
  const badge = s => `<span class="b b-${BADGE[s] || "mute"}">${esc(s)}</span>`;
  const METHOD = { gcash: "GCash", maya: "Maya", online_banking: "Online banking" };

  async function api(path, body, opts) {
    const c = new AbortController(), to = setTimeout(() => c.abort(), 45000);
    try {
      const r = await fetch(PORTAL_API, { method: "POST", signal: c.signal, headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify({ ...(body || {}), path: "portal/" + path, token: store.get() }) });
      const j = await r.json();
      if (j && j.error) {
        const e = new Error(j.error); e.status = j.status; e.code = j.code; e.field = j.field;
        if (j.code === "auth" && !(opts && opts.noRedirect)) { store.clear(); location.href = "login.html?expired=1&next=" + encodeURIComponent(location.pathname.split("/").pop() + location.hash); }
        throw e;
      }
      return j;
    } catch (e) { if (e.name === "AbortError") throw new Error("The system took too long to answer. Please try again."); if (e instanceof TypeError) throw new Error("Cannot reach the system. Check your connection and try again."); throw e; }
    finally { clearTimeout(to); }
  }
  function toast(t, bad) { let e = document.getElementById("toast"); if (!e) { e = document.createElement("div"); e.id = "toast"; e.className = "toast"; e.setAttribute("role", "status"); document.body.appendChild(e); }
    e.textContent = t; e.className = "toast show" + (bad ? " bad" : ""); clearTimeout(e._t); e._t = setTimeout(() => e.classList.remove("show"), 3200); }
  function say(el, text, ok) { el.textContent = text || ""; el.className = "msg" + (text ? " show" : "") + (ok ? " ok" : ""); }
  async function busy(btn, label, fn) { const old = btn.textContent; btn.disabled = true; btn.textContent = label; try { return await fn(); } finally { btn.disabled = false; btn.textContent = old; } }
  const qs = k => new URLSearchParams(location.search).get(k);
  const safeNext = n => (/^[a-z0-9\-]+\.html(#[\w\/\-]*)?$/i.test(n || "") ? n : "app.html");
  return { api, store, esc, money, dt, date, time, plate, badge, toast, say, busy, qs, safeNext, METHOD };
})();
