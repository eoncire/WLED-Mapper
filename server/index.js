import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';

import { getLanAddresses, getTlsCredentials } from './certs.js';
import { RemoteHub } from './remoteHub.js';
import {
  discoverWledDevices,
  getCachedDiscoveredDevices,
  startBackgroundDiscovery,
  stopBackgroundDiscovery,
} from './discovery.js';
import {
  deleteDeviceBackup,
  deleteScanSession,
  getDeviceBackup,
  getSavedScans,
  getWorkingDevices,
  hasOriginalBackup,
  listDeviceBackups,
  removeWorkingDevice,
  saveDeviceBackup,
  saveScanSession,
  upsertWorkingDevice,
} from './storage.js';
import {
  captureFullBackup,
  deployLedMapAndConfigure,
  getDeviceStatus,
  illuminateLeds,
  listLedMaps,
  prepareScan,
  resetToNormal1D,
  restoreFromBackup,
  restoreState,
} from './wledClient.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');

const HTTP_PORT = Number(process.env.PORT || 3000);
const HTTPS_PORT = Number(process.env.HTTPS_PORT || 3443);

/**
 * Ensures an immutable "Original (Pre-Map)" backup exists on disk for a WLED controller
 * before the app modifies its ledmap or 2D configuration for the first time.
 */
async function ensureOriginalBackup(host, deviceIdHint = null) {
  try {
    const status = await getDeviceStatus(host, 4000);
    const devId = deviceIdHint || status.mac || status.ip || host;
    if (hasOriginalBackup(devId)) {
      return { created: false, deviceId: devId };
    }
    const backup = await captureFullBackup(host, { isOriginal: true });
    const meta = saveDeviceBackup(devId, backup);
    return { created: true, deviceId: devId, backup: meta };
  } catch {
    return { created: false, deviceId: deviceIdHint || host };
  }
}

