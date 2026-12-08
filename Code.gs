/**
 * ============================================================================
 * DUD3 RUSH PRO & ANOW DISPATCH — UNIFIED BACKEND (Code.gs)  v3.6
 * Serves the Yard Marshal app (index.html) and the Driver Hub (driver.html).
 * Timezone: Asia/Dubai (UTC+04:00)
 *
 * v3.6 (2026-12-07):
 *   UNIFIED SINGLE-ROW SCAN SHEET
 *   - Merged Scan Log into Master_Dispatch (1 row per DA ID per day).
 *   - Reuses each DA's single daily row until end of day; records every scan
 *     timestamp & status in a Google Sheets dropdown ("Scan History", col L),
 *     backed by "Turns" (col M) and hidden "History Log" (col N).
 *   NOTIFICATIONS AUTO-CLEANUP & FAILURE AUDIT
 *   - After web push delivery (outside lock), succeeded rows are automatically
 *     deleted from Driver_Notifications; failed deliveries update the row with
 *     DA ID, Notified Time, and Status = "UNSUCCESSFUL" (+ reason).
 *   - Active in-app Driver Hub alerts stay cached so Acknowledge still works.
 *   VIOLATOR & BREAK RULES
 *   - Violators scanned on Waiting are cleared from Violations_List across all
 *     linked IDs and their stale Sent Time is wiped so they are never re-added
 *     until they violate again on a future batch.
 *   - Blocks unauthorized direct Waiting scans (absent/unchecked DAs) and
 *     blocks Waiting/Send/Receive scans for DAs on scheduled or manual Break.
 *   SPEED & CONCURRENCY (20–30+ SCANS/MIN)
 *   - Idempotency cache write + SpreadsheetApp.flush() execute strictly inside
 *     the script lock before release; failed/retry responses are never cached.
 *   - Cached roster index (1-row live reads), cached active violators, cached
 *     active manual breaks, and cached active notifications cut lock time.
 *   - Defaults: 15m pre-wave, 30m post-wave grace, 25 batch size, 15m entry.
 * ============================================================================
 */

var MASTER_SHEET_URL = "https://docs.google.com/spreadsheets/d/1xmoLxFOyKipL7acCXu9ZG90d1nDpSag7xdkfP0v9wGQ/edit";
var TIMEZONE = "Asia/Dubai";
var BACKEND_VERSION = "v2026.12.08-v4.6-instantsync";
var BREAK_RETURN_BATCH = "DA's from Break";
var SESSION_TTL_MS = 14 * 24 * 3600 * 1000; // 14 days
var DAY_DATA_TTL_SEC = 10;                   // shared Driver Hub snapshot
var DAY_DATA_STALE_SEC = 4;                  // after a scan, Driver Hub may see data up to this old
var ROSTER_SNAPSHOT_TTL_SEC = 90;            // serve matching-version snapshot up to 90s (zero sheet reads)
var ROSTER_SNAPSHOT_STALE_SEC = 25;          // serve stale only while another request rebuilds
var NOTIF_SCAN_ROWS = 3000;                  // Driver_Notifications tail read cap
var HISTORY_SEP = "\n";

// Master_Dispatch columns (0-based) — Unified single row per DA per day + Scan History dropdown
var D = {
  DATE: 0, ID: 1, NAME: 2, YM: 3, BATCH: 4, SENT: 5, RUSH: 6, MIN: 7,
  OFD: 8, DWELL: 9, WAIT: 10, HISTORY_DD: 11, TURNS: 12, HISTORY_LOG: 13
};
var DISPATCH_HEADERS = [
  "Date", "DA ID", "DA Name", "YM Name", "Batch Name", "Sent Time",
  "Rush Scan IN", "Min to Scan IN", "OFD Time", "Dwell Min", "WaitTime",
  "Scan History", "Turns", "History Log"
];
var DISPATCH_COLS = DISPATCH_HEADERS.length;

// Daily roster tab ("07 DEC") columns (0-based)
var R = { ID: 0, NAME: 1, SERVICE: 2, WAVE: 3, SHIFT_END: 4, DSP: 5, STATUS: 6, SCAN: 7, B1: 8, B2: 9, REASON: 10, COMMENT: 11, REPL: 12 };

/* ============================================================================
 * ENTRY POINTS
 * ========================================================================= */
function doGet(e) {
  if (!e || !e.parameter || (!e.parameter.action && !e.parameter.payload)) {
    try {
      return HtmlService.createHtmlOutputFromFile("index")
        .setTitle("DUD3 Rush PRO & ANOW Dispatch")
        .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL)
        .addMetaTag("viewport", "width=device-width, initial-scale=1.0, viewport-fit=cover");
    } catch (htmlErr) {
      return handleAction("ping", {});
    }
  }
  var action = e.parameter.action || "ping";
  var payload = {};
  if (e.parameter.payload) {
    try { payload = JSON.parse(e.parameter.payload); } catch (err) { payload = {}; }
  } else {
    payload = e.parameter;
  }
  if (e.parameter.clientId && !payload.clientId) payload.clientId = e.parameter.clientId;
  if (e.parameter.token && !payload.token) payload.token = e.parameter.token;
  return handleAction(action, payload);
}

function doPost(e) {
  var action = "ping";
  var payload = {};
  try {
    if (e && e.postData && e.postData.contents) {
      var body = JSON.parse(e.postData.contents);
      action = body.action || (e.parameter && e.parameter.action) || "ping";
      payload = body.payload || body;
      if (body.clientId && payload && !payload.clientId) payload.clientId = body.clientId;
      if (body.token && payload && !payload.token) payload.token = body.token;
    } else if (e && e.parameter) {
      action = e.parameter.action || "ping";
      payload = e.parameter;
    }
  } catch (err) {
    action = (e && e.parameter && e.parameter.action) || "ping";
    payload = (e && e.parameter) ? e.parameter : {};
  }
  return handleAction(action, payload);
}

/**
 * Action table. auth: "none" (public) | "user" (any logged-in account) | "admin".
 * lock: takes the global script lock. mutates: clears caches afterwards and is
 * de-duplicated by clientId (safe to retry).
 */
var ACTIONS = {
  ping:                   { fn: doPing,                  auth: "none" },
  getDaStatus:            { fn: doGetDaStatus,           auth: "none" },
  getRushRoster:          { fn: doGetRushRosterAction,   auth: "none" },
  authLogin:              { fn: doAuthLogin,             auth: "none" },
  authCheckSession:       { fn: doAuthCheckSession,      auth: "none" },
  authLogout:             { fn: doAuthLogout,            auth: "none" },
  ackDriverNotification:  { fn: doAckDriverNotification, auth: "none", lock: true, mutates: true },
  savePushSubscription:   { fn: doSavePushSubscription,  auth: "none", lock: true },

  getRoster:              { fn: doGetRoster,             auth: "user" },
  getRev:                 { fn: doGetRev,                auth: "user" },
  deviceHeartbeat:        { fn: doDeviceHeartbeat,       auth: "user" },
  forceSync:              { fn: doForceSync,             auth: "user" },
  recordCheckIn:          { fn: doRecordCheckIn,         auth: "user", lock: true, mutates: true },
  addToWaiting:           { fn: doAddToWaiting,          auth: "user", lock: true, mutates: true },
  sendDA:                 { fn: doSendDA,                auth: "user", lock: true, mutates: true },
  rushScanIn:             { fn: doRushScanIn,            auth: "user", lock: true, mutates: true },
  removeFromWaiting:      { fn: doRemoveFromWaiting,     auth: "user", lock: true, mutates: true },
  assignReplacement:      { fn: doAssignReplacement,     auth: "user", lock: true, mutates: true },
  startBreak:             { fn: doStartBreak,            auth: "user", lock: true, mutates: true },
  endBreak:               { fn: doEndBreak,              auth: "user", lock: true, mutates: true },
  clearViolator:          { fn: doClearViolator,         auth: "user", lock: true, mutates: true },
  clearAllViolators:      { fn: doClearAllViolators,     auth: "user", lock: true, mutates: true },
  saveSettings:           { fn: doSaveSettings,          auth: "user", lock: true, mutates: true },
  resetDay:               { fn: doResetDay,              auth: "user", lock: true, mutates: true },
  notifyDAs:              { fn: doNotifyDAs,             auth: "user", lock: true, mutates: true },
  notifyWaitingBatch:     { fn: doNotifyWaitingBatch,    auth: "user", lock: true, mutates: true },

  adminListUsers:         { fn: doAdminListUsers,        auth: "admin" },
  adminListDevices:       { fn: doAdminListDevices,      auth: "admin" },
  adminCreateUser:        { fn: doAdminCreateUser,       auth: "admin", lock: true, mutates: true },
  adminSetUserActive:     { fn: doAdminSetUserActive,    auth: "admin", lock: true, mutates: true },
  adminResetUserPassword: { fn: doAdminResetUserPassword, auth: "admin", lock: true, mutates: true },
  adminDeleteUser:        { fn: doAdminDeleteUser,       auth: "admin", lock: true, mutates: true },
  adminUpdateSheet:       { fn: doAdminUpdateSheet,      auth: "admin", lock: true, mutates: true }
};

function readIdemReplay(cache, idemKey) {
  if (!idemKey || !cache) return null;
  var raw = null;
  try { raw = cache.get(idemKey); } catch (e) { return null; }
  if (!raw) return null;
  try {
    var parsed = JSON.parse(raw);
    if (parsed && parsed.success === true && !parsed.retry) {
      parsed.idempotentReplay = true;
      return parsed;
    }
  } catch (e) {}
  return null;
}

function handleAction(action, payload) {
  payload = payload || {};
  var spec = ACTIONS[action];
  if (!spec) return jsonOut({ success: false, action: action, error: "Unknown action: " + action });

  var session = null;
  if (spec.auth !== "none") {
    session = resolveAuthSession(payload.token);
    if (!session) return jsonOut({ success: false, authError: true, error: "Session expired. Please log in again." });
    if (spec.auth === "admin" && session.role !== "admin") return jsonOut({ success: false, error: "Admin permission required." });
  }

  // Idempotent replay fast path: same clientId returns the first completed result.
  var cache = scriptCache();
  var cid = payload.clientId ? String(payload.clientId).trim() : "";
  var idemKey = (cid && spec.mutates) ? "idem_" + cid : "";
  var prior = readIdemReplay(cache, idemKey);
  if (prior) return jsonOut(prior);

  var lock = null;
  if (spec.lock) {
    lock = LockService.getScriptLock();
    if (!lock.tryLock(12000)) {
      return jsonOut({ success: false, retry: true, errors: ["Server busy processing another scan. Retrying..."] });
    }
  }

  // ctx.push collects web-push messages; sent AFTER the lock is released.
  var ctx = { session: session, push: [] };
  var output = null, ss = null;
  var isReplay = false;
  try {
    if (lock) {
      var done = readIdemReplay(cache, idemKey);
      if (done) {
        output = done;
        isReplay = true;
      }
    }

    if (!isReplay) {
      ss = getTargetSpreadsheet();
      output = spec.fn(ss, payload, ctx) || {};
      if (output.action === undefined) output.action = action;
      if (output.timestamp === undefined) output.timestamp = fmtNow("yyyy-MM-dd HH:mm:ss");

      var wroteSheet = output.success === true || !!output.attendanceRecorded || !!output.historyLogged;
      if (lock && wroteSheet) {
        SpreadsheetApp.flush();
      }
      if (spec.mutates && wroteSheet) {
        invalidateRosterCache();
      }
      // Store successful completed mutations under clientId BEFORE releasing the lock.
      if (idemKey && cache && output.success === true && !output.retry) {
        try { cache.put(idemKey, JSON.stringify(output), 600); } catch (e) {}
      }
    }
  } catch (ex) {
    output = { success: false, action: action, timestamp: fmtNow("yyyy-MM-dd HH:mm:ss"), error: String(ex) };
  } finally {
    if (lock) { try { lock.releaseLock(); } catch (e) {} }
  }

  if (output.action === undefined) output.action = action;
  if (output.timestamp === undefined) output.timestamp = fmtNow("yyyy-MM-dd HH:mm:ss");

  // Record device telemetry (CacheService only, zero sheet overhead) for Admin monitoring.
  if (session && payload && payload._dev && payload._dev.deviceId) {
    try { recordDeviceTelemetry(payload._dev, session, action, output); } catch (eDev) {}
  }

  // Send web pushes AFTER lock release, then auto-clear succeeded / mark unsuccessful in sheet.
  if (!isReplay && output.success === true && ctx.push.length && ss) {
    try { sendWebPushes(ss, ctx.push); } catch (e) {}
  }
  return jsonOut(output);
}

function doPing() {
  return { success: true, message: "DUD3 Rush PRO Engine Online", serverTime: nowHHMM(), backendVersion: BACKEND_VERSION };
}

/**
 * FAST SYNC HEARTBEAT: one cache read, zero spreadsheet access, no lock.
 * Clients poll every ~1.5s and only pull getRoster when rev changes.
 */
function doGetRev(ss, payload, ctx) {
  return {
    success: true,
    rev: dataVersion(),
    serverTime: nowHHMM(),
    backendVersion: BACKEND_VERSION
  };
}

/* ============================================================================
 * DEVICE MONITORING (CacheService primary + lightweight Properties mirror)
 * Zero spreadsheet writes on heartbeats; offline devices retain last pendingCount.
 * ========================================================================= */
var DEVICE_OFFLINE_MS = 25000;
var DEVICE_PRUNE_MS = 24 * 3600 * 1000;

function readDeviceRegistry() {
  var cache = scriptCache();
  try {
    var raw = cacheGetLarge("dud3_devices_v1");
    if (raw) {
      var parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") return parsed;
    }
  } catch (e) {}
  try {
    var propRaw = PropertiesService.getScriptProperties().getProperty("DUD3_DEVICES_V1");
    if (propRaw) {
      var p2 = JSON.parse(propRaw);
      if (p2 && typeof p2 === "object") {
        cachePutLarge("dud3_devices_v1", propRaw, 21600);
        return p2;
      }
    }
  } catch (e2) {}
  return {};
}

function recordDeviceTelemetry(dev, session, action, output) {
  var devId = str(dev.deviceId);
  if (!devId) return;
  var reg = readDeviceRegistry();
  var nowMs = Date.now();
  var prev = reg[devId] || {};
  var pending = Math.max(0, parseInt(dev.pendingCount, 10) || 0);
  var txStr = str(dev.lastTxAt) || prev.lastTxStr || "";
  if (output && output.success === true && ACTIONS[action] && ACTIONS[action].mutates) {
    txStr = nowHHMMSS();
  }
  var syncStr = (action === "getRoster" && output && output.success === true)
    ? nowHHMMSS()
    : (str(dev.lastSyncAt) || prev.lastSyncStr || nowHHMMSS());
  var nextStatus = str(dev.syncStatus) || (pending > 0 ? "pending" : "online");
  if (output && output.success === false && !output.retry && output.error) nextStatus = "error";

  var changedStatus = (prev.pendingCount !== pending) || (prev.syncStatus !== nextStatus) || !prev.deviceId;
  reg[devId] = {
    deviceId: devId,
    deviceName: str(dev.deviceName) || (session && (session.displayName || session.username)) || devId,
    username: (session && session.username) || prev.username || "",
    role: (session && session.role) || prev.role || "user",
    lastSeenMs: nowMs,
    lastSeenStr: nowHHMMSS(),
    lastSyncStr: syncStr,
    lastTxStr: txStr,
    pendingCount: pending,
    syncStatus: nextStatus,
    lastError: str(dev.lastError) || ""
  };

  // Prune devices unseen for > 24h
  Object.keys(reg).forEach(function(k) {
    if (!reg[k] || (nowMs - (reg[k].lastSeenMs || 0)) > DEVICE_PRUNE_MS) delete reg[k];
  });

  var serialized = JSON.stringify(reg);
  cachePutLarge("dud3_devices_v1", serialized, 21600);

  // Mirror to ScriptProperties only on status/pending change or every 60s to keep writes minimal
  var cache = scriptCache();
  var lastMirror = cache ? cache.get("dud3_dev_mirror_ts") : null;
  if (changedStatus || !lastMirror) {
    try {
      PropertiesService.getScriptProperties().setProperty("DUD3_DEVICES_V1", serialized);
      if (cache) cache.put("dud3_dev_mirror_ts", "1", 60);
    } catch (eM) {}
  }
}

function getMonitoredDevices() {
  var reg = readDeviceRegistry();
  var nowMs = Date.now();
  var out = [];
  Object.keys(reg).forEach(function(k) {
    var d = reg[k];
    if (!d || !d.deviceId) return;
    if ((nowMs - (d.lastSeenMs || 0)) > DEVICE_PRUNE_MS) return;
    var online = (nowMs - (d.lastSeenMs || 0)) <= DEVICE_OFFLINE_MS;
    out.push({
      deviceId: d.deviceId,
      deviceName: d.deviceName || d.deviceId,
      username: d.username || "",
      role: d.role || "user",
      online: online,
      lastSeenMs: d.lastSeenMs || 0,
      lastSeenStr: d.lastSeenStr || "",
      lastSyncStr: d.lastSyncStr || d.lastSeenStr || "",
      lastTxStr: d.lastTxStr || "",
      pendingCount: Number(d.pendingCount || 0),
      syncStatus: online ? (d.syncStatus || (d.pendingCount > 0 ? "pending" : "online")) : "offline",
      lastError: d.lastError || ""
    });
  });
  out.sort(function(a, b) {
    if (a.online !== b.online) return a.online ? -1 : 1;
    return (b.lastSeenMs || 0) - (a.lastSeenMs || 0);
  });
  return out;
}

function doDeviceHeartbeat(ss, p, ctx) {
  return { success: true, rev: dataVersion(), serverTime: nowHHMM() };
}

function doAdminListDevices(ss, p, ctx) {
  return { success: true, devices: getMonitoredDevices(), serverTime: nowHHMM() };
}

/* ============================================================================
 * SMALL SHARED HELPERS
 * ========================================================================= */
