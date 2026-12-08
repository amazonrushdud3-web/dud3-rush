[README.md](https://github.com/user-attachments/files/36064497/README.md)
# DUD3 Rush PRO — v4.0 "Fast Rev Sync"

Zero-cost build on Google Apps Script (free tier) with near-instant
mobile ⇄ laptop sync, a redesigned charcoal UI, and a client-side
network/sync wrapper — with **zero changes to the existing API**.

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


## v4.1 — UI redesign + network wrapper (non-invasive)

**Nothing in the API changed**: same URLs, methods, payload keys, auth
headers and business logic. The two new files are a presentation layer
and a fetch interceptor.

### Files added
- `assets/dud3-skin-v4.css` — charcoal palette (bg `#0F1115`, cards
  `#161A20`, drawers `#1E242D`, borders `#2A313D`, text `#F3F4F6` /
  `#9CA3AF`), emerald/amber/crimson used only for status + primary
  actions, mobile 2×2 metric summary, thumb action bar, right
  slide-over drawer, low-data visual diet.
- `assets/dud3-net.js` — network & sync wrapper (details below).

### The network wrapper (`dud3-net.js`)
- Wraps `window.fetch` BEFORE the app boots. It never rewrites the
  request — it only observes and times it (EMA latency) and reads
  `navigator.connection` (`effectiveType` / `downlink`).
- Low-Data Mode (2g/3g or >2.2s average latency): sets
  `html[data-net="low"]`, pauses the 1.2s revision heartbeat (the 25s
  safety poll keeps data correct), hides heavy assets and animations.
- Offline: failed POSTs are caught, the exact original request
  (URL + method + headers + body) is saved and replayed verbatim when
  the connection returns. The app's own outbox stays the owner of its
  queued mutations — the wrapper's queue only holds anything else, so
  nothing is sent twice (server-side clientId dedupe makes overlaps a
  no-op anyway).
- Network & Sync Pill (top header, tappable):
  "Fast Connection — All Synced" / "Low-Data Mode — Saving Bandwidth" /
  "Offline — X Actions Waiting". Tap it for the drawer: connection
  state, response time, network type, queued actions, and a collapsed
  **Technical Details** toggle with the untouched raw error objects.
- Raw API errors are shown to staff as plain English; the original
  error text stays intact in Technical Details.

### Responsive
- Mobile (<768px): pill on top, one main metric card, 2×2 status
  summary, clean action list, big emerald "Sync Now" thumb button.
- Desktop (≥1024px): data table on the left, slide-over Network &
  Sync drawer on the right (tap the pill).

### Public surfaces (console / Tampermonkey)
- `window.DUD3Net` — `{ state, latencyMs, lowData, offline, friendly(), openDrawer() }`
- `window.DUD3_RUSH.syncNow()` — force a full sync.


## v4.2 — icons fixed, old-device & install support

**Why icons/logos broke:** when the app page is served by Google Apps
Script, it serves ONLY the single HTML file — every external file
(`assets/…`, icon PNGs, manifest) 404s. Two fixes:

1. **`index-appsscript.html`** — the whole app in ONE file (skin, network
   wrapper, all styles and scripts inlined). Use this copy when you
   deploy through Apps Script. `index.html` (with `assets/`) is for
   static hosting (GitHub Pages, Netlify) where the PWA icons work.
2. Runtime manifest switch: on a static host the browser is pointed at
   `rushpro.webmanifest` (real 192/512 PNG icons, installable PWA); on
   Apps Script it falls back to the embedded data-URI manifest, and the
   in-page SVG icon keeps the logo working.

**Old / low-end devices (2g–5g):**
- Low-Data Mode now also triggers on ≤2 GB RAM devices
  (`navigator.deviceMemory`) and on `slow-2g`; 4g/5g stay in Fast mode,
  and phones that report nothing are judged by measured response time.
- Device ROM: the last good roster is saved on the phone
  (`dud3_last_roster`) and painted instantly at every start — even with
  no connection. RAM-heavy effects (blur, animations, gradients) switch
  off automatically in Low-Data Mode.

**Install popup:** the green Install button appears whenever the browser
offers install (not yet installed); staff also get a one-time plain
banner pointing at it. On iPhone: Share → Add to Home Screen.

Deploy reminder — two modes, one API:
- Apps Script: paste `Code.gs`, then `index-appsscript.html` as the
  HTML page.
- Static host: upload the whole folder (`index.html`, `assets/`,
  manifests, icons).