export function createApp() {
  const app = express();
  const remoteHub = new RemoteHub();
  app.locals.remoteHub = remoteHub;
  app.use(express.json({ limit: '5mb' }));
  app.use(express.static(PUBLIC_DIR));

  // Server & LAN info (helps user open HTTPS URL on phone camera)
  app.get('/api/server-info', (req, res) => {
    const lan = getLanAddresses();
    res.json({
      httpPort: HTTP_PORT,
      httpsPort: HTTPS_PORT,
      lanAddresses: lan,
      phoneUrls: lan.map((a) => `https://${a.address}:${HTTPS_PORT}`),
      localUrl: `http://localhost:${HTTP_PORT}`,
    });
  });

  // Discovery endpoints
  app.get('/api/discover', (req, res) => {
    res.json({ devices: getCachedDiscoveredDevices() });
  });

  app.post('/api/discover', async (req, res) => {
    try {
      const subnetScan = Boolean(req.body?.subnetScan);
      const devices = await discoverWledDevices({ subnetScan });
      res.json({ devices });
    } catch (err) {
      res.status(500).json({ error: err.message || 'Discovery failed' });
    }
  });

  // Working List endpoints
  app.get('/api/devices', (req, res) => {
    res.json({ devices: getWorkingDevices() });
  });

  app.post('/api/devices', async (req, res) => {
    try {
      const host = req.body?.host || req.body?.ip;
      if (!host) {
        return res.status(400).json({ error: 'Host or IP address is required' });
      }
      const status = await getDeviceStatus(host, 4500);
      const device = upsertWorkingDevice({
        id: status.mac || status.ip,
        name: status.name,
        host: status.ip || status.host,
        ip: status.ip,
        mac: status.mac,
        ver: status.ver,
        arch: status.arch,
        ledCount: status.ledCount,
      });
      res.json({ device, status });
    } catch (err) {
      res.status(400).json({ error: err.message || 'Could not reach WLED device' });
    }
  });

  app.delete('/api/devices/:id', (req, res) => {
    const devices = removeWorkingDevice(decodeURIComponent(req.params.id));
    res.json({ devices });
  });

  // Live WLED device status & segment query
  app.get('/api/wled/status', async (req, res) => {
    try {
      const host = req.query.host;
      if (!host) return res.status(400).json({ error: 'Query param "host" is required' });
      const [status, ledmaps] = await Promise.all([
        getDeviceStatus(String(host), 4500),
        listLedMaps(String(host)),
      ]);
      const working = getWorkingDevices();
      if (working.some((d) => d.host === status.ip || d.host === String(host) || (d.mac && d.mac === status.mac))) {
        upsertWorkingDevice({
          id: status.mac || status.ip,
          name: status.name,
          host: status.ip || String(host),
          ip: status.ip,
          mac: status.mac,
          ver: status.ver,
          arch: status.arch,
          ledCount: status.ledCount,
        });
      }
      const devId = status.mac || status.ip || String(host);
      res.json({
        ...status,
        existingLedMaps: ledmaps,
        backups: listDeviceBackups(devId),
      });
    } catch (err) {
      res.status(502).json({ error: err.message || 'Failed to query WLED device' });
    }
  });

  // Prepare WLED for scan (auto-captures original backup if none exists, saves current state & blanks LEDs)
  app.post('/api/wled/prepare', async (req, res) => {
    try {
      const { host, deviceId, segmentId, scanAll, totalLeds, brightness, protocol, autoBackup = true } = req.body || {};
      if (!host) return res.status(400).json({ error: 'host is required' });

      let originalBackup = null;
      if (autoBackup) {
        const b = await ensureOriginalBackup(host, deviceId);
        if (b.created) originalBackup = b.backup;
      }

      const result = await prepareScan(host, {
        segmentId,
        scanAll,
        totalLeds,
        brightness,
        protocol,
      });
      res.json({ ...result, originalBackup });
    } catch (err) {
      res.status(502).json({ error: err.message || 'Failed to prepare WLED device' });
    }
  });

  // Illuminate one or more specific LEDs (all others black)
  app.post('/api/wled/illuminate', async (req, res) => {
    try {
      const { host, protocol, segmentId, scanAll, segLen, totalLeds, brightness, leds } = req.body || {};
      if (!host) return res.status(400).json({ error: 'host is required' });
      const result = await illuminateLeds(host, {
        protocol,
        segmentId,
        scanAll,
        segLen,
        totalLeds,
        brightness,
        leds: Array.isArray(leds) ? leds : [],
      });
      res.json(result);
    } catch (err) {
      res.status(502).json({ error: err.message || 'Failed to illuminate LED(s)' });
    }
  });

  // Restore saved WLED runtime state (segments/effects/power)
  app.post('/api/wled/restore', async (req, res) => {
    try {
      const { host, savedState } = req.body || {};
      if (!host) return res.status(400).json({ error: 'host is required' });
      const result = await restoreState(host, savedState);
      res.json(result);
    } catch (err) {
      res.status(502).json({ error: err.message || 'Failed to restore WLED state' });
    }
  });

  // Upload ledmap.json + auto-configure 2D Matrix + reboot & verify
  app.post('/api/wled/upload-map', async (req, res) => {
    try {
      const {
        host,
        deviceId,
        filename,
        ledmap,
        activate = true,
        configure2d = true,
        reboot = true,
        autoBackup = true,
      } = req.body || {};
      if (!host) return res.status(400).json({ error: 'host is required' });
      if (!ledmap) return res.status(400).json({ error: 'ledmap payload is required' });

      let originalBackup = null;
      if (autoBackup) {
        const b = await ensureOriginalBackup(host, deviceId);
        if (b.created) originalBackup = b.backup;
      }

      const result = await deployLedMapAndConfigure(host, {
        filename: filename || 'ledmap.json',
        ledmap,
        configure2d: Boolean(configure2d),
        activate: Boolean(activate),
        reboot: Boolean(reboot),
      });
      res.json({ ...result, originalBackup });
    } catch (err) {
      res.status(502).json({ error: err.message || 'Failed to upload ledmap.json to WLED' });
    }
  });

  // Reset WLED back to normal 1D strip & delete ledmap(s) (unstick device for re-scanning)
  app.post('/api/wled/reset-1d', async (req, res) => {
    try {
      const { host, deleteAllLedMaps = true, reboot = true } = req.body || {};
      if (!host) return res.status(400).json({ error: 'host is required' });
      const result = await resetToNormal1D(host, {
        deleteAllLedMaps: Boolean(deleteAllLedMaps),
        reboot: Boolean(reboot),
      });
      res.json(result);
    } catch (err) {
      res.status(502).json({ error: err.message || 'Failed to reset WLED to 1D mode' });
    }
  });

  // ======================== WLED Settings Backups ========================
  app.get('/api/backups', (req, res) => {
    const deviceId = req.query.deviceId ? String(req.query.deviceId) : null;
    res.json({ backups: listDeviceBackups(deviceId) });
  });

  app.post('/api/backups', async (req, res) => {
    try {
      const { host, deviceId, label, isOriginal = false } = req.body || {};
      if (!host) return res.status(400).json({ error: 'host is required' });
      const backup = await captureFullBackup(host, { label, isOriginal: Boolean(isOriginal) });
      const key = deviceId || backup.meta.deviceId;
      const meta = saveDeviceBackup(key, backup);
      res.json({ backup: meta, backups: listDeviceBackups(key) });
    } catch (err) {
      res.status(502).json({ error: err.message || 'Failed to create WLED backup' });
    }
  });

  app.delete('/api/backups/:deviceId/:backupId', (req, res) => {
    const deviceId = decodeURIComponent(req.params.deviceId);
    const backupId = decodeURIComponent(req.params.backupId);
    const backups = deleteDeviceBackup(deviceId, backupId);
    res.json({ backups });
  });

  app.post('/api/wled/restore-backup', async (req, res) => {
    try {
      const { host, deviceId, backupId, restorePresets = false } = req.body || {};
      if (!host) return res.status(400).json({ error: 'host is required' });
      if (!deviceId || !backupId) return res.status(400).json({ error: 'deviceId and backupId are required' });

      const backup = getDeviceBackup(deviceId, backupId);
      if (!backup) {
        return res.status(404).json({ error: 'Backup file not found on disk' });
      }

      const result = await restoreFromBackup(host, backup, { restorePresets: Boolean(restorePresets) });
      res.json(result);
    } catch (err) {
      res.status(502).json({ error: err.message || 'Failed to restore WLED backup' });
    }
  });

  // Saved scan sessions
  app.get('/api/scans', (req, res) => {
    res.json({ scans: getSavedScans() });
  });

  app.post('/api/scans', (req, res) => {
    try {
      const saved = saveScanSession(req.body || {});
      res.json({ scan: saved });
    } catch (err) {
      res.status(400).json({ error: err.message || 'Failed to save scan' });
    }
  });

  app.delete('/api/scans/:id', (req, res) => {
    const scans = deleteScanSession(decodeURIComponent(req.params.id));
    res.json({ scans });
  });

  // ======================== Remote Phone Camera & Desktop Control ========================
  app.get('/api/remote/events', (req, res) => {
    const role = req.query.role === 'camera' ? 'camera' : 'controller';
    const clientId = String(req.query.clientId || `client_${Date.now()}`);
    remoteHub.attachSse(req, res, { role, clientId });
  });

  app.get('/api/remote/cameras', (req, res) => {
    res.json({ cameras: remoteHub.getCameraList() });
  });

  app.post('/api/remote/camera/register', (req, res) => {
    try {
      const result = remoteHub.registerCamera(req.body || {});
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err.message || 'Could not register remote camera' });
    }
  });

  app.post('/api/remote/camera/unregister', (req, res) => {
    const clientId = req.body?.clientId;
    if (!clientId) return res.status(400).json({ error: 'clientId is required' });
    res.json(remoteHub.unregisterCamera(String(clientId)));
  });

  app.post(
    '/api/remote/camera/:id/frame',
    express.raw({ type: ['image/jpeg', 'application/octet-stream'], limit: '2mb' }),
    (req, res) => {
      const id = decodeURIComponent(req.params.id);
      const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      if (buf.length === 0) {
        return res.status(400).json({ error: 'Empty frame buffer' });
      }
      const width = req.query.w ? Number(req.query.w) : undefined;
      const height = req.query.h ? Number(req.query.h) : undefined;
      const result = remoteHub.updateFrame(id, buf, { width, height });
      res.json(result);
    }
  );

  app.get('/api/remote/camera/:id/frame', (req, res) => {
    const id = decodeURIComponent(req.params.id);
    const frame = remoteHub.getLatestFrame(id);
    if (!frame) {
      return res.status(404).end();
    }
    res.set({
      'Content-Type': 'image/jpeg',
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      'Content-Length': String(frame.length),
    });
    res.send(frame);
  });

  app.post('/api/remote/command', (req, res) => {
    try {
      const { cameraId, type, payload } = req.body || {};
      if (!cameraId || !type) {
        return res.status(400).json({ error: 'cameraId and type are required' });
      }
      const result = remoteHub.sendCommandToCamera(String(cameraId), { type, payload: payload || {} });
      res.json(result);
    } catch (err) {
      res.status(409).json({ error: err.message || 'Remote camera unavailable' });
    }
  });

  app.post('/api/remote/camera-event', (req, res) => {
    const { cameraId, eventType, payload } = req.body || {};
    if (!cameraId || !eventType) {
      return res.status(400).json({ error: 'cameraId and eventType are required' });
    }
    res.json(remoteHub.relayCameraEvent(String(cameraId), String(eventType), payload || {}));
  });

  return app;
}