function jsonOut(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
function textOut(s) {
  return ContentService.createTextOutput(s).setMimeType(ContentService.MimeType.TEXT);
}
function scriptCache() {
  try { return CacheService.getScriptCache(); } catch (e) { return null; }
}
function fmtNow(pattern) { return Utilities.formatDate(new Date(), TIMEZONE, pattern); }
function nowHHMM() { return fmtNow("HH:mm"); }
function nowHHMMSS() { return fmtNow("HH:mm:ss"); }
function getDubaiDateString(dateObj, pattern) { return Utilities.formatDate(dateObj, TIMEZONE, pattern); }
function getTodaySheetName() { return fmtNow("dd MMM").toUpperCase(); }
function up(s) { return String(s == null ? "" : s).trim().toUpperCase(); }
function str(s) { return String(s == null ? "" : s).trim(); }
function batchNo(batchName) {
  return (String(batchName || "").match(/(\d+)/) || [])[1] || (batchName || "--");
}
function isPresentStatus(st) {
  var u = up(st);
  return u === "PRESENT" || u === "LATE ARRIVAL" || u === "REPLACEMENT PRESENT";
}

/** Minutes from fromMins to nowMins (minutes-of-day), allowing one midnight wrap. -1 if unknown. */
function minutesSince(fromMins, nowMins) {
  if (fromMins < 0) return -1;
  var d = nowMins - fromMins;
  if (d < 0 && (d + 1440) < 720) d += 1440;
  return d;
}

function minutesToHHMM(mins) {
  var h = Math.floor(mins / 60) % 24;
  var m = mins % 60;
  return (h < 10 ? "0" + h : h) + ":" + (m < 10 ? "0" + m : m);
}

function normDate(cellVal) {
  if (cellVal instanceof Date) return Utilities.formatDate(cellVal, TIMEZONE, "dd MMM").toUpperCase();
  var s = str(cellVal);
  if (s.charAt(0) === "'") s = s.substring(1);
  if (/^\d{1,2}\s+[A-Za-z]{3}$/.test(s)) return (s.length === 5 ? "0" + s : s).toUpperCase();
  var d = new Date(s);
  if (!isNaN(d.getTime())) return Utilities.formatDate(d, TIMEZONE, "dd MMM").toUpperCase();
  return s.toUpperCase();
}

function cleanTimeStr(val) {
  if (val === null || val === undefined || val === "") return "";
  if (val instanceof Date) return Utilities.formatDate(val, TIMEZONE, "HH:mm");
  var s = String(val).trim();
  if (s.charAt(0) === "'") s = s.substring(1);
  return s;
}

function parseTimeToMins(timeStr) {
  if (!timeStr) return -1;
  var parts = cleanTimeStr(timeStr).split(":");
  if (parts.length < 2) return -1;
  var h = parseInt(parts[0], 10), m = parseInt(parts[1], 10);
  if (isNaN(h) || isNaN(m)) return -1;
  return h * 60 + m;
}

// Break times are STRICT 24-hour HH:MM ("00:00-1:00" = midnight to 1 AM).
function parseBreakRange(breakStr) {
  if (!breakStr) return null;
  var s = str(breakStr);
  if (!s || s === "-" || s.toLowerCase() === "n/a") return null;
  s = s.replace(/\s*to\s*/i, "-").replace(/\s*-\s*/, "-");
  var parts = s.split("-");
  if (parts.length !== 2) return null;
  var parsePart = function(p) {
    var segs = p.trim().split(":");
    if (segs.length < 2) return -1;
    var hh = parseInt(segs[0], 10), mm = parseInt(segs[1], 10);
    if (isNaN(hh) || isNaN(mm) || hh < 0 || hh > 23 || mm < 0 || mm > 59) return -1;
    return hh * 60 + mm;
  };
  var startMins = parsePart(parts[0]), endMins = parsePart(parts[1]);
  if (startMins < 0 || endMins < 0) return null;
  if (endMins < startMins) endMins += 24 * 60;
  return { start: startMins, end: endMins, raw: s };
}

function isInsideBreak(currentMins, b1Str, b2Str) {
  var list = [parseBreakRange(b1Str), parseBreakRange(b2Str)];
  for (var i = 0; i < list.length; i++) {
    var b = list[i];
    if (b && currentMins >= b.start && currentMins < b.end) return { inBreak: true, range: b.raw, endsAt: b.end };
  }
  return { inBreak: false };
}

/** Dispatch row -> cleaned turn state. */
function turnState(row) {
  return {
    sent: cleanTimeStr(row[D.SENT]),
    rush: cleanTimeStr(row[D.RUSH]),
    ofd: cleanTimeStr(row[D.OFD]),
    wait: cleanTimeStr(row[D.WAIT])
  };
}
/** Higher = more "active": waiting(4) > sent(3) > received(2) > closed(1). */
function dispatchRank(s) {
  if (s.wait && !s.sent && !s.rush && !s.ofd) return 4;
  if (s.sent && !s.rush && !s.ofd) return 3;
  if (s.rush && !s.ofd) return 2;
  return 1;
}

/** Create a sheet with a bold header row if it doesn't exist yet. */
function ensureSheet(ss, name, headers, darkHeader) {
  var sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name);
    sh.appendRow(headers);
    var hdr = sh.getRange(1, 1, 1, headers.length).setFontWeight("bold");
    if (darkHeader) hdr.setBackground("#1F2B3A").setFontColor("#FFFFFF");
    sh.setFrozenRows(1);
  }
  return sh;
}

/** Unified Master_Dispatch sheet: auto-adds Scan History / Turns / History Log columns if upgrading. */
function ensureMasterDispatch(ss) {
  var sh = ss.getSheetByName("Master_Dispatch");
  if (!sh) {
    sh = ensureSheet(ss, "Master_Dispatch", DISPATCH_HEADERS, true);
    try { sh.hideColumns(D.HISTORY_LOG + 1); } catch (e) {}
    return sh;
  }
  var needUpgrade = sh.getLastColumn() < DISPATCH_COLS;
  if (!needUpgrade) {
    try { needUpgrade = !str(sh.getRange(1, D.HISTORY_DD + 1).getValue()); } catch (e) {}
  }
  if (needUpgrade) {
    sh.getRange(1, D.HISTORY_DD + 1, 1, 3)
      .setValues([["Scan History", "Turns", "History Log"]])
      .setFontWeight("bold").setBackground("#1F2B3A").setFontColor("#FFFFFF");
    try { sh.hideColumns(D.HISTORY_LOG + 1); } catch (e) {}
  }
  return sh;
}
function ensureViolationsSheet(ss) { return ensureSheet(ss, "Violations_List", ["Date", "Time Logged", "DA ID", "DA Name", "Status", "Exceeded (min)"], false); }
function ensureBreaksActiveSheet(ss) { return ensureSheet(ss, "Breaks_Active", ["Date", "DA ID", "DA Name", "Start Time", "End Time", "YM Name"], false); }
function ensureUsersSheet(ss) { return ensureSheet(ss, "Users", ["Username", "PasswordHash", "Salt", "Role", "DisplayName", "CreatedAt", "Active"], true); }

function dataRows(sh, numCols) {
  var last = sh.getLastRow();
  if (last < 2) return [];
  return sh.getRange(2, 1, last - 1, numCols || sh.getLastColumn()).getValues();
}

function deleteRowsFromSlice(sh, startRow, rows, predicate) {
  var removed = 0;
  var runEnd = -1;
  for (var i = rows.length - 1; i >= -1; i--) {
    var hit = i >= 0 && predicate(rows[i]);
    if (hit && runEnd === -1) runEnd = i;
    if (!hit && runEnd !== -1) {
      var runStart = i + 1;
      sh.deleteRows(startRow + runStart, runEnd - runStart + 1);
      removed += runEnd - runStart + 1;
      runEnd = -1;
    }
  }
  return removed;
}

function deleteRowsWhere(sh, numCols, predicate) {
  return deleteRowsFromSlice(sh, 2, dataRows(sh, numCols), predicate);
}

/* ============================================================================
 * SCAN HISTORY DROPDOWN HELPERS (Unified into Master_Dispatch)
 * ========================================================================= */
function parseHistoryList(rawLog, fallbackDropdownVal) {
  var s = String(rawLog == null ? "" : rawLog).trim();
  if (!s && fallbackDropdownVal) s = String(fallbackDropdownVal).trim();
  if (!s) return [];
  return s.split(/\r?\n/).map(function(x) { return x.trim(); }).filter(function(x) { return !!x; });
}

function appendHistoryEntry(existingLog, fallbackDropdownVal, entryText) {
  var list = parseHistoryList(existingLog, fallbackDropdownVal);
  var line = nowHHMMSS() + " | " + str(entryText);
  if (!list.length || list[0] !== line) list.unshift(line);
  if (list.length > 100) list = list.slice(0, 100);
  return { latest: line, list: list, serialized: list.join(HISTORY_SEP) };
}

function applyHistoryDropdown(sheet, rowNum, historyList) {
  if (!sheet || rowNum < 2 || !historyList || !historyList.length) return;
  try {
    var rule = SpreadsheetApp.newDataValidation()
      .requireValueInList(historyList, true)
      .setAllowInvalid(true)
      .build();
    sheet.getRange(rowNum, D.HISTORY_DD + 1).setDataValidation(rule);
  } catch (e) {}
}

function findTodayDaRow(disp, todayName, daId) {
  var want = up(daId);
  var foundIdx = -1;
  for (var i = 0; i < disp.rows.length; i++) {
    if (normDate(disp.rows[i][D.DATE]) === todayName && up(disp.rows[i][D.ID]) === want) {
      foundIdx = i;
    }
  }
  if (foundIdx === -1) return null;
  return { idx: foundIdx, rowNum: disp.startRow + foundIdx, row: disp.rows[foundIdx] };
}

/**
 * STRICT SINGLE-ROW-PER-DA-PER-DAY UPSERT:
 * Updates the DA's existing row today in place (preserving Turns & Scan History dropdown),
 * or appends 1 new row if this is the DA's first scan today.
 */
function upsertSingleDaRow(disp, todayName, daId, opts) {
  opts = opts || {};
  var hit = findTodayDaRow(disp, todayName, daId);
  var existingRow = hit ? hit.row : null;

  var prevTurns = existingRow ? (Number(existingRow[D.TURNS]) || (cleanTimeStr(existingRow[D.RUSH]) ? 1 : 0)) : 0;
  var turns = (opts.turns !== undefined) ? opts.turns : prevTurns;
  var daName = opts.daName || (existingRow ? str(existingRow[D.NAME]) : "") || daId;
  var ymName = (opts.ymName !== undefined) ? opts.ymName : (existingRow ? str(existingRow[D.YM]) : "YM");
  var batchName = (opts.batchName !== undefined) ? opts.batchName : (existingRow ? str(existingRow[D.BATCH]) : "Batch 1");
  var sent = (opts.sentTime !== undefined) ? (opts.sentTime ? ("'" + opts.sentTime) : "") : (existingRow ? existingRow[D.SENT] : "");
  var rush = (opts.rushInTime !== undefined) ? (opts.rushInTime ? ("'" + opts.rushInTime) : "") : (existingRow ? existingRow[D.RUSH] : "");
  var minIn = (opts.minToScanIn !== undefined) ? opts.minToScanIn : (existingRow ? existingRow[D.MIN] : "");
  var ofd = (opts.ofdTime !== undefined) ? (opts.ofdTime ? ("'" + opts.ofdTime) : "") : (existingRow ? existingRow[D.OFD] : "");
  var dwell = (opts.dwellMin !== undefined) ? opts.dwellMin : (existingRow ? existingRow[D.DWELL] : "");
  var wait = (opts.waitTime !== undefined) ? (opts.waitTime ? ("'" + opts.waitTime) : "") : (existingRow ? existingRow[D.WAIT] : "");

  var hist = appendHistoryEntry(
    existingRow ? existingRow[D.HISTORY_LOG] : "",
    existingRow ? existingRow[D.HISTORY_DD] : "",
    opts.historyText || "Updated"
  );

  var rowValues = [
    "'" + todayName, daId, daName, ymName, batchName,
    sent, rush, minIn, ofd, dwell, wait,
    hist.latest, turns, hist.serialized
  ];

  var rowNum;
  if (hit) {
    rowNum = hit.rowNum;
    disp.sheet.getRange(rowNum, 1, 1, DISPATCH_COLS).setValues([rowValues]);
    disp.rows[hit.idx] = rowValues;
  } else {
    rowNum = Math.max(2, disp.sheet.getLastRow() + 1);
    disp.sheet.getRange(rowNum, 1, 1, DISPATCH_COLS).setValues([rowValues]);
    disp.rows.push(rowValues);
  }
  applyHistoryDropdown(disp.sheet, rowNum, hist.list);
  return { rowNum: rowNum, row: rowValues, history: hist };
}

function appendHistoryToRow(disp, hit, historyText) {
  if (!hit) return;
  var hist = appendHistoryEntry(hit.row[D.HISTORY_LOG], hit.row[D.HISTORY_DD], historyText);
  var turns = Number(hit.row[D.TURNS]) || (cleanTimeStr(hit.row[D.RUSH]) ? 1 : 0);
  disp.sheet.getRange(hit.rowNum, D.HISTORY_DD + 1, 1, 3).setValues([[hist.latest, turns, hist.serialized]]);
  hit.row[D.HISTORY_DD] = hist.latest;
  hit.row[D.TURNS] = turns;
  hit.row[D.HISTORY_LOG] = hist.serialized;
  applyHistoryDropdown(disp.sheet, hit.rowNum, hist.list);
}

/* ============================================================================
 * CACHE HELPERS (chunked: one CacheService value is capped at 100 KB)
 * ========================================================================= */
var CACHE_CHUNK = 45000;

function cachePutLarge(key, text, ttl) {
  var cache = scriptCache();
  if (!cache) return;
  try {
    var n = Math.ceil(text.length / CACHE_CHUNK) || 1;
    var obj = {};
    for (var i = 0; i < n; i++) obj[key + "__" + i] = text.substr(i * CACHE_CHUNK, CACHE_CHUNK);
    obj[key + "__n"] = String(n);
    cache.putAll(obj, ttl);
  } catch (e) {}
}
function cacheGetLarge(key) {
  var cache = scriptCache();
  if (!cache) return null;
  try {
    var n = parseInt(cache.get(key + "__n") || "0", 10);
    if (!n) return null;
    var keys = [];
    for (var i = 0; i < n; i++) keys.push(key + "__" + i);
    var got = cache.getAll(keys);
    var parts = [];
    for (var j = 0; j < keys.length; j++) {
      if (got[keys[j]] == null) return null;
      parts.push(got[keys[j]]);
    }
    return parts.join("");
  } catch (e) { return null; }
}
function cacheRemoveLarge(key) {
  var cache = scriptCache();
  if (cache) { try { cache.remove(key + "__n"); } catch (e) {} }
}

function snapshotGet(key, freshSec, staleSec, expectedDay) {
  var raw = cacheGetLarge(key);
  if (!raw) { snapshotMarkBuilding(key); return null; }
  var snap;
  try { snap = JSON.parse(raw); } catch (e) { snapshotMarkBuilding(key); return null; }
  if (expectedDay && snap.day && snap.day !== expectedDay) {
    snapshotMarkBuilding(key);
    return null;
  }
  var age = (Date.now() - (snap.at || 0)) / 1000;
  if (snap.ver === dataVersion() && age < freshSec) return snap.data;
  var cache = scriptCache();
  var building = false;
  try { building = !!(cache && cache.get(key + "__building")); } catch (e) {}
  if (building && age < 90) return snap.data;
  snapshotMarkBuilding(key);
  return null;
}
function snapshotMarkBuilding(key) {
  var cache = scriptCache();
  if (cache) { try { cache.put(key + "__building", "1", 15); } catch (e) {} }
}
function snapshotClearBuilding(key) {
  var cache = scriptCache();
  if (cache) { try { cache.remove(key + "__building"); } catch (e) {} }
}
function snapshotPut(key, data, ver, day) {
  cachePutLarge(key, JSON.stringify({ ver: ver, at: Date.now(), day: day || "", data: data }), 120);
  snapshotClearBuilding(key);
}

function dataVersion() {
  var cache = scriptCache();
  var v = cache ? cache.get("dud3_data_ver") : null;
  if (!v) { v = String(Date.now()); if (cache) try { cache.put("dud3_data_ver", v, 21600); } catch (e) {} }
  return v;
}
function invalidateRosterCache() {
  var cache = scriptCache();
  if (cache) { try { cache.put("dud3_data_ver", String(Date.now()) + Math.random().toString(36).slice(2, 6), 21600); } catch (e) {} }
}
function clearTodayStartCache(tabName) {
  var cache = scriptCache();
  if (cache && tabName) { try { cache.remove("dud3_today_start_" + tabName); } catch (e) {} }
}
function clearRosterIndexCache(tabName) {
  if (tabName) cacheRemoveLarge("dud3_ridx_" + tabName);
}
function clearViolatorCache(tabName) {
  if (tabName) cacheRemoveLarge("dud3_viol_" + tabName);
}
function clearManualBreakCache(tabName) {
  if (tabName) cacheRemoveLarge("dud3_mbrk_" + tabName);
}

function doForceSync() {
  var tab = getTodaySheetName();
  invalidateRosterCache();
  cacheRemoveLarge("dud3_rush_v1");
  clearTodayStartCache(tab);
  clearRosterIndexCache(tab);
  clearViolatorCache(tab);
  clearManualBreakCache(tab);
  var cache = scriptCache();
  if (cache) { try { cache.removeAll(["dud3_settings_cache", "dud3_active_sheet_url", "dud3_vapid_pub"]); } catch (e) {} }
  return { success: true, message: "Server cache cleared — all devices will refresh on their next sync." };
}

/* ============================================================================
 * FAST ROSTER & BREAK READERS (Cached 1-row lookup for fast scans)
 * ========================================================================= */
function readRoster(ss, tabName) {
  var sh = ss.getSheetByName(tabName);
  var rows = sh ? dataRows(sh, 13) : [];
  var index = {};
  for (var i = 0; i < rows.length; i++) {
    var id = up(rows[i][R.ID]);
    if (id && index[id] === undefined) index[id] = i;
  }
  return { sheet: sh, rows: rows, index: index };
}
function rosterRowFor(roster, daId) {
  var i = roster.index[up(daId)];
  return (i === undefined) ? null : { i: i, rowNum: i + 2, row: roster.rows[i] };
}

