<div align="center">

# 🎄 WLED 2D Mapper

<p align="center">
  <img src="images/tree1.gif" alt="2D Wave Effect on Mapped LED Tree" height="400">
  &nbsp;&nbsp;&nbsp;&nbsp;
  <img src="images/tree2.gif" alt="2D Plasma Effect on Mapped LED Tree" height="400">
</p>

**Camera-based 2D LED scanner for [WLED](https://kno.wled.ge/)**

Map addressable LEDs wrapped around a Christmas tree, bush, or any irregular 3D surface into a clean 2D WLED `ledmap.json` matrix using your phone or webcam.

<p align="center">
  <img src="images/main.png" alt="WLED 2D Mapper live scanning interface" width="800">
</p>

[![Node.js](https://img.shields.io/badge/Node.js-18%2B-339933?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org/)
[![WLED](https://img.shields.io/badge/WLED-0.14%2B-FF6600?style=flat-square)](https://kno.wled.ge/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg?style=flat-square)](LICENSE)

[Quick Start](#-quick-start) • [Features](#-features) • [How It Works](#-how-it-works) • [WLED 2D Setup](#-wled-2d-setup-tip) • [Safety & Backups](#-safety--backups)

</div>

---

## ✨ Overview

Wrapping LED strings around irregular objects makes standard 2D matrix effects look scrambled. **WLED 2D Mapper** solves this by flashing each LED one by one while your camera records its exact 2D coordinates, automatically generating and deploying a ready-to-use `ledmap.json` straight to your controller.

---

## 🚀 Quick Start

### Option A: Docker (recommended)
```bash
git clone https://github.com/mon5termatt/WLED-Mapper.git
cd WLED-Mapper
docker compose up -d --build
```

Then open `http://localhost:3000`. Device list, scan sessions, backups, and TLS certs persist in Docker volumes.

**Discovery tip:** Bridge networking (default) works on Docker Desktop (Windows/macOS). If mDNS or deep LAN scan misses controllers, add them by IP, or on Linux use host networking:

```bash
docker compose -f docker-compose.host.yml up -d --build
```

### Option B: Node.js
```bash
git clone https://github.com/mon5termatt/WLED-Mapper.git
cd WLED-Mapper
npm install
npm start
```

### Open the Scanner
* **💻 On your PC / Laptop:** Navigate to `http://localhost:3000`
* **📱 On your Phone / Tablet (Recommended):** 
  1. Ensure your phone is on the **same Wi-Fi network**.
  2. Open the `https://<YOUR-LAN-IP>:3443` link printed in your terminal (or click **Phone URL** in the app's top bar).
  3. Accept the local self-signed certificate warning once in Safari/Chrome to grant camera permissions.

<p align="center">
  <img src="images/scanner.png" alt="WLED 2D Mapper live scanning interface" width="800">
</p>

---

## 🌟 Features

### 🔍 Smart Discovery & Device Management
* **Auto-Discovery:** Finds WLED controllers automatically via mDNS (`_wled._tcp`), backed by a fast `/24` **Deep LAN Sweep** and manual IP/hostname entry.
* **Persistent Device List:** Save controllers, inspect live LED counts and active segments, and choose to scan either the **current segment**, a **specific segment**, or the **full physical output**.
* **Zero-Config Mobile Camera Proxy:** Runs a local Node.js HTTPS server so mobile browsers can stream camera video while proxying all WLED HTTP/UDP traffic with zero CORS or Mixed-Content errors.

### 📸 Precision Differential Scanning
* **High-Speed Protocols:** Illuminates one LED at a time via WLED's HTTP JSON API or ultra-fast **DDP (UDP port 4048)**.
* **Ambient Light Rejection:** Captures an averaged dark baseline frame (with optional periodic refreshes every 30 LEDs) and detects sub-pixel centroids using $3 \times 3$ spatial smoothing + SNR filtering.
* **Pre-Scan Calibration:** Define a **Region of Interest (ROI)** crop box and run a **Test Detect** heatmap before committing to a full scan.
* **Live Telemetry:** Watch real-time detection dots on your camera feed alongside progress, found/unfound counts, and ETA.

### 🔎 Unfound & Hidden LED Verification
* **Smart Omission:** LEDs hidden from view (e.g., on the back of a tree) are cleanly omitted from `ledmap.json` rather than breaking the matrix.
* **Interactive Post-Scan Inspection:**
  * Click any unfound LED (or step Prev/Next) to blink that specific physical LED.
  * Illuminate **all unfound LEDs at once** or compare **Found (Green) vs. Unfound (Red)**.
  * Run **Re-scan Unfound Only** after adjusting camera exposure or threshold settings.

### ⚡ One-Click Deploy & Matrix Auto-Config
* **Optimal Grid Fitting:** Auto-fits aspect-preserving 2D dimensions (`width × height`) with nearest-free-cell collision resolution.
* **Interactive Preview:** Flip X/Y axes, exclude false wall reflections, and run a **Live 2D Wave Test** on your physical LEDs before saving.
* **Automated WLED Deployment:** Uploads `ledmap.json` (or `ledmap1.json`–`ledmap9.json`), verifies flash storage, updates WLED's **2D Matrix Configuration**, reboots the controller, and unfreezes Segment 0 so 2D effects start immediately.

---

## 🛡️ Safety & Backups

Modifying controller configs shouldn't be risky. WLED 2D Mapper includes built-in safeguards:

* **Automatic Pre-Map Snapshots:** Before touching your controller, the app saves an **Original (Pre-Map)** backup of your `cfg.json`, `presets.json`, `state`, and any existing `ledmap*.json` files to `data/backups/`.
* **One-Click Revert:** Open **Backups & Revert** anytime to restore your original configuration—**your Wi-Fi credentials are never touched or overwritten**.
* **Unstick / Reset to 1D:** Click **Clear LED Map & Reset to 1D** to wipe stuck `ledmap*.json` files and re-enable all physical LEDs for normal 1D use or re-scanning.

---

## 💡 WLED 2D Setup Tip

While the one-click deploy handles configuration automatically, you can verify or manually adjust your matrix settings anytime in WLED:

1. Open your WLED web UI and go to **Config → 2D Configuration**.
2. Set **Strip or panel** to **2D Matrix**.
3. Enter the exact `Width × Height` reported by WLED 2D Mapper.
4. Click **Save** and reboot WLED if replacing the default `ledmap.json`.

---

## 🧪 Testing

Run the test suite to verify matrix fitting and scanning utilities:

```bash
npm test
```

<p align="center">
  <img src="images/scanner_mobile.png" alt="WLED 2D Mapper live scanning interface from mobile WebUI" width="800">
</p>
