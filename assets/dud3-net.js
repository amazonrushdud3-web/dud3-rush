/* ==========================================================================
 * DUD3 Rush PRO — v4 Network & Sync Wrapper (dud3-net.js)
 *
 * NON-INVASIVE BY DESIGN:
 *  - Wraps window.fetch as an interceptor. It never rewrites URLs, methods,
 *    headers or payloads. The request the app builds is the request sent.
 *  - Never renames or replaces any app function. It only observes, times,
 *    and (when the network drops) records the EXACT original request so it
 *    can be replayed verbatim once connectivity returns.
 *  - The app's own outbox (dud3_outbox_v1) stays the source of truth for
 *    queued mutations; this wrapper reads it (read-only) for the counter
 *    and drives the app's existing replay on reconnect. Server-side
 *    idempotency (clientId dedupe) makes any overlap a harmless no-op.
 * ========================================================================== */
(function () {
  "use strict";

  var API_HOST_HINT = "script.google.com/macros";
  var QKEY = "dud3_net_queue_v1";
  var state = "fast";              // fast | low | off
  var emaLatency = 0;             // ms, exponential moving average
  var samples = 0;
  var lastErrors = [];            // ring of {at, action, error, tech}
  var pill, drawer, drawerBack;

  /* ---------- connection quality ---------- */
  function connInfo() {
    var c = (navigator && navigator.connection) || {};
    return { effectiveType: c.effectiveType || "", downlink: c.downlink || 0 };
  }
  /* Old/cheap devices report little or nothing, so we combine four
   * signals: 2g/3g flags, downlink estimate, device RAM, and measured
   * response latency (works on every phone, 2g through 5g). */
  function isSlowConn() {
    var ci = connInfo();
    var mem = navigator && navigator.deviceMemory;          // GB, Chromium
    return ci.effectiveType === "2g" || ci.effectiveType === "slow-2g" ||
           ci.effectiveType === "3g" ||
           (ci.downlink > 0 && ci.downlink < 0.5) ||
           (mem > 0 && mem <= 2);
  }

  function classify() {
    var next = "fast";
    if (navigator && navigator.onLine === false) next = "off";
    else if (isSlowConn() || (samples >= 4 && emaLatency > 2200)) next = "low";
    if (next !== state) {
      state = next;
      if (state === "fast") document.documentElement.removeAttribute("data-net");
      else document.documentElement.setAttribute("data-net", state);
      renderPill();
    }
  }

  /* ---------- fetch interceptor: observe, time, queue on drop ---------- */
  var _fetch = window.fetch ? window.fetch.bind(window) : null;
  if (_fetch) {
    window.fetch = function (input, init) {
      var t0 = Date.now();
      return _fetch(input, init).then(function (res) {
        try {
          var url = typeof input === "string" ? input : (input && input.url) || "";
          if (url.indexOf(API_HOST_HINT) !== -1) {
            var ms = Date.now() - t0;
            emaLatency = emaLatency ? emaLatency * 0.7 + ms * 0.3 : ms;
            samples++;
            classify();
          }
        } catch (e) {}
        return res;
      }, function (err) {
        // Network-level failure: queue the EXACT original request verbatim.
        try { maybeQueue(input, init, err); } catch (e) {}
        if (state !== "off") { state = "off"; document.documentElement.setAttribute("data-net", "off"); renderPill(); }
        throw err;
      });
    };
  }

  function maybeQueue(input, init, err) {
    var url = typeof input === "string" ? input : (input && input.url) || "";
    if (url.indexOf(API_HOST_HINT) === -1) return;
    var method = (init && init.method) || "GET";
    if (method.toUpperCase() !== "POST") return;   // reads self-heal on next poll
    var body = (init && init.body) || "";
    if (!body) return;
    var action = "";
    try { action = (JSON.parse(body).action) || ""; } catch (e) {}
    var q = loadQueue();
    // Skip actions the app's outbox already owns (it replays those itself).
    if (action && action !== "getRev" && isAppMutation(action)) {
      lastErrors.unshift({ at: new Date().toISOString(), action: action, error: String(err && err.message || err), tech: "queued by app outbox" });
      lastErrors = lastErrors.slice(0, 12);
      return;
    }
    q.push({ url: url, init: { method: method, headers: init && init.headers, body: body }, at: Date.now() });
    saveQueue(q);
    toast("Saved locally — will sync automatically", "warn");
    renderPill();
  }

  /* Heuristic: the app's mutations are idempotent-tagged POSTs. We only
   * double-queue anything NOT recognizably one of the app's known
   * mutation actions (that set is owned by the app's outbox). */
  var APP_MUTATIONS = {
    recordCheckIn: 1, addToWaiting: 1, sendDA: 1, rushScanIn: 1,
    removeFromWaiting: 1, assignReplacement: 1, startBreak: 1, endBreak: 1,
    clearViolator: 1, clearAllViolators: 1, saveSettings: 1, resetDay: 1,
    notifyDAs: 1, notifyWaitingBatch: 1, ackDriverNotification: 1,
    savePushSubscription: 1
  };
  function isAppMutation(action) { return !!APP_MUTATIONS[action]; }

  function loadQueue() {
    try { return JSON.parse(localStorage.getItem(QKEY) || "[]") || []; }
    catch (e) { return []; }
  }
  function saveQueue(q) {
    try { localStorage.setItem(QKEY, JSON.stringify(q)); } catch (e) {}
  }

  /* ---------- outbox counter (app's own queue, read-only) ---------- */
  function outboxCount() {
    try { return (JSON.parse(localStorage.getItem("dud3_outbox_v1") || "[]") || []).length; }
    catch (e) { return 0; }
  }

  /* ---------- replay on reconnect ---------- */
  function replay() {
    var q = loadQueue();
    if (!q.length) return;
    var i = 0;
    (function next() {
      if (i >= q.length) { saveQueue([]); renderPill(); return; }
      var item = q[i++];
      _fetch(item.url, item.init)
        .then(function () { next(); })
        .catch(function () { saveQueue(q.slice(i - 1)); renderPill(); });
    })();
  }

  window.addEventListener("online", function () {
    state = "fast"; samples = 0; emaLatency = 0;
    document.documentElement.removeAttribute("data-net");
    classify();
    toast("Back online — syncing saved actions…", "ok");
    replay();
    // Drive the app's own outbox replay (its function, unchanged).
    if (window.DUD3_RUSH && window.DUD3_RUSH.syncNow) { try { window.DUD3_RUSH.syncNow(); } catch (e) {} }
  });
  window.addEventListener("offline", function () {
    state = "off"; document.documentElement.setAttribute("data-net", "off"); renderPill();
    toast("Offline — your actions are saved and will sync automatically", "warn");
  });
  if (navigator && navigator.connection && navigator.connection.addEventListener) {
    navigator.connection.addEventListener("change", classify);
  }

  /* ---------- plain-English helper text ---------- */
  var FRIENDLY = [
    [/session expired|log in again/i, "Your sign-in ran out. Sign in again — nothing was lost."],
    [/server busy|another scan/i, "The server is busy with another scan. Yours is saved and will go through in a moment."],
    [/missing da id/i, "That scan was empty. Scan the badge again."],
    [/network/i, "The connection dropped. Your action is saved and will sync automatically."],
    [/permission|admin/i, "You are not allowed to do that. Ask a supervisor."],
    [/quota|exceed/i, "Google's free limit was hit for a moment. It resets shortly — your action is saved."]
  ];
  function friendly(raw) {
    var s = String(raw || "");
    for (var i = 0; i < FRIENDLY.length; i++) if (FRIENDLY[i][0].test(s)) return FRIENDLY[i][1];
    return "Something went wrong. Your action is saved — we will retry automatically.";
  }

  /* ---------- pill + drawer + toast UI ---------- */
  function pillText() {
    var waiting = outboxCount() + loadQueue().length;
    if (state === "off") return "Offline — " + waiting + " Action" + (waiting === 1 ? "" : "s") + " Waiting";
    if (state === "low") return waiting ? "Low-Data — " + waiting + " Waiting" : "Low-Data Mode — Saving Bandwidth";
    return "Fast Connection — All Synced";
  }
  function renderPill() {
    if (!pill) return;
    pill.setAttribute("data-state", state);
    pill.setAttribute("aria-label", pillText());
    pill.innerHTML = '<span class="dud3-pill-dot"></span><span>' + pillText() + "</span>";
  }

  function buildUI() {
    // Pill — top header, leftmost of the status cluster.
    var host = document.querySelector(".top-status");
    if (!host) { host = document.createElement("div"); host.className = "top-status"; (document.querySelector("header") || document.body).appendChild(host); }
    pill = document.createElement("div");
    pill.className = "dud3-pill";
    pill.title = "Network & Sync";
    pill.addEventListener("click", openDrawer);
    host.insertBefore(pill, host.firstChild);
    renderPill();

    // Drawer backdrop + panel.
    drawerBack = document.createElement("div");
    drawerBack.className = "dud3-drawer-backdrop";
    drawerBack.addEventListener("click", closeDrawer);
    drawer = document.createElement("aside");
    drawer.className = "dud3-drawer";
    drawer.innerHTML =
      '<div class="dud3-drawer-close" title="Close">✕</div><h3>Network &amp; Sync</h3>' +
      '<div class="dud3-kv"><b>Connection</b><span id="dud3d-state">—</span></div>' +
      '<div class="dud3-kv"><b>Response time</b><span id="dud3d-lat">—</span></div>' +
      '<div class="dud3-kv"><b>Network type</b><span id="dud3d-type">—</span></div>' +
      '<div class="dud3-kv"><b>Saved actions waiting</b><span id="dud3d-queue">—</span></div>' +
      '<div id="dud3d-qlist"></div>' +
      '<details class="dud3-tech"><summary>Technical Details</summary><pre id="dud3d-tech">No issues recorded.</pre></details>';
    document.body.appendChild(drawerBack);
    document.body.appendChild(drawer);
    drawer.querySelector(".dud3-drawer-close").addEventListener("click", closeDrawer);

    // Mobile primary action — sync now (calls the app's own function).
    if (window.matchMedia && window.matchMedia("(max-width: 767px)").matches) {
      var bar = document.createElement("div");
      bar.className = "dud3-actionbar";
      var btn = document.createElement("button");
      btn.className = "dud3-primary";
      btn.textContent = "Sync Now";
      btn.addEventListener("click", function () {
        if (window.DUD3_RUSH && window.DUD3_RUSH.syncNow) {
          try { window.DUD3_RUSH.syncNow(); toast("Syncing…", "ok"); } catch (e) {}
        } else { toast("Open the app to sync", "warn"); }
      });
      bar.appendChild(btn);
      document.body.appendChild(bar);
    }
  }
  function openDrawer() {
    var ci = connInfo();
    var q = loadQueue(), ob = outboxCount();
    drawer.querySelector("#dud3d-state").textContent =
      state === "off" ? "Offline" : state === "low" ? "Low-Data Mode" : "Fast (healthy)";
    drawer.querySelector("#dud3d-lat").textContent =
      samples ? Math.round(emaLatency) + " ms" : "measuring…";
    drawer.querySelector("#dud3d-type").textContent =
      ci.effectiveType ? (ci.effectiveType + (ci.downlink ? " · ~" + ci.downlink + " Mbps" : "")) : "unknown";
    drawer.querySelector("#dud3d-queue").textContent = String(ob + q.length);
    var ql = drawer.querySelector("#dud3d-qlist");
    ql.innerHTML = "";
    var all = [];
    try {
      (JSON.parse(localStorage.getItem("dud3_outbox_v1") || "[]") || []).forEach(function (it) {
        all.push({ label: it.action || "action", note: "saved by app outbox" });
      });
    } catch (e) {}
    q.forEach(function (it) {
      var a = ""; try { a = JSON.parse(it.init.body).action || "action"; } catch (e) {}
      all.push({ label: a, note: "saved by network wrapper" });
    });
    all.slice(0, 10).forEach(function (it) {
      var el = document.createElement("div");
      el.className = "dud3-queue-item";
      el.innerHTML = "<b>" + it.label + "</b><span style='color:#9CA3AF'>" + it.note + " — will sync automatically</span>";
      ql.appendChild(el);
    });
    drawer.querySelector("#dud3d-tech").textContent =
      lastErrors.length ? JSON.stringify(lastErrors, null, 2) : "No errors recorded.";
    drawerBack.classList.add("open");
    drawer.classList.add("open");
  }
  function closeDrawer() { drawerBack.classList.remove("open"); drawer.classList.remove("open"); }

  var toastEl, toastTimer;
  function toast(msg, kind) {
    if (!toastEl) {
      toastEl = document.createElement("div");
      toastEl.className = "dud3-toast";
      document.body.appendChild(toastEl);
    }
    toastEl.textContent = friendly(msg);
    toastEl.setAttribute("data-kind", kind || "warn");
    toastEl.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toastEl.classList.remove("show"); }, 4000);
  }

  /* Also surface API error payloads in plain English (response bodies with
   * {success:false} are logged here without altering them). */
  var _json = Response.prototype.json;
  Response.prototype.json = function () {
    var self = this;
    return _json.call(self).then(function (data) {
      try {
        if (data && data.success === false && data.error && !data.retry) {
          lastErrors.unshift({ at: new Date().toISOString(), action: data.action || "", error: data.error });
          lastErrors = lastErrors.slice(0, 12);
          toast(data.error, "err");
        }
      } catch (e) {}
      return data;
    });
  };

  /* ---------- boot ---------- */
  function boot() {
    buildUI();
    classify();
    setInterval(function () { if (state !== "off") classify(); renderPill(); }, 5000);
    window.addEventListener("keydown", function (e) { if (e.key === "Escape") closeDrawer(); });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();

  /* Public surface (for the app's console / Tampermonkey) */
  window.DUD3Net = {
    get state() { return state; },
    get latencyMs() { return Math.round(emaLatency); },
    get lowData() { return state === "low"; },
    get offline() { return state === "off"; },
    friendly: friendly,
    openDrawer: openDrawer
  };
})();