function getRosterIndex(ss, tabName) {
  var key = "dud3_ridx_" + tabName;
  var raw = cacheGetLarge(key);
  if (raw) { try { return JSON.parse(raw); } catch (e) {} }
  var roster = readRoster(ss, tabName);
  var out = { exists: !!roster.sheet, byId: {}, byRep: {} };
  for (var i = 0; i < roster.rows.length; i++) {
    var row = roster.rows[i];
    var rowId = str(row[R.ID]);
    if (!rowId) continue;
    var k = up(rowId);
    var repMatch = str(row[R.REPL]).match(/\(([^)]+)\)\s*$/);
    var repId = repMatch ? repMatch[1].trim() : "";
    out.byId[k] = {
      rowNum: i + 2, daId: rowId, daName: str(row[R.NAME]),
      wave: cleanTimeStr(row[R.WAVE]), b1: cleanTimeStr(row[R.B1]),
      b2: cleanTimeStr(row[R.B2]), repl: str(row[R.REPL]), repId: repId
    };
    if (repId) out.byRep[up(repId)] = k;
  }
  if (out.exists) cachePutLarge(key, JSON.stringify(out), 120);
  return out;
}

function readLiveRosterHit(ss, tabName, scannedId) {
  var sh = ss.getSheetByName(tabName);
  if (!sh) return { sheet: null, hit: null, ident: { canonicalId: str(scannedId), displayName: str(scannedId), replacementId: "", isReplacement: false } };
  var idx = getRosterIndex(ss, tabName);
  var want = up(scannedId);
  var canonKey = idx.byId[want] ? want : (idx.byRep[want] || "");
  if (canonKey && idx.byId[canonKey]) {
    var meta = idx.byId[canonKey];
    if (meta.rowNum <= sh.getLastRow()) {
      var liveRow = sh.getRange(meta.rowNum, 1, 1, 13).getValues()[0];
      if (up(liveRow[R.ID]) === canonKey) {
        var repMatch = str(liveRow[R.REPL]).match(/\(([^)]+)\)\s*$/);
        var repId = repMatch ? repMatch[1].trim() : "";
        return {
          sheet: sh,
          hit: { rowNum: meta.rowNum, row: liveRow },
          ident: {
            canonicalId: str(liveRow[R.ID]),
            displayName: cleanDisplayName(str(liveRow[R.NAME]), str(liveRow[R.ID])),
            replacementId: repId,
            isReplacement: !!repId
          }
        };
      }
    }
    clearRosterIndexCache(tabName);
  }
  var full = readRoster(ss, tabName);
  var ident = resolveIdentity(ss, tabName, scannedId, full);
  var hit = rosterRowFor(full, ident.canonicalId || scannedId);
  return { sheet: full.sheet, hit: hit, ident: ident };
}

function getManualBreaksMap(ss, tabName) {
  var key = "dud3_mbrk_" + tabName;
  var raw = cacheGetLarge(key);
  if (raw) { try { return JSON.parse(raw); } catch (e) {} }
  var map = {};
  try {
    dataRows(ensureBreaksActiveSheet(ss), 6).forEach(function(b) {
      if (normDate(b[0]) === tabName && !str(b[4]) && str(b[1])) {
        map[up(b[1])] = { daId: str(b[1]), daName: str(b[2]), startTime: cleanTimeStr(b[3]), ymName: str(b[5]) };
      }
    });
  } catch (e) {}
  cachePutLarge(key, JSON.stringify(map), 60);
  return map;
}

/* ============================================================================
 * SPREADSHEET + SETTINGS
 * ========================================================================= */
function getTargetSpreadsheet() {
  var cache = scriptCache();
  try {
    var cachedUrl = cache ? cache.get("dud3_active_sheet_url") : null;
    if (cachedUrl) return SpreadsheetApp.openByUrl(cachedUrl);
  } catch (e) { if (cache) { try { cache.remove("dud3_active_sheet_url"); } catch (e2) {} } }
  try {
    var propUrl = PropertiesService.getScriptProperties().getProperty("ACTIVE_SHEET_URL");
    if (propUrl && propUrl.indexOf("docs.google.com/spreadsheets") !== -1) {
      var propSs = SpreadsheetApp.openByUrl(propUrl);
      if (cache) { try { cache.put("dud3_active_sheet_url", propUrl, 300); } catch (e) {} }
      return propSs;
    }
  } catch (eProp) {}
  var master = SpreadsheetApp.openByUrl(MASTER_SHEET_URL);
  var url = MASTER_SHEET_URL;
  try {
    var settingsSheet = master.getSheetByName("App Settings");
    if (settingsSheet) {
      var data = settingsSheet.getDataRange().getValues();
      for (var i = 0; i < data.length; i++) {
        var v = str(data[i][1]);
        if (str(data[i][0]) === "sheetUrl" && v.indexOf("docs.google.com/spreadsheets") !== -1) { url = v; break; }
      }
    }
  } catch (e) {}
  if (cache) { try { cache.put("dud3_active_sheet_url", url, 300); } catch (e) {} }
  return (url === MASTER_SHEET_URL) ? master : SpreadsheetApp.openByUrl(url);
}

function getGlobalSettings(ss, forceRefresh) {
  var cache = scriptCache();
  if (!forceRefresh && cache) {
    try { var c = cache.get("dud3_settings_cache"); if (c) return JSON.parse(c); } catch (e) {}
  }
  var def = {
    preWaveBlockMin: 15, waveGraceMin: 30, batchSize: 25, rushTimeoutMin: 15,
    autoOfdMin: 30, entryViolationMin: 15, adminPin: "1234", sheetUrl: MASTER_SHEET_URL
  };
  var sh = ss.getSheetByName("App Settings");
  if (sh) {
    var rows = sh.getDataRange().getValues();
    for (var i = 0; i < rows.length; i++) {
      var k = str(rows[i][0]), v = rows[i][1];
      if (!k || v === undefined || v === "") continue;
      if (k === "adminPin" || k === "sheetUrl" || k === "apiUrl") def[k] = str(v);
      else { var num = parseInt(v, 10); if (!isNaN(num)) def[k] = num; }
    }
  }
  if (cache) { try { cache.put("dud3_settings_cache", JSON.stringify(def), 120); } catch (e) {} }
  return def;
}

function publicSettings(s) {
  return {
    preWaveBlockMin: s.preWaveBlockMin, waveGraceMin: s.waveGraceMin, batchSize: s.batchSize,
    rushTimeoutMin: s.rushTimeoutMin, autoOfdMin: s.autoOfdMin, entryViolationMin: s.entryViolationMin
  };
}

function doSaveSettings(ss, p, ctx) {
  var settings = getGlobalSettings(ss, true);
  var isAdmin = ctx.session && ctx.session.role === "admin";
  if (!isAdmin && str(p.pin) !== String(settings.adminPin)) {
    return { success: false, error: "Invalid Admin PIN" };
  }
  var keys = ["preWaveBlockMin", "waveGraceMin", "batchSize", "rushTimeoutMin", "autoOfdMin", "entryViolationMin"];
  if (isAdmin) keys.push("adminPin", "sheetUrl", "apiUrl");
  if (isAdmin && str(p.sheetUrl).indexOf("docs.google.com/spreadsheets/d/") !== -1) {
    PropertiesService.getScriptProperties().setProperty("ACTIVE_SHEET_URL", str(p.sheetUrl));
  }

  var master = SpreadsheetApp.openByUrl(MASTER_SHEET_URL);
  var targets = [ss];
  if (master.getId() !== ss.getId()) targets.push(master);

  targets.forEach(function(book) {
    var sSheet = book.getSheetByName("App Settings");
    if (!sSheet) {
      sSheet = book.insertSheet("App Settings");
      sSheet.appendRow(["Key", "Value"]);
      sSheet.getRange("A1:B1").setFontWeight("bold");
    }
    var data = sSheet.getDataRange().getValues();
    var rowOf = {};
    for (var i = 1; i < data.length; i++) { var kn = str(data[i][0]); if (kn) rowOf[kn] = i + 1; }
    keys.forEach(function(key) {
      var val = p[key];
      if (val === undefined || val === null || val === "" || (typeof val === "number" && isNaN(val))) return;
      if (rowOf[key]) sSheet.getRange(rowOf[key], 2).setValue(val);
      else sSheet.appendRow([key, val]);
    });
  });

  var cache = scriptCache();
  if (cache) { try { cache.removeAll(["dud3_settings_cache", "dud3_active_sheet_url"]); } catch (e) {} }
  return { success: true, message: "Settings saved globally across all devices" };
}

function resolveActiveTabName(ss, payload) {
  var fromPayload = payload && payload.dateTab ? up(payload.dateTab) : "";
  if (fromPayload) return fromPayload;
  var today = getTodaySheetName();
  if (ss && ss.getSheetByName(today)) return today;
  if (ss) {
    var sheets = ss.getSheets();
    for (var s = 0; s < sheets.length; s++) {
      var name = up(sheets[s].getName());
      if (/^\d{2}\s+[A-Z]{3}$/.test(name)) return name;
    }
  }
  return today;
}

function findTodayStartRow(dispatchSheet, lastRow, targetTabName) {
  if (lastRow < 2) return 2;
  var cacheKey = "dud3_today_start_" + targetTabName;
  var cache = scriptCache();
  try {
    var cached = cache ? cache.get(cacheKey) : null;
    if (cached) {
      var cachedRow = parseInt(cached, 10);
      if (cachedRow >= 2 && cachedRow <= lastRow) return cachedRow;
    }
  } catch (e) {}
  var startRow = lastRow + 1;
  try {
    var dateCol = dispatchSheet.getRange(2, 1, lastRow - 1, 1).getValues();
    var firstTodayIdx = -1;
    for (var i = 0; i < dateCol.length; i++) {
      if (normDate(dateCol[i][0]) === targetTabName) { firstTodayIdx = i; break; }
    }
    if (firstTodayIdx >= 0) {
      startRow = firstTodayIdx + 2;
      if (cache) { try { cache.put(cacheKey, String(startRow), 90); } catch (e) {} }
    }
  } catch (e) {
    startRow = 2;
  }
  return startRow;
}

function readTodayDispatch(ss, tabName) {
  var sh = ensureMasterDispatch(ss);
  var last = sh.getLastRow();
  if (last < 2) return { sheet: sh, startRow: 2, rows: [] };
  var start = findTodayStartRow(sh, last, tabName);
  if (start > last) return { sheet: sh, startRow: last + 1, rows: [] };
  return { sheet: sh, startRow: start, rows: sh.getRange(start, 1, last - start + 1, DISPATCH_COLS).getValues() };
}

/* ============================================================================
 * RUSHDATA (cached 5 min)
 * ========================================================================= */
function detectRushCols(hdr) {
  function find(cands, fallback) {
    for (var c = 0; c < cands.length; c++) { var idx = hdr.indexOf(cands[c]); if (idx >= 0) return idx; }
    return fallback;
  }
  return {
    id:    find(["da id", "daid", "id", "transporter id", "transporterid"], 0),
    name:  find(["da name", "name", "driver name"], 1),
    dsp:   find(["dsp", "dsp name", "company"], 2),
    alias: find(["alias", "login", "da alias", "amazon alias", "user name", "username"], 3)
  };
}

function getRushRoster(ss) {
  var cached = cacheGetLarge("dud3_rush_v1");
  if (cached) { try { return JSON.parse(cached); } catch (e) {} }
  var out = [];
  try {
    var rd = ss.getSheetByName("RushData");
    if (rd && rd.getLastRow() >= 2) {
      var vals = rd.getDataRange().getValues();
      var col = detectRushCols(vals[0].map(function(h) { return str(h).toLowerCase(); }));
      for (var i = 1; i < vals.length; i++) {
        var row = vals[i];
        var rid = str(row[col.id]);
        if (!rid) continue;
        out.push({
          daId: rid,
          daName: str(row[col.name]),
          alias: (col.alias < row.length) ? str(row[col.alias]) : "",
          dsp: str(row[col.dsp])
        });
      }
    }
  } catch (e) {}
  cachePutLarge("dud3_rush_v1", JSON.stringify(out), 300);
  return out;
}

function lookupRushIdentity(ss, daId) {
  var want = str(daId).toLowerCase();
  var list = getRushRoster(ss);
  for (var i = 0; i < list.length; i++) {
    var r = list[i];
    if (r.daId.toLowerCase() === want || (r.alias && r.alias.toLowerCase() === want)) return r;
  }
  return null;
}

function doGetRushRosterAction(ss) {
  return { success: true, roster: getRushRoster(ss), serverTime: nowHHMM() };
}

/* ============================================================================
 * IDENTITY (replacement drivers)
 * ========================================================================= */
function cleanDisplayName(rawName, fallbackId) {
  var s = str(rawName);
  if (!s) return str(fallbackId);
  if (s.indexOf("🔁") !== -1) {
    var parts = s.split("🔁");
    var repl = String(parts[parts.length - 1] || "").replace(/^\s*\/?\s*/, "").replace(/\s*\/\s*$/, "").trim();
    if (repl) return repl + " 🔁";
    var orig = String(parts[0] || "").replace(/\s*\/\s*$/, "").trim();
    return (orig || str(fallbackId)) + " 🔁";
  }
  return s;
}

function resolveIdentity(ss, todayName, scannedId, roster) {
  var want = up(scannedId);
  var out = { canonicalId: str(scannedId), displayName: str(scannedId), replacementId: "", isReplacement: false };
  try {
    if (!roster) {
      var idx = getRosterIndex(ss, todayName);
      var ck = idx.byId[want] ? want : (idx.byRep[want] || "");
      if (ck && idx.byId[ck]) {
        var m = idx.byId[ck];
        out.canonicalId = m.daId;
        out.displayName = cleanDisplayName(m.daName, m.daId);
        out.replacementId = m.repId || "";
        out.isReplacement = !!m.repId;
        return out;
      }
      return out;
    }
    for (var r = 0; r < roster.rows.length; r++) {
      var row = roster.rows[r];
      var rowId = str(row[R.ID]);
      var repMatch = str(row[R.REPL]).match(/\(([^)]+)\)\s*$/);
      var repId = repMatch ? repMatch[1].trim() : "";
      if (up(rowId) === want || (repId && up(repId) === want)) {
        out.canonicalId = rowId;
        out.displayName = cleanDisplayName(str(row[R.NAME]), rowId);
        out.replacementId = repId;
        out.isReplacement = !!repId;
        return out;
      }
    }
  } catch (e) {}
  return out;
}

function resolveReplacementId(ss, todayName, daId, roster) {
  var id = resolveIdentity(ss, todayName, daId, roster);
  return id.canonicalId || daId;
}

/* ============================================================================
 * FORWARD-ONLY BATCH STATE (Compatible with 1-row-per-DA Master_Dispatch)
 * ========================================================================= */
function readBatchState(todayName) {
  try {
    var raw = PropertiesService.getScriptProperties().getProperty("BATCH_STATE");
    if (raw) {
      var st = JSON.parse(raw);
      if (st && st.tab === todayName) return st;
    }
  } catch (e) {}
  return { tab: todayName, currentBatchNum: 0, assignedInCurrent: 0 };
}

function writeBatchState(state) {
  try { PropertiesService.getScriptProperties().setProperty("BATCH_STATE", JSON.stringify(state)); } catch (e) {}
}

function clearBatchState() {
  try { PropertiesService.getScriptProperties().deleteProperty("BATCH_STATE"); } catch (e) {}
}

function resolveNextBatch(rows, todayName, batchSize, commit) {
  var cap = Number(batchSize) || 25;
  var present = {}, waiting = {}, dispatched = {};
  var maxBatchNum = 0;
  for (var i = 0; i < rows.length; i++) {
    if (normDate(rows[i][D.DATE]) !== todayName) continue;
    var bName = str(rows[i][D.BATCH]);
    if (!bName || bName === BREAK_RETURN_BATCH) continue;
    var m = bName.match(/^Batch\s+(\d+)$/i) || bName.match(/(\d+)/);
    if (!m) continue;
    var bNum = parseInt(m[1], 10);
    if (isNaN(bNum) || bNum <= 0) continue;
    if (bNum > maxBatchNum) maxBatchNum = bNum;
    var st = turnState(rows[i]);
    if (st.wait || st.sent || st.rush || st.ofd) present[bNum] = (present[bNum] || 0) + 1;
    if (st.sent || st.rush || st.ofd) dispatched[bNum] = (dispatched[bNum] || 0) + 1;
    else if (st.wait) waiting[bNum] = (waiting[bNum] || 0) + 1;
  }

  var saved = readBatchState(todayName);
  var curNum = Math.max(saved.currentBatchNum || 0, maxBatchNum || 0);
  var assignedInCur = 0;
  if (curNum === 0) {
    curNum = 1;
    assignedInCur = 0;
  } else if (curNum === saved.currentBatchNum) {
    assignedInCur = Math.max(saved.assignedInCurrent || 0, present[curNum] || 0);
  } else {
    assignedInCur = present[curNum] || 0;
  }

  var full = assignedInCur >= cap;
  var drained = (dispatched[curNum] || 0) > 0 && !(waiting[curNum] || 0);
  var nextNum = (full || drained) ? (curNum + 1) : curNum;
  var nextAssigned = (nextNum === curNum) ? (assignedInCur + 1) : 1;

  if (commit) {
    writeBatchState({ tab: todayName, currentBatchNum: nextNum, assignedInCurrent: nextAssigned });
  }
  return "Batch " + nextNum;
}

function calculateNextBatchFromRows(rows, todayName, batchSize) {
  return resolveNextBatch(rows, todayName, batchSize, false);
}
function calculateNextBatchFromValues(data, todayName, batchSize) {
  return resolveNextBatch((data && data.length > 1) ? data.slice(1) : [], todayName, batchSize, false);
}

/* ============================================================================
 * GET ROSTER (Yard Marshal sync)
 * ========================================================================= */
