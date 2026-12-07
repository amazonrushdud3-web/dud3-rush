[README.md](https://github.com/user-attachments/files/35997534/README.md)
# DUD3 Rush PRO — v4.0 "Fast Rev Sync"

Zero-cost build on Google Apps Script (free tier) with near-instant
mobile ⇄ laptop sync.

## What was fixed (the sync issue)

Old: every device pulled the heavy roster endpoint every 2.5s; the
server's snapshot expired every 8s, so a rebuild (slow spreadsheet
read) ran constantly, and after a scan other devices waited 5–10s.

New: a **data revision** number lives in the server cache.
- Every mutation bumps the revision (`getRev` heartbeat).
- Clients ping `getRev` every 1.2s — one cache read, no sheets, no lock.
- The heavy `getRoster` runs only when the revision changes, plus a
  25s safety poll.
- A matching-version snapshot is served from cache for up to 90s, so
  post-mutation reads are instant.
- The device that scans re-syncs itself within 600ms; other devices
  within ~1–4s.

Net effect: faster sync AND less server load (the heavy poll used to
run every 2.5s; now it runs only on real changes).

## Files

| File | Purpose |
|---|---|
| `Code.gs` | Apps Script backend (deploy as Web App) |
| `index.html` | Main app (Yard Marshal) — open as the Apps Script HTML page or host anywhere |
| `driver.html` | Driver Hub page |
| `driver-sw.js`, manifests, icons | PWA install support |
| `dud3-rush.user.js` | Tampermonkey scanner (Alt+D on any page) |

## Deploy

1. Open your Apps Script project (the one bound to the master sheet).
2. Replace all code with `Code.gs`.
3. Deploy → New deployment → Web app → execute as Me, access: Anyone.
4. In the app, the API URL stays the same; also open **Extensions →
   HTML** (or `HtmlService` file "index") and paste `index.html`.
5. Log in on mobile and laptop — both install as PWA from the same URL.

## Tampermonkey scanner

1. Install Tampermonkey, create a new script, paste `dud3-rush.user.js`.
2. Press **Alt+D** on any page. Click ⚙ once: paste the API
   (`script.google.com/macros/.../exec`) and your session token
   (Settings in the app).
3. Scan/type a DA ID + Enter → it posts `rushScanIn` to the same API
   with sound + color feedback. On the app page itself it reuses the
   logged-in session automatically (no token needed).