async function startServer() {
  const app = createApp();
  startBackgroundDiscovery();

  const httpServer = http.createServer(app);
  httpServer.listen(HTTP_PORT, '0.0.0.0', () => {
    console.log('\n=======================================================');
    console.log('  WLED 2D Mapper Server Running');
    console.log('=======================================================');
    console.log(`  Local (Laptop/PC):  http://localhost:${HTTP_PORT}`);
  });

  try {
    const tlsCreds = await getTlsCredentials();
    const httpsServer = https.createServer(tlsCreds, app);
    httpsServer.listen(HTTPS_PORT, '0.0.0.0', () => {
      const lan = getLanAddresses();
      console.log(`  HTTPS (Local):      https://localhost:${HTTPS_PORT}`);
      if (lan.length > 0) {
        console.log('\n  Phone / Tablet Camera Access (Same Wi-Fi, HTTPS required):');
        for (const iface of lan) {
          console.log(`    -> https://${iface.address}:${HTTPS_PORT}   (${iface.name})`);
        }
        console.log('  Note: Accept the local self-signed certificate once on your phone.');
      }
      console.log('=======================================================\n');
    });
  } catch (err) {
    console.warn('[HTTPS] Could not start HTTPS server:', err.message);
    console.log('=======================================================\n');
  }

  process.on('SIGINT', () => {
    stopBackgroundDiscovery();
    process.exit(0);
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  startServer();
}