function doGetRoster(ss, payload, ctx) {
  var wantRush = !!payload.includeRushData || !payload.syncOnly;
  var customDateTab = !!(payload && payload.dateTab);
  var todayDay = getTodaySheetName();
  var snapVer = dataVersion();
  var markedBuilding = false;

  if (payload.syncOnly && !customDateTab) {
    var snap = snapshotGet("dud3_roster_snap", ROSTER_SNAPSHOT_TTL_SEC, ROSTER_SNAPSHOT_STALE_SEC, todayDay);
    if (snap) {
      snap.cached = true;
      snap.rev = snapVer;
      if (wantRush) snap.rushData = rushDataForRoster(ss);
      if (ctx && ctx.session && ctx.session.role === "admin") snap.devices = getMonitoredDevices();
      // Throttled auto-absent check (at most once every 60s) so cached hits do ZERO sheet reads on rapid polls
      try {
        var cAbs = scriptCache();
        var absKey = "dud3_absent_chk_" + todayDay;
        if (cAbs && !cAbs.get(absKey)) {
          cAbs.put(absKey, "1", 60);
          var _st2 = getGlobalSettings(ss);
          var _now2 = nowHHMM();
          var _cur2 = parseTimeToMins(_now2);
          var _roster2 = readRoster(ss, todayDay);
          var _absentRows2 = [];
          _roster2.rows.forEach(function(r2, i2) {
            var sc2 = cleanTimeStr(r2[R.SCAN]);
            var wv2 = parseTimeToMins(cleanTimeStr(r2[R.WAVE]));
            var st2 = str(r2[R.STATUS]);
            if (wv2 >= 0 && !sc2 && st2 !== "Replacement Present" && st2 !== "Absent" && _cur2 > (wv2 + _st2.waveGraceMin)) {
              _absentRows2.push(i2 + 2);
            }
          });
          if (_absentRows2.length) {
            applyRosterSideEffects(ss, _roster2.sheet, todayDay, _absentRows2, null, [], [], _now2, ctx);
          }
        }
      } catch (e2) {}
      return snap;
    }
    markedBuilding = true;
  }

  try {
    var targetTabName = resolveActiveTabName(ss, payload);
    var settings = getGlobalSettings(ss);
    var nowStr = nowHHMM();
    var curMins = parseTimeToMins(nowStr);

    var roster = readRoster(ss, targetTabName);
    var rosterList = [];
    var daMap = {};
    var rosterNameById = {};
    var absentRowNums = [];

    roster.rows.forEach(function(r, i) {
      var daId = str(r[R.ID]);
      if (!daId) return;
      var daName = cleanDisplayName(str(r[R.NAME]), daId);
      rosterNameById[up(daId)] = daName;
      var status = str(r[R.STATUS]);
      var scanTime = cleanTimeStr(r[R.SCAN]);
      var waveStr = cleanTimeStr(r[R.WAVE]);
      var waveMins = parseTimeToMins(waveStr);
      if (waveMins > 0 && !scanTime && status !== "Replacement Present" && status !== "Absent" &&
          curMins > (waveMins + settings.waveGraceMin)) {
        status = "Absent";
        absentRowNums.push(i + 2);
      }
      var item = {
        rowIdx: i + 2, daId: daId, daName: daName, serviceType: str(r[R.SERVICE]),
        wave: waveStr, shiftEnd: cleanTimeStr(r[R.SHIFT_END]), dsp: str(r[R.DSP]),
        status: status, scanTime: scanTime, break1: cleanTimeStr(r[R.B1]), break2: cleanTimeStr(r[R.B2]),
        reason: str(r[R.REASON]), comment: str(r[R.COMMENT]), replacement: str(r[R.REPL]),
        inBreak: false, breakRange: "", dispatchStatus: "Idle", batchName: "", sentTime: "",
        rushInTime: "", ofdTime: "", waitTime: "", turn: 0
      };
      var brk = isInsideBreak(curMins, item.break1, item.break2);
      if (brk.inBreak) { item.inBreak = true; item.breakRange = brk.range; item.breakEndsAt = brk.endsAt; }
      rosterList.push(item);
      daMap[up(daId)] = item;
    });

    // Manual action breaks (mark before building waitingBatches so break isolation works cleanly)
    var breaksActive = [];
    var manualBrks = getManualBreaksMap(ss, targetTabName);
    Object.keys(manualBrks).forEach(function(bk) {
      var b = manualBrks[bk];
      breaksActive.push(b);
      var o = daMap[bk];
      if (o) { o.inBreak = true; o.breakRange = o.breakRange || "On Break"; o.actionBreak = true; }
    });

    // Today's violators (deduplicated, latest wins)
    var vSheet = ensureViolationsSheet(ss);
    var activeViolatorMap = {};
    var violators = [];
    dataRows(vSheet, 6).forEach(function(v) {
      if (normDate(v[0]) !== targetTabName) return;
      var vId = str(v[2]);
      var key = up(vId);
      if (!key) return;
      var vRowName = str(v[3]);
      var vObj = {
        timeLogged: cleanTimeStr(v[1]), daId: vId,
        daName: vRowName ? cleanDisplayName(vRowName, vId) : (rosterNameById[key] || vId),
        status: str(v[4]), exceededBy: v[5]
      };
      var existing = activeViolatorMap[key];
      if (!existing) { activeViolatorMap[key] = vObj; violators.push(vObj); }
      else if (parseTimeToMins(vObj.timeLogged) >= parseTimeToMins(existing.timeLogged)) {
        existing.timeLogged = vObj.timeLogged; existing.daName = vObj.daName;
        existing.status = vObj.status; existing.exceededBy = vObj.exceededBy;
      }
    });

    // Today's unified Master_Dispatch rows (1 row per DA)
    var disp = readTodayDispatch(ss, targetTabName);
    var dispatchRows = disp.rows;
    var autoOfd = [];
    var newViolators = [];
    var mergedDaState = {};
    var violatedSet = {};
    var evLimit = settings.entryViolationMin || 15;

    for (var j = 0; j < dispatchRows.length; j++) {
      var dRow = dispatchRows[j];
      if (normDate(dRow[D.DATE]) !== targetTabName) continue;
      var dDaId = str(dRow[D.ID]);
      if (!dDaId) continue;
      var key = up(dDaId);
      var st = turnState(dRow);
      var dBatch = str(dRow[D.BATCH]) || "Batch 1";
      var turns = Number(dRow[D.TURNS]) || (st.rush || st.ofd ? 1 : 0);

      if (st.rush && !st.ofd) {
        var rushMins = parseTimeToMins(st.rush);
        var dwell = minutesSince(rushMins, curMins);
        if (rushMins >= 0 && dwell >= settings.autoOfdMin) {
          autoOfd.push({ rowNum: disp.startRow + j, daId: dDaId, rush: st.rush, dwell: dwell, batchName: dBatch });
          st.ofd = nowStr;
        }
      }

      var dDaName = cleanDisplayName(str(dRow[D.NAME]), dDaId);
      if (st.sent && !st.rush && !st.ofd) {
        var sentMins = parseTimeToMins(st.sent);
        var elapsed = minutesSince(sentMins, curMins);
        if (sentMins >= 0 && elapsed >= evLimit) {
          violatedSet[key] = true;
          if (!activeViolatorMap[key]) {
            var newV = { timeLogged: nowStr, sentTime: st.sent, daId: dDaId, daName: dDaName, status: "⏱️ Receive Timeout (no Received In scan)", exceededBy: elapsed };
            activeViolatorMap[key] = newV;
            violators.push(newV);
            newViolators.push({ rowNum: disp.startRow + j, daId: dDaId, daName: dDaName, sent: st.sent, exceededBy: elapsed });
          } else {
            activeViolatorMap[key].sentTime = st.sent;
            activeViolatorMap[key].exceededBy = elapsed;
          }
        }
      }

      var candidate = {
        rowOrder: j, daId: dDaId, daName: dDaName, ymName: str(dRow[D.YM]),
        batchName: dBatch, sentTime: st.sent, rushInTime: st.rush, ofdTime: st.ofd,
        waitTime: st.wait, turns: turns
      };
      var prev = mergedDaState[key];
      var cr = dispatchRank(st);
      if (!prev || cr > prev.rank || (cr === prev.rank && j > prev.c.rowOrder)) mergedDaState[key] = { c: candidate, rank: cr };
    }

    applyRosterSideEffects(ss, roster.sheet, targetTabName, absentRowNums, disp.sheet, autoOfd, newViolators, nowStr, ctx);

    var waitingBatches = {}, sentList = [], receivedList = [];
    Object.keys(mergedDaState).forEach(function(daKey) {
      var s = mergedDaState[daKey].c;
      var daObj = daMap[daKey];
      if (!daObj) {
        daObj = {
          rowIdx: -1, daId: s.daId, daName: cleanDisplayName(s.daName, s.daId), serviceType: "STANDARD",
          wave: "06:30", shiftEnd: "", dsp: "", status: "Present", scanTime: s.waitTime || nowStr,
          break1: "", break2: "", inBreak: !!manualBrks[daKey]
        };
        rosterList.push(daObj);
        daMap[daKey] = daObj;
      }
      daObj.turn = s.turns || 0;
      daObj.batchName = s.batchName; daObj.sentTime = s.sentTime; daObj.rushInTime = s.rushInTime;
      daObj.ofdTime = s.ofdTime; daObj.waitTime = s.waitTime; daObj.ymName = s.ymName;

      if (s.ofdTime) {
        daObj.dispatchStatus = "OFD";
      } else if (s.rushInTime) {
        daObj.dispatchStatus = "Received";
        receivedList.push({ daId: s.daId, daName: s.daName, batchName: s.batchName, rushInTime: s.rushInTime, sentTime: s.sentTime, ymName: s.ymName });
      } else if (s.sentTime) {
        daObj.dispatchStatus = "Sent to OP";
        var sm = parseTimeToMins(s.sentTime);
        var elapsedSent = (sm >= 0) ? Math.max(0, minutesSince(sm, curMins)) : 0;
        if (!violatedSet[daKey]) {
          sentList.push({ daId: s.daId, daName: s.daName, batchName: s.batchName, sentTime: s.sentTime, ymName: s.ymName, elapsedMins: elapsedSent, isSlaExceeded: elapsedSent > evLimit });
        }
      } else if (s.waitTime) {
        daObj.dispatchStatus = "Waiting";
        (waitingBatches[s.batchName] = waitingBatches[s.batchName] || []).push({
          daId: s.daId, daName: s.daName, batchName: s.batchName, waitTime: s.waitTime,
          inBreak: daObj.inBreak, breakRange: daObj.breakRange, rowOrder: s.rowOrder
        });
      } else {
        daObj.dispatchStatus = "Idle";
      }
    });
    Object.keys(waitingBatches).forEach(function(bn) {
      waitingBatches[bn].sort(function(a, b) {
        var diff = parseTimeToMins(a.waitTime) - parseTimeToMins(b.waitTime);
        return diff !== 0 ? diff : (a.rowOrder - b.rowOrder);
      });
    });

    var nextActiveBatchName = calculateNextBatchFromRows(dispatchRows, targetTabName, settings.batchSize);

    var result = {
      success: true,
      backendVersion: BACKEND_VERSION,
      targetTab: targetTabName,
      activeSheetName: ss.getName(),
      activeSheetUrl: ss.getUrl(),
      serverTime: nowStr,
      settings: publicSettings(settings),
      nextBatchName: nextActiveBatchName,
      roster: rosterList,
      waitingBatches: waitingBatches,
      sentList: sentList,
      receivedList: receivedList,
      breaksActive: breaksActive,
      violators: violators,
      rev: snapVer,
      cached: false
    };
    if (!customDateTab) {
      snapshotPut("dud3_roster_snap", result, snapVer, todayDay);
      markedBuilding = false;
    }
    if (wantRush) result.rushData = rushDataForRoster(ss);
    if (ctx && ctx.session && ctx.session.role === "admin") result.devices = getMonitoredDevices();
    return result;
  } finally {
    if (markedBuilding) snapshotClearBuilding("dud3_roster_snap");
  }
}

function rushDataForRoster(ss) {
  return getRushRoster(ss).map(function(r) { return { daId: r.daId, daName: r.daName, dsp: r.dsp }; });
}

function applyRosterSideEffects(ss, rosterSheet, tabName, absentRowNums, dispatchSheet, autoOfd, newViolators, nowStr, ctx) {
  if (!absentRowNums.length && !autoOfd.length && !newViolators.length) return;
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(1500)) return;
  var wrote = false;
  var violatorsAdded = false;
  try {
    if (rosterSheet && absentRowNums.length) {
      var last = rosterSheet.getLastRow();
      if (last >= 2) {
        var gh = rosterSheet.getRange(2, 7, last - 1, 2).getValues();
        var absentCells = [];
        absentRowNums.forEach(function(rowNum) {
          var k = rowNum - 2;
          if (k < 0 || k >= gh.length) return;
          var stNow = str(gh[k][0]);
          if (!cleanTimeStr(gh[k][1]) && stNow !== "Absent" && stNow !== "Replacement Present") {
            absentCells.push("G" + rowNum);
          }
        });
        for (var ac = 0; ac < absentCells.length; ac += 100) {
          rosterSheet.getRangeList(absentCells.slice(ac, ac + 100)).setValue("Absent");
          wrote = true;
        }
      }
    }

    var dispLast = (autoOfd.length || newViolators.length) ? dispatchSheet.getLastRow() : 0;

    autoOfd.forEach(function(a) {
      if (a.rowNum < 2 || a.rowNum > dispLast) return;
      var row = dispatchSheet.getRange(a.rowNum, 1, 1, DISPATCH_COLS).getValues()[0];
      var st = turnState(row);
      if (normDate(row[D.DATE]) === tabName && up(row[D.ID]) === up(a.daId) && st.rush === a.rush && !st.ofd) {
        var hist = appendHistoryEntry(row[D.HISTORY_LOG], row[D.HISTORY_DD], "Auto-OFD (" + a.dwell + "m) — " + (a.batchName || str(row[D.BATCH])));
        var turns = Number(row[D.TURNS]) || 1;
        dispatchSheet.getRange(a.rowNum, D.OFD + 1, 1, 2).setValues([["'" + nowStr, a.dwell]]);
        dispatchSheet.getRange(a.rowNum, D.HISTORY_DD + 1, 1, 3).setValues([[hist.latest, turns, hist.serialized]]);
        applyHistoryDropdown(dispatchSheet, a.rowNum, hist.list);
        wrote = true;
      }
    });

    if (newViolators.length) {
      var vSheet = ensureViolationsSheet(ss);
      var existingViolators = {};
      dataRows(vSheet, 6).forEach(function(v) {
        if (normDate(v[0]) === tabName && str(v[2])) existingViolators[up(v[2])] = true;
      });
      var toAppend = [];
      newViolators.forEach(function(v) {
        var key = up(v.daId);
        if (existingViolators[key]) return;
        if (v.rowNum < 2 || v.rowNum > dispLast) return;
        var row = dispatchSheet.getRange(v.rowNum, 1, 1, DISPATCH_COLS).getValues()[0];
        var st = turnState(row);
        if (normDate(row[D.DATE]) === tabName && up(row[D.ID]) === key && st.sent === v.sent && !st.rush && !st.ofd) {
          existingViolators[key] = true;
          toAppend.push(["'" + tabName, "'" + nowStr, v.daId, v.daName, "⏱️ Receive Timeout (no Received In scan)", v.exceededBy]);
          var hist = appendHistoryEntry(row[D.HISTORY_LOG], row[D.HISTORY_DD], "Violator: Receive Timeout (" + v.exceededBy + "m)");
          var turns = Number(row[D.TURNS]) || 0;
          dispatchSheet.getRange(v.rowNum, D.HISTORY_DD + 1, 1, 3).setValues([[hist.latest, turns, hist.serialized]]);
          applyHistoryDropdown(dispatchSheet, v.rowNum, hist.list);
        }
      });
      if (toAppend.length) {
        vSheet.getRange(vSheet.getLastRow() + 1, 1, toAppend.length, 6).setValues(toAppend);
        wrote = true;
        violatorsAdded = true;
      }
    }

    if (violatorsAdded) clearViolatorCache(tabName);
    if (wrote) {
      SpreadsheetApp.flush();
      invalidateRosterCache();
    }
  } catch (e) {
  } finally {
    lock.releaseLock();
  }
}

/* ============================================================================
 * YARD MARSHAL ACTIONS (Unified 1-Row-Per-DA Master_Dispatch)
 * ========================================================================= */
function doRecordCheckIn(ss, p, ctx) {
  var daId = str(p.daId);
  var ymName = str(p.ymName) || "YM";
  if (!daId) return { success: false, error: "Missing DA ID" };

  var todayName = getTodaySheetName();
  var lookup = readLiveRosterHit(ss, todayName, daId);
  if (!lookup.sheet) return { success: false, error: "Roster tab '" + todayName + "' not found" };
  var hit = lookup.hit;
  if (!hit) return { success: false, error: "DA ID " + daId + " not found in roster " + todayName };
  daId = lookup.ident.canonicalId || daId;

  var settings = getGlobalSettings(ss);
  var nowStr = nowHHMM();
  var curMins = parseTimeToMins(nowStr);
  var currentStatus = str(hit.row[R.STATUS]);
  var existingScan = cleanTimeStr(hit.row[R.SCAN]);
  var waveStr = cleanTimeStr(hit.row[R.WAVE]);
  var waveMins = parseTimeToMins(waveStr);
  var daNameClean = str(hit.row[R.NAME]);

  if (existingScan && isPresentStatus(currentStatus)) {
    var disp0 = readTodayDispatch(ss, todayName);
    var existingRow0 = findTodayDaRow(disp0, todayName, daId);
    var hasTurn = false;
    if (existingRow0) {
      var st0 = turnState(existingRow0.row);
      hasTurn = !!(st0.wait || st0.sent || st0.rush || st0.ofd || Number(existingRow0.row[D.TURNS]) > 0 || str(existingRow0.row[D.HISTORY_LOG]));
    }
    if (!hasTurn) {
      var batch0 = resolveNextBatch(disp0.rows, todayName, settings.batchSize, true);
      var cleared0 = clearAllLinkedViolators(ss, todayName, [p.daId, daId, lookup.ident.replacementId], false) > 0;
      upsertSingleDaRow(disp0, todayName, daId, {
        daName: daNameClean, ymName: ymName, batchName: batch0,
        sentTime: "", rushInTime: "", minToScanIn: "", ofdTime: "", dwellMin: "", waitTime: nowStr,
        historyText: "Attendance " + currentStatus + " (" + existingScan + ") -> " + batch0 + (cleared0 ? " [Violator Cleared]" : "")
      });
      return {
        success: true, status: currentStatus, scanTime: existingScan, batchName: batch0, daName: daNameClean,
        clearedViolator: cleared0, message: "Checked In: " + currentStatus + " -> Enqueued to " + batch0
      };
    }
    return { success: false, alreadyCheckedIn: true, message: "DA already checked in at " + existingScan + " (" + currentStatus + "). Switched to Waiting tab." };
  }

  if (waveMins > 0 && (waveMins - curMins) > settings.preWaveBlockMin) {
    return {
      success: false, tooEarly: true, waveTime: waveStr,
      message: "Too Early! Wave is at " + waveStr + ". Check-in unlocks at " + minutesToHHMM(waveMins - settings.preWaveBlockMin)
    };
  }

  var finalStatus = (waveMins > 0 && curMins > (waveMins + settings.waveGraceMin)) ? "Late Arrival" : "Present";
  lookup.sheet.getRange(hit.rowNum, R.STATUS + 1, 1, 2).setValues([[finalStatus, "'" + nowStr]]);

  var disp = readTodayDispatch(ss, todayName);
  var assignedBatch = resolveNextBatch(disp.rows, todayName, settings.batchSize, true);
  var clearedViolator = clearAllLinkedViolators(ss, todayName, [p.daId, daId, lookup.ident.replacementId], false) > 0;
  upsertSingleDaRow(disp, todayName, daId, {
    daName: daNameClean, ymName: ymName, batchName: assignedBatch,
    sentTime: "", rushInTime: "", minToScanIn: "", ofdTime: "", dwellMin: "", waitTime: nowStr,
    historyText: "Attendance " + finalStatus + " -> " + assignedBatch + (clearedViolator ? " [Violator Cleared]" : "")
  });

  return {
    success: true, status: finalStatus, scanTime: nowStr, batchName: assignedBatch, daName: daNameClean,
    clearedViolator: clearedViolator, message: "Checked In: " + finalStatus + " -> Enqueued to " + assignedBatch
  };
}

function doAddToWaiting(ss, p, ctx) {
  var scannedId = str(p.daId);
  var ymName = str(p.ymName) || "YM";
  if (!scannedId) return { success: false, error: "Missing DA ID" };

  var todayName = getTodaySheetName();
  var settings = getGlobalSettings(ss);
  var nowStr = nowHHMM();
  var curMins = parseTimeToMins(nowStr);
  var evLimit = settings.entryViolationMin || 15;

  var lookup = readLiveRosterHit(ss, todayName, scannedId);
  var daId = lookup.ident.canonicalId || scannedId;
  var daName = daId;

  // Check manual break first (cached)
  var manualBrks = getManualBreaksMap(ss, todayName);
  if (manualBrks[up(daId)] || manualBrks[up(scannedId)]) {
    return { success: false, error: "DA is currently on Break. End break before re-queuing." };
  }

  var attendanceStatus = "";
  if (lookup.hit) {
    daName = str(lookup.hit.row[R.NAME]) || daId;
    attendanceStatus = str(lookup.hit.row[R.STATUS]);
    var brk = isInsideBreak(curMins, cleanTimeStr(lookup.hit.row[R.B1]), cleanTimeStr(lookup.hit.row[R.B2]));
    if (brk.inBreak) return { success: false, error: "DA is currently on Break (" + brk.range + "). Action blocked." };
  }

  var linkedIds = [scannedId, daId, lookup.ident.replacementId];
  var disp = readTodayDispatch(ss, todayName);
  var existingHit = findTodayDaRow(disp, todayName, daId);
  var latest = existingHit ? turnState(existingHit.row) : null;

  // Check if DA is an active violator OR has an already-timed-out Sent turn.
  var prior = findAnyActiveViolator(ss, todayName, linkedIds);
  var timedOutSent = false;
  if (latest && latest.sent && !latest.rush && !latest.ofd) {
    var sMins = parseTimeToMins(latest.sent);
    if (sMins >= 0 && minutesSince(sMins, curMins) >= evLimit) timedOutSent = true;
  }
  var isViolatorReturn = !!(prior || timedOutSent);

  // Restrict unauthorized direct Waiting scans for DAs who haven't completed attendance or are ABSENT.
  if (!isViolatorReturn && lookup.hit && !isPresentStatus(attendanceStatus)) {
    return {
      success: false,
      error: "Access Denied: DA has not completed attendance or is marked ABSENT. Please mark attendance first."
    };
  }

  var violatorReason = prior ? str(prior.status) : (timedOutSent ? "⏱️ Receive Timeout (no Received In scan)" : "");
  var clearedViolator = false;
  if (isViolatorReturn) {
    // Delete from Violations_List across all linked IDs; single-row upsert below wipes Sent Time
    // so doGetRoster will NEVER re-add this DA to Violators until they violate again.
    var delCount = clearAllLinkedViolators(ss, todayName, linkedIds, false);
    clearedViolator = (delCount > 0) || timedOutSent;
  } else if (latest && !latest.ofd) {
    if (latest.rush) return { success: false, error: "DA is currently Inside Warehouse (Rush Q IN). Auto-OFD required before next turn." };
    if (latest.sent) return { success: false, error: "DA is in transit ('Sent to OP'). Scan at Rush Q first." };
    if (latest.wait) return { success: false, error: "DA is already queued in Waiting List." };
  }

  var nextBatch = resolveNextBatch(disp.rows, todayName, settings.batchSize, true);
  var histMsg = isViolatorReturn
    ? ("Violator Cleared -> Waiting (" + nextBatch + ")")
    : ("Waiting Queue -> " + nextBatch);

  upsertSingleDaRow(disp, todayName, daId, {
    daName: daName, ymName: ymName, batchName: nextBatch,
    sentTime: "", rushInTime: "", minToScanIn: "", ofdTime: "", dwellMin: "", waitTime: nowStr,
    historyText: histMsg
  });
  clearDriverNotifications(ss, todayName, daId, "CANCELLED");

  return {
    success: true, daId: daId, batchName: nextBatch, waitTime: nowStr, daName: cleanDisplayName(daName, daId),
    clearedViolator: clearedViolator, violatorReason: violatorReason, message: "Queued into " + nextBatch + " at " + nowStr
  };
}

function doSendDA(ss, p, ctx) {
  var daIds = p.daIds || (p.daId ? [p.daId] : []);
  var ymName = str(p.ymName) || "YM";
  if (!daIds || daIds.length === 0) return { success: false, error: "No DAs provided to send" };

  var todayName = getTodaySheetName();
  var nowStr = nowHHMM();
  var curMins = parseTimeToMins(nowStr);

  var rIdx = getRosterIndex(ss, todayName);
  var manualBrks = getManualBreaksMap(ss, todayName);
  var breakBlocked = [];
  daIds.forEach(function(id) {
    var k = up(id);
    var m = rIdx.byId[k] || (rIdx.byRep[k] ? rIdx.byId[rIdx.byRep[k]] : null);
    var canonKey = m ? up(m.daId) : k;
    if (manualBrks[canonKey] || manualBrks[k]) {
      breakBlocked.push((m ? m.daName : id) + " (Manual Break)");
      return;
    }
    if (!m) return;
    var brk = isInsideBreak(curMins, m.b1, m.b2);
    if (brk.inBreak) breakBlocked.push(m.daName + " (Break: " + brk.range + ")");
  });
  if (breakBlocked.length) return { success: false, error: "Cannot send. The following DAs are currently on Break: " + breakBlocked.join(", ") };

  var targets = {};
  daIds.forEach(function(id) { targets[up(id)] = true; });

  var disp = readTodayDispatch(ss, todayName);
  if (!disp.rows.length) return { success: false, error: "No DAs in Master_Dispatch" };

  var ymCells = [], sentCells = [], sent = [], histUpdates = [];
  disp.rows.forEach(function(row, j) {
    var st = turnState(row);
    if (normDate(row[D.DATE]) === todayName && targets[up(row[D.ID])] && st.wait && !st.sent && !st.rush && !st.ofd) {
      var rowNum = disp.startRow + j;
      var batch = str(row[D.BATCH]) || "Batch 1";
      ymCells.push("D" + rowNum);
      sentCells.push("F" + rowNum);
      var hist = appendHistoryEntry(row[D.HISTORY_LOG], row[D.HISTORY_DD], "Sent to OP (" + batch + ") by " + ymName);
      var turns = Number(row[D.TURNS]) || 0;
      histUpdates.push({ rowNum: rowNum, hist: hist, turns: turns });
      sent.push({ daId: str(row[D.ID]), batchName: batch, sentTime: nowStr });
    }
  });

  if (sent.length) {
    disp.sheet.getRangeList(ymCells).setValue(ymName);
    disp.sheet.getRangeList(sentCells).setValue("'" + nowStr);
    histUpdates.forEach(function(u) {
      disp.sheet.getRange(u.rowNum, D.HISTORY_DD + 1, 1, 3).setValues([[u.hist.latest, u.turns, u.hist.serialized]]);
      applyHistoryDropdown(disp.sheet, u.rowNum, u.hist.list);
    });
    try { recordDriverNotifications(ss, todayName, sent, { source: "WaitingSend" }, ctx); } catch (eN) {}
  }
  return { success: true, sentCount: sent.length, sentTime: nowStr, message: "Successfully sent " + sent.length + " DA(s) to Rush Q" };
}

// Receive scan. Rejects: breaks, violators, DAs not sent from waiting, closed turns, duplicates.
function doRushScanIn(ss, p) {
  var scannedId = str(p.daId);
  if (!scannedId) return { success: false, error: "Missing DA ID" };

  var todayName = getTodaySheetName();
  var nowStr = nowHHMM();
  var curMins = parseTimeToMins(nowStr);
  var lookup = readLiveRosterHit(ss, todayName, scannedId);
  var daId = lookup.ident.canonicalId || scannedId;
  var displayName = lookup.ident.displayName || daId;
  var linkedIds = [scannedId, daId, lookup.ident.replacementId];

  // Block Receive scan if DA is on manual or scheduled break.
  var manualBrks = getManualBreaksMap(ss, todayName);
  if (manualBrks[up(daId)] || manualBrks[up(scannedId)]) {
    return { success: false, violation: true, message: "🚨 " + displayName + " is currently on Break. Cannot receive in." };
  }
  if (lookup.hit) {
    var brk = isInsideBreak(curMins, cleanTimeStr(lookup.hit.row[R.B1]), cleanTimeStr(lookup.hit.row[R.B2]));
    if (brk.inBreak) {
      return { success: false, violation: true, message: "🚨 " + displayName + " is currently on scheduled Break (" + brk.range + "). Cannot receive in." };
    }
  }

  var disp = readTodayDispatch(ss, todayName);
  var vals = disp.rows;

  var findMatchIdx = function(searchUp) {
    var sOpen = -1, sAny = -1, wOpen = -1, newest = -1;
    for (var i = vals.length - 1; i >= 0; i--) {
      if (normDate(vals[i][D.DATE]) !== todayName) continue;
      var rowDaUp = up(vals[i][D.ID]);
      var rowNameUp = up(vals[i][D.NAME]);
      var isMatch = rowDaUp === searchUp || rowNameUp.indexOf("(" + searchUp + ")") !== -1 ||
                    (rowNameUp.indexOf(searchUp) !== -1 && searchUp.length >= 5);
      if (!isMatch) continue;
      if (newest === -1) newest = i;
      var st = turnState(vals[i]);
      if (st.sent && !st.rush && !st.ofd && sOpen === -1) sOpen = i;
      if (st.sent && sAny === -1) sAny = i;
      if (st.wait && !st.sent && !st.rush && !st.ofd && wOpen === -1) wOpen = i;
    }
    return (sOpen !== -1) ? sOpen : (sAny !== -1 ? sAny : (wOpen !== -1 ? wOpen : newest));
  };

  var idx = findMatchIdx(up(daId));
  if (idx === -1 && up(scannedId) !== up(daId)) idx = findMatchIdx(up(scannedId));
  var matchedHit = (idx !== -1) ? { idx: idx, rowNum: disp.startRow + idx, row: vals[idx] } : null;

  var violatorHit = findAnyActiveViolator(ss, todayName, linkedIds);
  if (violatorHit) {
    if (matchedHit) appendHistoryToRow(disp, matchedHit, "Receive IN BLOCKED (Violator)");
    return {
      success: false, violation: true, violatorBlock: true, historyLogged: !!matchedHit,
      daId: daId, daName: violatorHit.daName || displayName,
      message: "(" + (violatorHit.daName || displayName) + ") Sent Back to Off Yard – Receive Time Exceeded."
    };
  }

  if (!matchedHit) {
    var attendanceNote = "";
    if (lookup.hit && lookup.sheet && !str(lookup.hit.row[R.STATUS]) && !cleanTimeStr(lookup.hit.row[R.SCAN])) {
      var aSettings = getGlobalSettings(ss);
      var aWave = parseTimeToMins(cleanTimeStr(lookup.hit.row[R.WAVE]));
      var aStatus = (aWave > 0 && curMins > (aWave + aSettings.waveGraceMin)) ? "Late Arrival" : "Present";
      lookup.sheet.getRange(lookup.hit.rowNum, R.STATUS + 1, 1, 2).setValues([[aStatus, "'" + nowStr]]);
      attendanceNote = " (attendance recorded: " + aStatus + " " + nowStr + ")";
    }
    return {
      success: false, violation: true, violationType: "NOT_DISPATCHED", attendanceRecorded: !!attendanceNote,
      message: "🚨 This DA has no queue entry today." + (attendanceNote ? " Attendance marked; send them to Off Yard to queue." : " Check them in / add to Waiting and Send first.")
    };
  }

  var row = matchedHit.row;
  var daName = (displayName && displayName !== daId) ? displayName : cleanDisplayName(str(row[D.NAME]), daId);
  var batchName = str(row[D.BATCH]);
  var st = turnState(row);

  if (!st.sent) {
    appendHistoryToRow(disp, matchedHit, "Receive Pending (not marked Sent yet)");
    return { success: false, retry: true, violation: true, violationType: "NOT_SENT", historyLogged: true, message: "🚨 " + daName + " is currently NOT sent from waiting by Offyard." };
  }
  if (st.ofd) {
    appendHistoryToRow(disp, matchedHit, "Receive Rejected: Turn already OFD (" + st.ofd + ")");
    return { success: false, violation: true, violationType: "NOT_SENT_FROM_OFFYARD", historyLogged: true, ofdTime: st.ofd, sentTime: st.sent, message: "DA was not sent from OFFYARD — send back to OFFYARD" };
  }
  if (st.rush) {
    appendHistoryToRow(disp, matchedHit, "Receive Rejected: Duplicate (already IN at " + st.rush + ")");
    return { success: false, violation: true, violationType: "ALREADY_RECEIVED", historyLogged: true, rushInTime: st.rush, message: daName + " is already Received In at " + st.rush + ". Already scanned." };
  }

  var sMins = parseTimeToMins(st.sent);
  var transitMins = (sMins >= 0) ? Math.max(0, minutesSince(sMins, curMins)) : 0;
  var nextTurns = (Number(row[D.TURNS]) || 0) + 1;
  var hist = appendHistoryEntry(row[D.HISTORY_LOG], row[D.HISTORY_DD], "Rush Scan IN (" + transitMins + "m transit) — Turn " + nextTurns + " (" + batchName + ")");

  disp.sheet.getRange(matchedHit.rowNum, D.RUSH + 1, 1, 2).setValues([["'" + nowStr, transitMins]]);
  disp.sheet.getRange(matchedHit.rowNum, D.HISTORY_DD + 1, 1, 3).setValues([[hist.latest, nextTurns, hist.serialized]]);
  applyHistoryDropdown(disp.sheet, matchedHit.rowNum, hist.list);
  clearDriverNotifications(ss, todayName, daId, "COMPLETED");

  return {
    success: true, daId: daId, daName: daName, batchName: batchName, rushInTime: nowStr,
    transitMins: transitMins, violation: false, message: "Received Inside (" + transitMins + "m transit)"
  };
}

function doRemoveFromWaiting(ss, p) {
  var daId = str(p.daId);
  if (!daId) return { success: false, error: "Missing DA ID" };
  var todayName = getTodaySheetName();
  var disp = readTodayDispatch(ss, todayName);
  var hit = findTodayDaRow(disp, todayName, daId);
  if (!hit) return { success: false, message: "DA not found in Waiting List" };
  var st = turnState(hit.row);
  if (st.sent || !st.wait) return { success: false, message: "DA not found in Waiting List" };

  upsertSingleDaRow(disp, todayName, str(hit.row[D.ID]), {
    sentTime: "", rushInTime: "", minToScanIn: "", ofdTime: "", dwellMin: "", waitTime: "",
    historyText: "Removed from Waiting (" + str(hit.row[D.BATCH]) + ")"
  });
  clearDriverNotifications(ss, todayName, daId, "CANCELLED");
  return { success: true, message: "DA removed from Waiting List" };
}

function doAssignReplacement(ss, p) {
  var originalDaId = str(p.originalDaId);
  var replacementDaId = str(p.replacementDaId);
  var replacementName = str(p.replacementName);
  if (!originalDaId || !replacementDaId) return { success: false, error: "Both Original DA and Replacement DA are required" };

  var todayName = getTodaySheetName();
  var lookup = readLiveRosterHit(ss, todayName, originalDaId);
  if (!lookup.sheet) return { success: false, error: "Roster tab not found" };
  var hit = lookup.hit;
  if (!hit) return { success: false, error: "Original DA " + originalDaId + " not found" };

  var nowStr = nowHHMM();
  var origName = str(hit.row[R.NAME]);
  var updatedName = origName + " / 🔁 / " + replacementName;
  lookup.sheet.getRange(hit.rowNum, R.NAME + 1).setValue(updatedName).setWrap(true);
  lookup.sheet.getRange(hit.rowNum, R.STATUS + 1, 1, 2).setValues([["Replacement Present", "'" + nowStr]]);
  lookup.sheet.getRange(hit.rowNum, R.REPL + 1).setValue(replacementName + " (" + replacementDaId + ")")
    .setBackground("#00C853").setFontColor("#062010").setFontWeight("bold");
  clearRosterIndexCache(todayName);

  var settings = getGlobalSettings(ss);
  var disp = readTodayDispatch(ss, todayName);
  var assignedBatch = resolveNextBatch(disp.rows, todayName, settings.batchSize, true);
  upsertSingleDaRow(disp, todayName, originalDaId, {
    daName: updatedName, ymName: "YM", batchName: assignedBatch,
    sentTime: "", rushInTime: "", minToScanIn: "", ofdTime: "", dwellMin: "", waitTime: nowStr,
    historyText: "Replacement Present (" + replacementName + " / " + replacementDaId + ") -> " + assignedBatch
  });

  return {
    success: true, batchName: assignedBatch, updatedName: updatedName, scanTime: nowStr,
    message: "Replacement assigned & queued to " + assignedBatch + ": " + replacementName
  };
}

function doResetDay(ss, p) {
  var settings = getGlobalSettings(ss, true);
  if (str(p.pin) !== String(settings.adminPin)) return { success: false, error: "Invalid Admin PIN" };

  var todayName = getTodaySheetName();
  var disp = readTodayDispatch(ss, todayName);
  deleteRowsFromSlice(disp.sheet, disp.startRow, disp.rows, function(r) { return normDate(r[D.DATE]) === todayName; });
  clearBatchState();
  clearTodayStartCache(todayName);
  clearRosterIndexCache(todayName);
  clearViolatorCache(todayName);
  clearManualBreakCache(todayName);
  clearActiveNotifCacheAll(todayName);

  var rSheet = ss.getSheetByName(todayName);
  if (rSheet && rSheet.getLastRow() > 1) {
    var count = rSheet.getLastRow() - 1;
    rSheet.getRange(2, R.STATUS + 1, count, 2).clearContent();
    rSheet.getRange(2, R.REPL + 1, count, 1).clearContent().setBackground(null);
  }
  try { deleteRowsWhere(ensureBreaksActiveSheet(ss), 1, function(r) { return normDate(r[0]) === todayName; }); } catch (eb) {}
  try { deleteRowsWhere(ensureViolationsSheet(ss), 1, function(r) { return normDate(r[0]) === todayName; }); } catch (ev) {}
  return { success: true, message: "Today's dispatch queue and attendance reset successfully (restarted at Batch 1)" };
}

/* ============================================================================
 * BREAKS (Preserves single daily row + Scan History dropdown)
 * ========================================================================= */
function doStartBreak(ss, p) {
  var daId = str(p.daId);
  if (!daId) return { success: false, error: "Missing DA ID" };
  var ymName = str(p.ymName) || "YM";
  var todayName = getTodaySheetName();
  var nowStr = nowHHMM();

  var lookup = readLiveRosterHit(ss, todayName, daId);
  daId = lookup.ident.canonicalId || daId;
  var want = up(daId);
  var daName = (lookup.hit && str(lookup.hit.row[R.NAME])) || daId;

  var disp = readTodayDispatch(ss, todayName);
  var hit = findTodayDaRow(disp, todayName, daId);
  if (hit) {
    var st = turnState(hit.row);
    if (st.wait && !st.sent && !st.rush && !st.ofd) {
      upsertSingleDaRow(disp, todayName, daId, {
        daName: daName, ymName: ymName,
        sentTime: "", rushInTime: "", minToScanIn: "", ofdTime: "", dwellMin: "", waitTime: "",
        historyText: "Break Started by " + ymName + " (removed from waiting)"
      });
    } else {
      appendHistoryToRow(disp, hit, "Break Started by " + ymName);
    }
  } else {
    upsertSingleDaRow(disp, todayName, daId, {
      daName: daName, ymName: ymName, batchName: "",
      sentTime: "", rushInTime: "", minToScanIn: "", ofdTime: "", dwellMin: "", waitTime: "",
      historyText: "Break Started by " + ymName
    });
  }

  var bSheet = ensureBreaksActiveSheet(ss);
  var already = dataRows(bSheet, 6).some(function(b) { return normDate(b[0]) === todayName && up(b[1]) === want && !str(b[4]); });
  if (!already) bSheet.appendRow(["'" + todayName, daId, daName, "'" + nowStr, "", ymName]);
  clearManualBreakCache(todayName);

  clearDriverNotifications(ss, todayName, daId, "CANCELLED");
  return { success: true, daId: daId, daName: daName, startTime: nowStr, message: daName + " is now ON BREAK." };
}

function doEndBreak(ss, p) {
  var daId = str(p.daId);
  if (!daId) return { success: false, error: "Missing DA ID" };
  var ymName = str(p.ymName) || "YM";
  var todayName = getTodaySheetName();
  var nowStr = nowHHMM();

  var lookup = readLiveRosterHit(ss, todayName, daId);
  daId = lookup.ident.canonicalId || daId;
  var want = up(daId);

  var bSheet = ensureBreaksActiveSheet(ss);
  var bVals = dataRows(bSheet, 6);
  var daName = "";
  for (var j = bVals.length - 1; j >= 0; j--) {
    if (normDate(bVals[j][0]) === todayName && up(bVals[j][1]) === want && !str(bVals[j][4])) {
      daName = daName || str(bVals[j][2]);
      bSheet.getRange(j + 2, 5).setValue("'" + nowStr);
    }
  }
  clearManualBreakCache(todayName);
  if (!daName) daName = (lookup.hit && str(lookup.hit.row[R.NAME])) || daId;

  var disp = readTodayDispatch(ss, todayName);
  upsertSingleDaRow(disp, todayName, daId, {
    daName: daName, ymName: ymName, batchName: BREAK_RETURN_BATCH,
    sentTime: "", rushInTime: "", minToScanIn: "", ofdTime: "", dwellMin: "", waitTime: nowStr,
    historyText: "Break Ended -> " + BREAK_RETURN_BATCH
  });
  return {
    success: true, daId: daId, daName: daName, endTime: nowStr, batchName: BREAK_RETURN_BATCH,
    message: daName + " returned to '" + BREAK_RETURN_BATCH + "' (top of waiting)."
  };
}

/* ============================================================================
 * VIOLATORS (Cached lookup + strict clear-without-readd)
 * ========================================================================= */
function getActiveViolatorsMap(ss, tabName) {
  var key = "dud3_viol_" + tabName;
  var raw = cacheGetLarge(key);
  if (raw) { try { return JSON.parse(raw); } catch (e) {} }
  var map = {};
  try {
    dataRows(ensureViolationsSheet(ss), 6).forEach(function(v) {
      if (normDate(v[0]) !== tabName) return;
      var id = str(v[2]);
      var k = up(id);
      if (!k) return;
      map[k] = {
        daId: id, daName: cleanDisplayName(str(v[3]), id),
        status: str(v[4]), exceededBy: v[5], timeLogged: cleanTimeStr(v[1])
      };
    });
  } catch (e) {}
  cachePutLarge(key, JSON.stringify(map), 60);
  return map;
}

function findActiveViolator(ss, tabName, daId) {
  var map = getActiveViolatorsMap(ss, tabName);
  return map[up(daId)] || null;
}

function findAnyActiveViolator(ss, tabName, idList) {
  var map = getActiveViolatorsMap(ss, tabName);
  for (var i = 0; i < idList.length; i++) {
    var k = up(idList[i]);
    if (k && map[k]) return map[k];
  }
  return null;
}

function addViolatorLocked(ss, tabName, daId, daName, exceededMin, ctx) {
  if (findActiveViolator(ss, tabName, daId)) return false;
  ensureViolationsSheet(ss).appendRow(["'" + tabName, "'" + nowHHMM(), daId, daName, "⏱️ Receive Timeout (no Received In scan)", exceededMin]);
  clearViolatorCache(tabName);
  return true;
}

function neutralizeTimedOutSentRows(ss, tabName, daIds, reasonText) {
  if (!daIds || !daIds.length) return 0;
  var wantSet = {};
  daIds.forEach(function(id) { var k = up(id); if (k) wantSet[k] = true; });
  var disp = readTodayDispatch(ss, tabName);
  var nowStr = nowHHMM();
  var cMins = parseTimeToMins(nowStr);
  var changed = 0;
  disp.rows.forEach(function(row, j) {
    if (normDate(row[D.DATE]) !== tabName || !wantSet[up(row[D.ID])]) return;
    var st = turnState(row);
    if (st.sent && !st.rush && !st.ofd) {
      var sMins = parseTimeToMins(st.sent);
      var dwell = (sMins >= 0) ? Math.max(0, minutesSince(sMins, cMins)) : 0;
      var rowNum = disp.startRow + j;
      var hist = appendHistoryEntry(row[D.HISTORY_LOG], row[D.HISTORY_DD], reasonText || "Violator Removed (Manual)");
      var turns = Number(row[D.TURNS]) || 0;
      disp.sheet.getRange(rowNum, D.OFD + 1, 1, 2).setValues([["'" + nowStr, dwell]]);
      disp.sheet.getRange(rowNum, D.HISTORY_DD + 1, 1, 3).setValues([[hist.latest, turns, hist.serialized]]);
      applyHistoryDropdown(disp.sheet, rowNum, hist.list);
      changed++;
    }
  });
  return changed;
}

function neutralizeTimedOutSentRow(ss, tabName, daId) {
  return neutralizeTimedOutSentRows(ss, tabName, [daId], "Violator Removed");
}

function clearAllLinkedViolators(ss, tabName, idList, shouldNeutralize) {
  var idSet = {};
  (idList || []).forEach(function(id) { var k = up(id); if (k) idSet[k] = true; });
  var keys = Object.keys(idSet);
  if (!keys.length) return 0;

  var vMap = getActiveViolatorsMap(ss, tabName);
  var hasAny = keys.some(function(k) { return !!vMap[k]; });
  var removed = 0;
  if (hasAny) {
    removed = deleteRowsWhere(ensureViolationsSheet(ss), 6, function(v) {
      return normDate(v[0]) === tabName && !!idSet[up(v[2])];
    });
    clearViolatorCache(tabName);
  }
  if (shouldNeutralize) {
    neutralizeTimedOutSentRows(ss, tabName, keys, "Violator Removed (Manual)");
  }
  return removed;
}

function removeViolatorRows(ss, tabName, daId) {
  return clearAllLinkedViolators(ss, tabName, [daId], true);
}
function clearViolationsForDa(ss, tabName, daId) { return removeViolatorRows(ss, tabName, daId); }

function doClearViolator(ss, p) {
  var scanned = str(p.daId);
  if (!scanned) return { success: false, error: "Missing DA ID" };
  var tabName = resolveActiveTabName(ss, p);
  var ident = resolveIdentity(ss, tabName, scanned);
  var n = clearAllLinkedViolators(ss, tabName, [scanned, ident.canonicalId, ident.replacementId], true);
  var label = ident.displayName || scanned;
  return {
    success: true, daId: ident.canonicalId || scanned, displayName: ident.displayName || "", cleared: n,
    message: n > 0 ? ("Removed " + label + " from Violators") : ("No active violation for " + label)
  };
}

function doClearAllViolators(ss, p) {
  var tabName = resolveActiveTabName(ss, p);
  var sh = ensureViolationsSheet(ss);
  var ids = {};
  dataRows(sh, 6).forEach(function(v) { if (normDate(v[0]) === tabName && str(v[2])) ids[up(v[2])] = str(v[2]); });
  var removed = deleteRowsWhere(sh, 6, function(v) { return normDate(v[0]) === tabName; });
  clearViolatorCache(tabName);
  try { neutralizeTimedOutSentRows(ss, tabName, Object.keys(ids), "Violator Removed (Clear All)"); } catch (e) {}
  return { success: true, removed: removed, message: "Removed all violators (" + removed + " deleted)" };
}

/* ============================================================================
 * DRIVER HUB STATUS (Shared cached day snapshot)
 * ========================================================================= */
function getDayData(ss) {
  var ver = dataVersion();
  var tab = getTodaySheetName();
  var snap = snapshotGet("dud3_day_snap", DAY_DATA_TTL_SEC, DAY_DATA_STALE_SEC, tab);
  if (snap && snap.tab === tab) return snap;

  var markedBuilding = true;
  try {
    var roster = readRoster(ss, tab).rows.map(function(r) {
      return [str(r[R.ID]), str(r[R.NAME]), str(r[R.SERVICE]), cleanTimeStr(r[R.WAVE]), cleanTimeStr(r[R.SHIFT_END]),
              str(r[R.DSP]), str(r[R.STATUS]), cleanTimeStr(r[R.SCAN]), cleanTimeStr(r[R.B1]), cleanTimeStr(r[R.B2]), str(r[R.REPL])];
    });
    var dispatch = [];
    readTodayDispatch(ss, tab).rows.forEach(function(r) {
      if (normDate(r[D.DATE]) !== tab) return;
      dispatch.push([str(r[D.ID]), str(r[D.YM]), str(r[D.BATCH]) || "Batch 1",
                     cleanTimeStr(r[D.SENT]), cleanTimeStr(r[D.RUSH]), cleanTimeStr(r[D.OFD]), cleanTimeStr(r[D.WAIT]),
                     Number(r[D.TURNS]) || (cleanTimeStr(r[D.RUSH]) ? 1 : 0)]);
    });
    var violators = {};
    var vMap = getActiveViolatorsMap(ss, tab);
    Object.keys(vMap).forEach(function(k) {
      violators[k] = [vMap[k].status, Number(vMap[k].exceededBy) || 0];
    });
    var actionBreaks = {};
    var manualBrks = getManualBreaksMap(ss, tab);
    Object.keys(manualBrks).forEach(function(k) {
      actionBreaks[k] = manualBrks[k].startTime || "On Break";
    });
    var day = { tab: tab, roster: roster, dispatch: dispatch, violators: violators, actionBreaks: actionBreaks, notifs: activeNotificationsByDa(ss, tab) };
    snapshotPut("dud3_day_snap", day, ver, tab);
    markedBuilding = false;
    return day;
  } finally {
    if (markedBuilding) snapshotClearBuilding("dud3_day_snap");
  }
}

function doGetDaStatus(ss, p) {
  var daId = str(p.daId);
  if (!daId) return { success: false, error: "Missing DA ID" };

  var day = getDayData(ss);
  var nowStr = nowHHMM();
  var curMins = parseTimeToMins(nowStr);
  var settings = getGlobalSettings(ss);
  var want = up(daId);

  var daInfo = null;
  for (var i = 0; i < day.roster.length; i++) {
    var r = day.roster[i];
    if (up(r[0]) === want || up(r[10]).indexOf("(" + want + ")") !== -1) {
      daInfo = { daId: r[0], daName: r[1], serviceType: r[2], wave: r[3], shiftEnd: r[4], dsp: r[5],
                 status: r[6], scanTime: r[7], break1: r[8], break2: r[9] };
      daId = r[0];
      want = up(daId);
      break;
    }
  }
  if (daInfo) {
    var ri = lookupRushIdentity(ss, daInfo.daId);
    daInfo.alias = ri ? (ri.alias || "") : "";
  } else {
    var rushId = lookupRushIdentity(ss, daId);
    if (rushId) {
      daInfo = { daId: rushId.daId, daName: rushId.daName || rushId.daId, alias: rushId.alias || "", serviceType: "",
                 wave: "", shiftEnd: "", dsp: rushId.dsp || "", status: "Roster Not Published", scanTime: "", break1: "", break2: "" };
      daId = rushId.daId;
      want = up(daId);
    }
  }

  var mine = [], activeBatches = {};
  day.dispatch.forEach(function(d) {
    var t = { daId: d[0], ymName: d[1], batchName: d[2], sentTime: d[3], rushInTime: d[4], ofdTime: d[5], waitTime: d[6], turns: d[7] || 0 };
    if (t.waitTime && !t.sentTime && !t.rushInTime && !t.ofdTime) {
      (activeBatches[t.batchName] = activeBatches[t.batchName] || []).push(t);
    }
    if (up(t.daId) === want) mine.push(t);
  });

  var latest = null;
  mine.forEach(function(t) {
    var s = { wait: t.waitTime, sent: t.sentTime, rush: t.rushInTime, ofd: t.ofdTime };
    if (!latest || dispatchRank(s) >= latest.rank) latest = { t: t, rank: dispatchRank(s) };
  });
  latest = latest ? latest.t : null;
  var turnCount = latest ? (Number(latest.turns) || (latest.rushInTime ? 1 : 0)) : 0;

  var dispatchState = (daInfo && isPresentStatus(daInfo.status)) ? "WAITING" : "NOT_CHECKED_IN";
  var batchName = "", batchPosition = 0, batchTotal = 0, waitingPosition = 0, totalWaiting = 0;
  if (latest) {
    batchName = latest.batchName;
    if (latest.ofdTime) dispatchState = "OFD";
    else if (latest.rushInTime) dispatchState = "RECEIVED_INSIDE";
    else if (latest.sentTime) dispatchState = "SENT_TO_OP";
    else if (latest.waitTime) dispatchState = "WAITING";
    else { dispatchState = "NOT_CHECKED_IN"; batchName = ""; }

    if (dispatchState === "WAITING" && activeBatches[batchName]) {
      var byWait = function(a, b) { return parseTimeToMins(a.waitTime) - parseTimeToMins(b.waitTime); };
      var members = activeBatches[batchName].slice().sort(byWait);
      batchTotal = members.length;
      for (var b = 0; b < members.length; b++) { if (up(members[b].daId) === want) { batchPosition = b + 1; break; } }
      var all = [];
      Object.keys(activeBatches).forEach(function(bn) { all = all.concat(activeBatches[bn]); });
      all.sort(byWait);
      totalWaiting = all.length;
      for (var w = 0; w < all.length; w++) { if (up(all[w].daId) === want) { waitingPosition = w + 1; break; } }
    }
  }

  var brk = isInsideBreak(curMins, daInfo ? daInfo.break1 : "", daInfo ? daInfo.break2 : "");
  var onActionBreak = !!(day.actionBreaks && day.actionBreaks[want]);
  var inBreak = brk.inBreak || onActionBreak;
  var breakRange = brk.inBreak ? (brk.range || "") : (onActionBreak ? ("On Break (since " + day.actionBreaks[want] + ")") : "");

  var vio = day.violators[want];
  var isViolator = vio !== undefined;
  var violatorExceededMin = 0;
  if (isViolator) {
    dispatchState = "VIOLATOR";
    var vSent = latest && latest.sentTime ? parseTimeToMins(latest.sentTime) : -1;
    violatorExceededMin = vSent >= 0 ? minutesSince(vSent, curMins) : vio[1];
  }
  var activeNotification = (dispatchState === "SENT_TO_OP" || dispatchState === "WAITING") ? (day.notifs[want] || null) : null;

  return {
    success: true, serverTime: nowStr, settings: publicSettings(settings), daInfo: daInfo,
    dispatchState: dispatchState, batchName: batchName, batchPosition: batchPosition, batchTotal: batchTotal,
    waitingPosition: waitingPosition, totalWaiting: totalWaiting,
    checkInTime: daInfo ? daInfo.scanTime : "",
    sentTime: latest ? latest.sentTime : "", rushInTime: latest ? latest.rushInTime : "",
    ofdTime: latest ? latest.ofdTime : "", waitTime: latest ? latest.waitTime : "",
    inBreak: inBreak, breakRange: breakRange, turnCount: turnCount,
    violator: isViolator, violatorReason: isViolator ? (vio[0] || "") : "",
    violatorExceededMin: violatorExceededMin,
    activeNotification: activeNotification,
    vapidPublicKey: getVapidPublicKey()
  };
}

/* ============================================================================
 * DAILY RESET + TRIGGERS
 * ========================================================================= */
function dailyReset() {
  var ss = SpreadsheetApp.openByUrl(MASTER_SHEET_URL);
  var books = [ss];
  try { var active = getTargetSpreadsheet(); if (active && active.getId() !== ss.getId()) books.push(active); } catch (e) {}
  var cleared = [];
  books.forEach(function(book) {
    [["Master_Dispatch", ensureMasterDispatch], ["Violations_List", ensureViolationsSheet],
     ["Breaks_Active", ensureBreaksActiveSheet], ["Driver_Notifications", ensureDriverNotificationsSheet]].forEach(function(pair) {
      try { clearSheetDataRows(pair[1](book)); cleared.push(pair[0]); } catch (e) {}
    });
    try {
      var legacyLog = book.getSheetByName("Scan Log");
      if (legacyLog) { clearSheetDataRows(legacyLog); cleared.push("Scan Log"); }
    } catch (eL) {}
  });
  var tab = getTodaySheetName();
  clearBatchState();
  clearTodayStartCache(tab);
  clearRosterIndexCache(tab);
  clearViolatorCache(tab);
  clearManualBreakCache(tab);
  clearActiveNotifCacheAll(tab);
  invalidateRosterCache();
  SpreadsheetApp.flush();
  return "Daily reset complete. Cleared: " + cleared.join(", ");
}

function clearSheetDataRows(sh) {
  if (!sh) return;
  var last = sh.getLastRow();
  if (last > 1) {
    var rng = sh.getRange(2, 1, last - 1, sh.getLastColumn());
    rng.clearContent();
    try { rng.clearDataValidations(); } catch (e) {}
  }
}

function reinstallTrigger(handlerName, build) {
  var removed = 0;
  ScriptApp.getProjectTriggers().forEach(function(t) {
    if (t.getHandlerFunction() === handlerName) { ScriptApp.deleteTrigger(t); removed++; }
  });
  build(ScriptApp.newTrigger(handlerName).timeBased()).create();
  return removed;
}

function installDailyResetTrigger() {
  var removed = reinstallTrigger("dailyReset", function(b) { return b.everyDays(1).atHour(0).nearMinute(15).inTimezone(TIMEZONE); });
  return "Installed dailyReset trigger (removed " + removed + " old trigger(s)). Runs daily ~00:15 " + TIMEZONE + ".";
}

function listTriggers() {
  var out = ScriptApp.getProjectTriggers().map(function(t) { return t.getHandlerFunction() + " [" + t.getEventType() + "]"; });
  Logger.log(out.join("\n") || "(no triggers installed)");
  return out;
}

function checkSetup() {
  var lines = [];
  lines.push("Backend version: " + BACKEND_VERSION);
  var props = PropertiesService.getScriptProperties();
  lines.push("Web push relay (PUSH_RELAY_URL): " + (props.getProperty("PUSH_RELAY_URL") ? "set" : "not set (in-app alerts still work)"));
  lines.push("Web push key (VAPID_PUBLIC_KEY): " + (props.getProperty("VAPID_PUBLIC_KEY") ? "set" : "not set"));
  var ss = getTargetSpreadsheet();
  lines.push("Active sheet: " + ss.getName());
  lines.push("Today's roster tab (" + getTodaySheetName() + "): " + (ss.getSheetByName(getTodaySheetName()) ? "found" : "NOT FOUND"));
  lines.push("Users: " + Math.max(0, ensureUsersSheet(ss).getLastRow() - 1));
  lines.push("Triggers:\n  " + (listTriggers().join("\n  ") || "(none)"));
  Logger.log(lines.join("\n"));
  return lines.join("\n");
}

/* ============================================================================
 * DRIVER NOTIFICATIONS & WEB PUSH
 *  - After web push delivery (outside lock):
 *      * SUCCESS -> automatically deletes the row from Driver_Notifications.
 *      * UNSUCCESSFUL -> updates the row with DA ID, Notified Time, and
 *        Status = "UNSUCCESSFUL" (+ failure reason).
 * ========================================================================= */
var NOTIF_HEADERS = ["Notif ID", "Date", "DA ID", "Batch Name", "Notified Time", "Limit Min", "Message", "Status", "Created At", "Acked At", "Source"];
var N = { ID: 0, DATE: 1, DA: 2, BATCH: 3, SENT: 4, LIMIT: 5, MSG: 6, STATUS: 7, CREATED: 8, ACKED: 9, SOURCE: 10 };

function ensureDriverNotificationsSheet(ss) { return ensureSheet(ss, "Driver_Notifications", NOTIF_HEADERS, true); }
function ensurePushSubscriptionsSheet(ss) { return ensureSheet(ss, "Push_Subscriptions", ["DA ID", "Endpoint", "P256DH", "Auth", "Updated At"], true); }
function newNotifId() { return "N" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }

function getActiveNotifCacheMap(tab) {
  var raw = cacheGetLarge("dud3_anotif_" + tab);
  if (raw) { try { return JSON.parse(raw) || {}; } catch (e) {} }
  return {};
}
function saveActiveNotifCacheMap(tab, map) {
  cachePutLarge("dud3_anotif_" + tab, JSON.stringify(map || {}), 21600);
}
function clearActiveNotifCacheAll(tab) {
  if (tab) cacheRemoveLarge("dud3_anotif_" + tab);
}

function readTodayNotifications(ss, tab) {
  var sh = ensureDriverNotificationsSheet(ss);
  var last = sh.getLastRow();
  if (last < 2) return { sheet: sh, startRow: 2, rows: [] };
  var startRow = Math.max(2, last - NOTIF_SCAN_ROWS + 1);
  var rows = sh.getRange(startRow, 1, last - startRow + 1, NOTIF_HEADERS.length).getValues();
  if (startRow > 2 && rows.length && normDate(rows[0][N.DATE]) === tab) {
    startRow = 2;
    rows = sh.getRange(2, 1, last - 1, NOTIF_HEADERS.length).getValues();
  }
  return { sheet: sh, startRow: startRow, rows: rows };
}

function getVapidPublicKey() {
  var cache = scriptCache();
  var v = cache ? cache.get("dud3_vapid_pub") : null;
  if (v !== null && v !== undefined) return v === "-" ? "" : v;
  var key = "";
  try { key = PropertiesService.getScriptProperties().getProperty("VAPID_PUBLIC_KEY") || ""; } catch (e) {}
  if (cache) { try { cache.put("dud3_vapid_pub", key || "-", 21600); } catch (e) {} }
  return key;
}

function notifToObject(r) {
  return {
    notifId: str(r[N.ID]), daId: str(r[N.DA]), batchName: str(r[N.BATCH]), sentTime: cleanTimeStr(r[N.SENT]),
    limitMin: Number(r[N.LIMIT]) || 15, message: str(r[N.MSG]), status: up(r[N.STATUS]),
    createdAt: str(r[N.CREATED]), source: str(r[N.SOURCE])
  };
}

function activeNotificationsByDa(ss, tab) {
  var out = getActiveNotifCacheMap(tab);
  var seen = {};
  Object.keys(out).forEach(function(k) { seen[k] = true; });
  var recent = readTodayNotifications(ss, tab);
  var rows = recent.rows;
  for (var i = rows.length - 1; i >= 0; i--) {
    if (normDate(rows[i][N.DATE]) !== tab) continue;
    var k = up(rows[i][N.DA]);
    if (!k || seen[k]) continue;
    seen[k] = true;
    var st = up(rows[i][N.STATUS]);
    if (st === "ACTIVE" || st === "SENDING") out[k] = notifToObject(rows[i]);
  }
  return out;
}

function recordDriverNotifications(ss, tab, items, opts, ctx) {
  opts = opts || {};
  if (!items || !items.length) return [];
  var recent = readTodayNotifications(ss, tab);
  var sh = recent.sheet;
  var rows = recent.rows;
  var limit = getGlobalSettings(ss).entryViolationMin || 15;
  var notifiedTime = nowHHMMSS();
  var nowFull = fmtNow("yyyy-MM-dd HH:mm:ss");
  var activeMap = getActiveNotifCacheMap(tab);
  var appendRows = [], updates = [], out = [];

  items.forEach(function(it) {
    var daId = str(it.daId);
    var batch = str(it.batchName) || "Batch 1";
    var sent = cleanTimeStr(it.sentTime) || nowHHMM();
    var bNo = batchNo(batch);
    var msg = it.message || ("Batch " + bNo + " sent at " + (sent || "--:--") + ". You have " + limit + " min to reach the station for IN scan.");
    var title = it.title || ("Batch " + bNo + " Sent — Head to Station");
    var existing = -1;
    for (var i = rows.length - 1; i >= 0; i--) {
      if (normDate(rows[i][N.DATE]) === tab && up(rows[i][N.DA]) === up(daId) &&
          str(rows[i][N.BATCH]) === batch && cleanTimeStr(rows[i][N.SENT]) === sent) { existing = i; break; }
    }
    var notifId;
    var src = opts.source || "RushPro";
    if (existing === -1) {
      notifId = newNotifId();
      appendRows.push([notifId, "'" + tab, daId, batch, "'" + notifiedTime, limit, msg, "ACTIVE", nowFull, "", src]);
    } else if (opts.force) {
      notifId = newNotifId();
      updates.push({ rowNum: recent.startRow + existing, values: [notifId, "'" + tab, daId, batch, "'" + notifiedTime, limit, msg, "ACTIVE", nowFull, "", src] });
    } else {
      notifId = str(rows[existing][N.ID]);
    }

    activeMap[up(daId)] = {
      notifId: notifId, daId: daId, batchName: batch, sentTime: sent,
      limitMin: limit, message: msg, status: "ACTIVE", createdAt: nowFull, source: src
    };

    out.push({ notifId: notifId, daId: daId, batchName: batch, sentTime: sent, limitMin: limit, message: msg });
    if (ctx && ctx.push) {
      ctx.push.push({
        notifId: notifId, tab: tab, daId: daId, batchName: batch,
        notifiedTime: notifiedTime, notifiedAt: nowFull, limitMin: limit, source: src,
        notification: { notifId: notifId, daId: daId, batchName: batch, batchNo: bNo, sentTime: sent, limitMin: limit, title: title, body: msg, tag: "dud3-batch-" + daId, timestamp: Date.now() }
      });
    }
  });

  if (appendRows.length) sh.getRange(sh.getLastRow() + 1, 1, appendRows.length, NOTIF_HEADERS.length).setValues(appendRows);
  updates.forEach(function(u) { sh.getRange(u.rowNum, 1, 1, NOTIF_HEADERS.length).setValues([u.values]); });
  saveActiveNotifCacheMap(tab, activeMap);
  return out;
}

function clearDriverNotifications(ss, tab, daId, newStatus, notifId) {
  try {
    var wantDa = daId ? up(daId) : "";
    var activeMap = getActiveNotifCacheMap(tab);
    var cacheChanged = false;
    var matchedInCache = false;
    if (wantDa && activeMap[wantDa]) {
      if (!notifId || activeMap[wantDa].notifId === notifId) {
        delete activeMap[wantDa];
        cacheChanged = true;
        matchedInCache = true;
      }
    } else if (notifId) {
      Object.keys(activeMap).forEach(function(k) {
        if (activeMap[k] && activeMap[k].notifId === notifId) {
          delete activeMap[k];
          cacheChanged = true;
          matchedInCache = true;
        }
      });
    }
    if (cacheChanged) saveActiveNotifCacheMap(tab, activeMap);

    if (!matchedInCache && newStatus !== "ACKED") return 0;

    var recent = readTodayNotifications(ss, tab);
    var sh = recent.sheet;
    var removed = deleteRowsFromSlice(sh, recent.startRow, recent.rows, function(r) {
      if (normDate(r[N.DATE]) !== tab) return false;
      var st = up(r[N.STATUS]);
      if (st !== "ACTIVE" && st !== "SENDING") return false;
      return (notifId && str(r[N.ID]) === notifId) || (wantDa && up(r[N.DA]) === wantDa);
    });
    return removed || (matchedInCache ? 1 : 0);
  } catch (e) { return 0; }
}

function doNotifyDAs(ss, p, ctx) {
  var daIds = p.daIds || (p.daId ? [p.daId] : []);
  if (!daIds.length) return { success: false, error: "No DAs selected to notify." };
  var tab = getTodaySheetName();
  var openSent = {};
  var disp = readTodayDispatch(ss, tab);
  for (var i = disp.rows.length - 1; i >= 0; i--) {
    var r = disp.rows[i];
    var k = up(r[D.ID]);
    if (normDate(r[D.DATE]) !== tab || !k || openSent[k]) continue;
    var st = turnState(r);
    if (st.sent && !st.rush && !st.ofd) openSent[k] = { daId: str(r[D.ID]), batchName: str(r[D.BATCH]) || "Batch 1", sentTime: st.sent };
  }
  var items = [], seen = {};
  daIds.forEach(function(id) { var k = up(id); if (k && !seen[k] && openSent[k]) { seen[k] = true; items.push(openSent[k]); } });
  if (!items.length) return { success: false, error: "No active Sent DAs found to notify." };
  var notified = recordDriverNotifications(ss, tab, items, { source: p.source || "NotifyDAs", force: true }, ctx);
  return { success: true, notifiedCount: notified.length, notified: notified, message: "Loud alert sent to " + notified.length + " DA(s)." };
}

function doNotifyWaitingBatch(ss, p, ctx) {
  var daIds = p.daIds || (p.daId ? [p.daId] : []);
  var batchName = str(p.batchName);
  if (!daIds.length) return { success: false, error: "No waiting DAs selected to notify." };
  var tab = getTodaySheetName();
  var nowStr = nowHHMM();
  var waiting = {}, upcoming = {};
  var disp = readTodayDispatch(ss, tab);
  for (var i = disp.rows.length - 1; i >= 0; i--) {
    var r = disp.rows[i];
    if (normDate(r[D.DATE]) !== tab) continue;
    var st = turnState(r);
    if (!(st.wait && !st.sent && !st.rush && !st.ofd)) continue;
    var b = str(r[D.BATCH]) || "Batch 1";
    upcoming[b] = true;
    var k = up(r[D.ID]);
    if (k && !waiting[k]) waiting[k] = { daId: str(r[D.ID]), batchName: b };
  }
  var label = batchName || Object.keys(upcoming).join(", ") || "Upcoming Batch";
  var items = [], seen = {};
  daIds.forEach(function(id) {
    var k = up(id), w = waiting[k];
    if (!k || seen[k] || !w) return;
    seen[k] = true;
    var b = batchName || w.batchName;
    items.push({ daId: w.daId, batchName: b, sentTime: nowStr,
                 title: "🔔 Upcoming " + b + " Ready",
                 message: "Upcoming " + b + " is ready! Please go off-yard and wait for your turn." });
  });
  if (!items.length) return { success: false, error: "No active Waiting DAs found to notify." };
  var notified = recordDriverNotifications(ss, tab, items, { source: "WaitingBatchNotify", force: true }, ctx);
  return { success: true, notifiedCount: notified.length, notified: notified, message: "Off-yard alert sent to " + notified.length + " waiting DA(s) in " + label + "." };
}

function doAckDriverNotification(ss, p) {
  var daId = str(p.daId), notifId = str(p.notifId);
  if (!daId && !notifId) return { success: false, error: "Missing DA ID or Notif ID." };
  var acked = clearDriverNotifications(ss, getTodaySheetName(), daId, "ACKED", notifId);
  return { success: true, acked: acked, message: "Notification acknowledged." };
}

function doSavePushSubscription(ss, p) {
  var daId = str(p.daId);
  var sub = p.subscription || {};
  var endpoint = str(sub.endpoint || p.endpoint);
  var p256dh = str((sub.keys && sub.keys.p256dh) || p.p256dh);
  var auth = str((sub.keys && sub.keys.auth) || p.auth);
  if (!daId || !endpoint) return { success: false, error: "Missing DA ID or push endpoint." };
  var sh = ensurePushSubscriptionsSheet(ss);
  var rows = dataRows(sh, 2);
  var nowFull = fmtNow("yyyy-MM-dd HH:mm:ss");
  for (var i = 0; i < rows.length; i++) {
    if (up(rows[i][0]) === up(daId) && str(rows[i][1]) === endpoint) {
      sh.getRange(i + 2, 3, 1, 3).setValues([[p256dh, auth, nowFull]]);
      return { success: true, message: "Push subscription saved." };
    }
  }
  sh.appendRow([daId, endpoint, p256dh, auth, nowFull]);
  return { success: true, message: "Push subscription saved." };
}

function sendWebPushes(ss, queue) {
  if (!queue || !queue.length) return;
  var props = PropertiesService.getScriptProperties();
  var relayUrl = props.getProperty("PUSH_RELAY_URL") || "";
  var relaySecret = props.getProperty("PUSH_RELAY_SECRET") || "";
  var succeededIds = {};
  var failedList = [];

  if (!relayUrl) {
    queue.forEach(function(q) { failedList.push({ item: q, reason: "Push relay not configured" }); });
    finalizeNotificationResults(ss, succeededIds, failedList);
    return;
  }

  var subsByDa = {};
  dataRows(ensurePushSubscriptionsSheet(ss), 4).forEach(function(r) {
    if (!str(r[1])) return;
    (subsByDa[up(r[0])] = subsByDa[up(r[0])] || []).push({ endpoint: str(r[1]), keys: { p256dh: str(r[2]), auth: str(r[3]) } });
  });

  var toSend = [];
  var reqs = [];
  queue.forEach(function(q) {
    var subs = subsByDa[up(q.daId)];
    if (!subs || !subs.length) {
      failedList.push({ item: q, reason: "No push subscription" });
      return;
    }
    toSend.push(q);
    reqs.push({
      url: relayUrl, method: "post", contentType: "application/json", muteHttpExceptions: true,
      headers: relaySecret ? { "X-Push-Secret": relaySecret } : {},
      payload: JSON.stringify({ subscriptions: subs, notification: q.notification })
    });
  });

  for (var i = 0; i < reqs.length; i += 30) {
    var batchReqs = reqs.slice(i, i + 30);
    var batchItems = toSend.slice(i, i + 30);
    try {
      var responses = UrlFetchApp.fetchAll(batchReqs);
      for (var r = 0; r < responses.length; r++) {
        var qItem = batchItems[r];
        var resp = responses[r];
        var code = resp ? resp.getResponseCode() : 0;
        var ok = code >= 200 && code < 300;
        var failReason = ok ? "" : ("Relay HTTP " + code);
        if (ok) {
          try {
            var body = JSON.parse(resp.getContentText() || "{}");
            if (body && (body.success === false || body.ok === false || (typeof body.sent === "number" && body.sent === 0 && (body.failed || 0) > 0))) {
              ok = false;
              failReason = str(body.error || body.message) || "Push delivery failed";
            }
          } catch (eJson) {}
        }
        if (ok) succeededIds[qItem.notifId] = true;
        else failedList.push({ item: qItem, reason: failReason || "Delivery failed" });
      }
    } catch (fetchErr) {
      batchItems.forEach(function(qItem) {
        failedList.push({ item: qItem, reason: "Relay error: " + String(fetchErr).slice(0, 80) });
      });
    }
  }

  finalizeNotificationResults(ss, succeededIds, failedList);
}

function finalizeNotificationResults(ss, succeededIds, failedList) {
  var hasSuccess = Object.keys(succeededIds || {}).length > 0;
  var hasFailed = failedList && failedList.length > 0;
  if (!hasSuccess && !hasFailed) return;

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(8000)) return;
  try {
    var tab = (hasFailed && failedList[0].item.tab) ? failedList[0].item.tab : getTodaySheetName();
    var recent = readTodayNotifications(ss, tab);
    var sh = recent.sheet;
    var rows = recent.rows;

    if (hasFailed) {
      var rowIndexById = {};
      for (var i = 0; i < rows.length; i++) {
        var nid = str(rows[i][N.ID]);
        if (nid) rowIndexById[nid] = i;
      }
      var toAppend = [];
      failedList.forEach(function(f) {
        var q = f.item;
        var notifTime = q.notifiedTime || nowHHMMSS();
        var notifAt = q.notifiedAt || fmtNow("yyyy-MM-dd HH:mm:ss");
        var reason = str(f.reason) || "Delivery failed";
        var idx = rowIndexById[q.notifId];
        var updatedRow = [
          q.notifId, "'" + (q.tab || tab), q.daId, q.batchName || "", "'" + notifTime,
          q.limitMin || 15, (q.notification && q.notification.body) || "",
          "UNSUCCESSFUL", notifAt, reason, q.source || "RushPro"
        ];
        if (idx !== undefined) {
          sh.getRange(recent.startRow + idx, 1, 1, NOTIF_HEADERS.length).setValues([updatedRow]);
          rows[idx] = updatedRow;
        } else {
          toAppend.push(updatedRow);
        }
      });
      if (toAppend.length) {
        sh.getRange(sh.getLastRow() + 1, 1, toAppend.length, NOTIF_HEADERS.length).setValues(toAppend);
      }
    }

    if (hasSuccess) {
      deleteRowsFromSlice(sh, recent.startRow, rows, function(r) {
        return !!succeededIds[str(r[N.ID])];
      });
    }
    SpreadsheetApp.flush();
  } catch (e) {
  } finally {
    lock.releaseLock();
  }
}

/* ============================================================================
 * ADMIN: INSTANT MONTHLY SHEET SWITCH
 * ========================================================================= */
function copyTabRowsIfEmpty(sourceSs, targetSs, tabName, ensureFn) {
  try {
    var tgt = ensureFn(targetSs);
    if (tgt.getLastRow() > 1) return;
    var src = sourceSs ? sourceSs.getSheetByName(tabName) : null;
    if (!src || src.getLastRow() <= 1) return;
    var cols = Math.min(src.getLastColumn(), tgt.getLastColumn() || src.getLastColumn());
    var rows = src.getRange(2, 1, src.getLastRow() - 1, cols).getValues();
    if (rows.length) tgt.getRange(2, 1, rows.length, cols).setValues(rows);
  } catch (e) {}
}

function ensureAppSettingsSheet(book) {
  var s = book.getSheetByName("App Settings");
  if (!s) {
    s = book.insertSheet("App Settings");
    s.appendRow(["Key", "Value"]);
    s.getRange("A1:B1").setFontWeight("bold");
  }
  return s;
}

function doAdminUpdateSheet(ss, p) {
  var newUrl = str(p.newSheetUrl || p.sheetUrl);
  if (newUrl.indexOf("docs.google.com/spreadsheets/d/") === -1) return { success: false, error: "Please enter a valid Google Sheets URL." };

  var newSs;
  try { newSs = SpreadsheetApp.openByUrl(newUrl); newSs.getName(); }
  catch (openErr) { return { success: false, error: "Cannot access that Google Sheet. Share it with Editor permission to the Apps Script owner account first." }; }

  try {
    [ensureMasterDispatch, ensureViolationsSheet, ensureBreaksActiveSheet, ensureUsersSheet,
     ensureDriverNotificationsSheet, ensurePushSubscriptionsSheet].forEach(function(fn) { fn(newSs); });
    copyTabRowsIfEmpty(ss, newSs, "Users", ensureUsersSheet);
    copyTabRowsIfEmpty(ss, newSs, "Push_Subscriptions", ensurePushSubscriptionsSheet);
    copyTabRowsIfEmpty(ss, newSs, "App Settings", ensureAppSettingsSheet);
  } catch (writeErr) {
    return { success: false, error: "Rush PRO can open \"" + newSs.getName() + "\" but can't edit it. Share the sheet as Editor " +
      "with the Google account that owns the Rush PRO Apps Script, then tap Update Sheet again. The current sheet is still active." };
  }

  PropertiesService.getScriptProperties().setProperty("ACTIVE_SHEET_URL", newUrl);
  clearBatchState();
  var books = [newSs];
  try { var master = SpreadsheetApp.openByUrl(MASTER_SHEET_URL); if (master.getId() !== newSs.getId()) books.push(master); } catch (eM) {}
  books.forEach(function(book) {
    try {
      var sSheet = ensureAppSettingsSheet(book);
      var data = sSheet.getDataRange().getValues();
      for (var i = 1; i < data.length; i++) {
        if (str(data[i][0]) === "sheetUrl") { sSheet.getRange(i + 1, 2).setValue(newUrl); return; }
      }
      sSheet.appendRow(["sheetUrl", newUrl]);
    } catch (eS) {}
  });

  doForceSync();
  var cache = scriptCache();
  if (cache) { try { cache.put("dud3_active_sheet_url", newUrl, 300); } catch (eC) {} }
  SpreadsheetApp.flush();
  return {
    success: true, sheetUrl: newUrl, sheetName: newSs.getName(), activeTab: resolveActiveTabName(newSs, {}),
    message: "Live sheet switched to \"" + newSs.getName() + "\". All devices will update instantly."
  };
}

function keepSheetLive() {
  try {
    var ss = getTargetSpreadsheet();
    var tab = resolveActiveTabName(ss, {});
    var sh = ss.getSheetByName(tab);
    if (sh) sh.getLastRow();
    var fixed = 0;
    try { fixed = reconcileAttendanceFromScanLog(); } catch (eR) {}
    return "Live: " + ss.getName() + " (" + tab + ")" + (fixed ? " - marked " + fixed + " DA(s) from Master_Dispatch" : "");
  } catch (e) { return "Keep-alive error: " + e; }
}

function reconcileAttendanceFromScanLog() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return 0;
  try {
    var ss = getTargetSpreadsheet();
    var todayName = getTodaySheetName();
    var roster = readRoster(ss, todayName);
    if (!roster.sheet || !roster.rows.length) return 0;

    var disp = readTodayDispatch(ss, todayName);
    if (!disp.rows.length) return 0;

    var firstSeen = {};
    disp.rows.forEach(function(r) {
      if (normDate(r[D.DATE]) !== todayName) return;
      var id = up(r[D.ID]);
      if (!id || roster.index[id] === undefined) return;
      var cands = [cleanTimeStr(r[D.WAIT]), cleanTimeStr(r[D.SENT]), cleanTimeStr(r[D.RUSH])];
      parseHistoryList(r[D.HISTORY_LOG], r[D.HISTORY_DD]).forEach(function(line) {
        var m = line.match(/^(\d{2}:\d{2})/);
        if (m) cands.push(m[1]);
      });
      cands.forEach(function(t) {
        if (!t) return;
        var mins = parseTimeToMins(t);
        if (mins < 0) return;
        if (!firstSeen[id] || mins < parseTimeToMins(firstSeen[id])) firstSeen[id] = t.slice(0, 5);
      });
    });

    var settings = getGlobalSettings(ss);
    var marked = [];
    Object.keys(firstSeen).forEach(function(id) {
      var hit = rosterRowFor(roster, id);
      if (!hit || str(hit.row[R.STATUS]) || cleanTimeStr(hit.row[R.SCAN])) return;
      var t = firstSeen[id];
      var wave = parseTimeToMins(cleanTimeStr(hit.row[R.WAVE]));
      var status = (wave > 0 && parseTimeToMins(t) > wave + settings.waveGraceMin) ? "Late Arrival" : "Present";
      roster.sheet.getRange(hit.rowNum, R.STATUS + 1, 1, 2).setValues([[status, "'" + t]]);
      if (!str(hit.row[R.COMMENT])) roster.sheet.getRange(hit.rowNum, R.COMMENT + 1).setValue("Auto-marked from Master_Dispatch");
      marked.push(id + " " + status + " " + t);
    });

    if (marked.length) {
      SpreadsheetApp.flush();
      invalidateRosterCache();
    }
    Logger.log(marked.length ? "Marked: " + marked.join(" | ") : "Nothing to mark - every scanned DA already has a status.");
    return marked.length;
  } finally {
    lock.releaseLock();
  }
}

function installKeepAliveTrigger() {
  reinstallTrigger("keepSheetLive", function(b) { return b.everyMinutes(5); });
  return "Installed keepSheetLive trigger (every 5 minutes).";
}

var KNOWN_TRIGGERS = ["dailyReset", "keepSheetLive"];

function removeUnusedTriggers() {
  var removed = [];
  ScriptApp.getProjectTriggers().forEach(function(t) {
    var h = t.getHandlerFunction();
    if (KNOWN_TRIGGERS.indexOf(h) === -1) { ScriptApp.deleteTrigger(t); removed.push(h); }
  });
  Logger.log(removed.length ? "Removed: " + removed.join(", ") : "Nothing to remove.");
  return removed;
}

/* ============================================================================
 * AUTH — username/password, SHA-256 + per-user salt.
 * ========================================================================= */
function genAuthSalt() { return Utilities.getUuid().replace(/-/g, ""); }
function genAuthToken() { return Utilities.getUuid().replace(/-/g, "") + Utilities.getUuid().replace(/-/g, ""); }
function hashPasswordWithSalt(password, salt) {
  var digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(salt) + ":" + String(password), Utilities.Charset.UTF_8);
  return digest.map(function(b) { return (b < 0 ? b + 256 : b).toString(16).padStart(2, "0"); }).join("");
}

function bootstrapDefaultAdminIfNeeded(ss) {
  var sh = ensureUsersSheet(ss);
  if (sh.getLastRow() > 1) return;
  var salt = genAuthSalt();
  var pass = String(getGlobalSettings(ss, true).adminPin || "1234");
  sh.appendRow(["admin", hashPasswordWithSalt(pass, salt), salt, "admin", "Administrator", fmtNow("yyyy-MM-dd HH:mm:ss"), true]);
}

function findUserRow(sh, username) {
  var want = str(username).toLowerCase();
  var rows = dataRows(sh, 7);
  for (var i = 0; i < rows.length; i++) { if (str(rows[i][0]).toLowerCase() === want) return i + 2; }
  return -1;
}
function isActiveFlag(v) { return !(v === false || String(v).toUpperCase() === "FALSE"); }

function saveSession(token, session) {
  session.exp = Date.now() + SESSION_TTL_MS;
  PropertiesService.getScriptProperties().setProperty("sess_" + token, JSON.stringify(session));
  var cache = scriptCache();
  if (cache) { try { cache.put("dud3_session_" + token, JSON.stringify(session), 3600); } catch (e) {} }
}

function resolveAuthSession(token) {
  if (!token) return null;
  token = String(token);
  var cache = scriptCache();
  try {
    var raw = cache ? cache.get("dud3_session_" + token) : null;
    if (!raw) {
      raw = PropertiesService.getScriptProperties().getProperty("sess_" + token);
      if (raw && cache) cache.put("dud3_session_" + token, raw, 3600);
    }
    if (!raw) return null;
    var s = JSON.parse(raw);
    if (!s.exp) { saveSession(token, s); return s; }
    if (s.exp < Date.now()) { revokeSessions(function(t) { return t === token; }); return null; }
    return s;
  } catch (e) { return null; }
}

function revokeSessions(match) {
  var props = PropertiesService.getScriptProperties();
  var all = props.getProperties();
  var cache = scriptCache();
  var now = Date.now();
  Object.keys(all).forEach(function(k) {
    if (k.indexOf("sess_") !== 0) return;
    var token = k.substring(5), s = null;
    try { s = JSON.parse(all[k]); } catch (e) {}
    if (!s || (s.exp && s.exp < now) || match(token, s)) {
      props.deleteProperty(k);
      if (cache) { try { cache.remove("dud3_session_" + token); } catch (e) {} }
    }
  });
}
function revokeUserSessions(username) {
  var u = str(username).toLowerCase();
  revokeSessions(function(t, s) { return s && str(s.username).toLowerCase() === u; });
}

function doAuthLogin(ss, p) {
  var username = str(p.username);
  var password = String(p.password || "");
  if (!username || !password) return { success: false, error: "Username and password are required." };
  bootstrapDefaultAdminIfNeeded(ss);
  var sh = ensureUsersSheet(ss);
  var rowNum = findUserRow(sh, username);
  if (rowNum === -1) return { success: false, error: "Invalid username or password." };
  var row = sh.getRange(rowNum, 1, 1, 7).getValues()[0];
  if (!isActiveFlag(row[6])) return { success: false, error: "This account has been disabled. Contact your Admin." };
  if (hashPasswordWithSalt(password, str(row[2])) !== str(row[1])) return { success: false, error: "Invalid username or password." };

  var token = genAuthToken();
  var session = { username: str(row[0]), role: str(row[3]) || "user", displayName: str(row[4]) || username };
  try {
    revokeSessions(function() { return false; });
    saveSession(token, session);
  } catch (e) {
    return { success: false, error: "Could not start session. Please try again." };
  }
  return { success: true, token: token, role: session.role, username: session.username, displayName: session.displayName, message: "Welcome, " + session.displayName + "." };
}

function doAuthCheckSession(ss, p) {
  var s = resolveAuthSession(p.token);
  if (!s) return { success: false, authError: true, error: "Session expired. Please log in again." };
  return { success: true, role: s.role, username: s.username, displayName: s.displayName };
}

function doAuthLogout(ss, p) {
  var token = str(p.token);
  if (token) revokeSessions(function(t) { return t === token; });
  return { success: true, message: "Logged out." };
}

function doAdminListUsers(ss) {
  bootstrapDefaultAdminIfNeeded(ss);
  var users = [];
  dataRows(ensureUsersSheet(ss), 7).forEach(function(r) {
    if (!str(r[0])) return;
    users.push({ username: str(r[0]), role: str(r[3]) || "user", displayName: str(r[4]) || str(r[0]), createdAt: r[5] ? String(r[5]) : "", active: isActiveFlag(r[6]) });
  });
  return { success: true, users: users };
}

function doAdminCreateUser(ss, p) {
  var username = str(p.newUsername);
  var password = String(p.newPassword || "");
  var role = (str(p.newRole).toLowerCase() === "admin") ? "admin" : "user";
  var displayName = str(p.newDisplayName) || username;
  if (username.length < 3) return { success: false, error: "Username must be at least 3 characters." };
  if (password.length < 4) return { success: false, error: "Password must be at least 4 characters." };
  if (!/^[A-Za-z0-9_.\-]+$/.test(username)) return { success: false, error: "Username may only contain letters, numbers, underscore, period, hyphen." };
  var sh = ensureUsersSheet(ss);
  if (findUserRow(sh, username) !== -1) return { success: false, error: "That username already exists." };
  var salt = genAuthSalt();
  sh.appendRow([username, hashPasswordWithSalt(password, salt), salt, role, displayName, fmtNow("yyyy-MM-dd HH:mm:ss"), true]);
  return { success: true, message: "User \"" + username + "\" created as " + role + "." };
}

function doAdminSetUserActive(ss, p, ctx) {
  var username = str(p.targetUsername);
  var activeFlag = !!p.active;
  if (!username) return { success: false, error: "Missing username." };
  if (username.toLowerCase() === ctx.session.username.toLowerCase() && !activeFlag) {
    return { success: false, error: "You cannot disable your own currently-logged-in account." };
  }
  var sh = ensureUsersSheet(ss);
  var rowNum = findUserRow(sh, username);
  if (rowNum === -1) return { success: false, error: "User not found." };
  sh.getRange(rowNum, 7).setValue(activeFlag);
  if (!activeFlag) revokeUserSessions(username);
  return { success: true, message: (activeFlag ? "Enabled " : "Disabled ") + username + "." };
}

function doAdminResetUserPassword(ss, p) {
  var username = str(p.targetUsername);
  var newPassword = String(p.newPassword || "");
  if (!username) return { success: false, error: "Missing username." };
  if (newPassword.length < 4) return { success: false, error: "Password must be at least 4 characters." };
  var sh = ensureUsersSheet(ss);
  var rowNum = findUserRow(sh, username);
  if (rowNum === -1) return { success: false, error: "User not found." };
  var salt = genAuthSalt();
  sh.getRange(rowNum, 2, 1, 2).setValues([[hashPasswordWithSalt(newPassword, salt), salt]]);
  revokeUserSessions(username);
  return { success: true, message: "Password reset for " + username + "." };
}

function doAdminDeleteUser(ss, p, ctx) {
  var username = str(p.targetUsername);
  if (!username) return { success: false, error: "Missing username." };
  if (username.toLowerCase() === ctx.session.username.toLowerCase()) {
    return { success: false, error: "You cannot delete your own currently-logged-in account." };
  }
  var sh = ensureUsersSheet(ss);
  var rowNum = findUserRow(sh, username);
  if (rowNum === -1) return { success: false, error: "User not found." };
  sh.deleteRow(rowNum);
  revokeUserSessions(username);
  return { success: true, message: "Deleted " + username + "." };
}
