import fs from 'node:fs';
import path from 'node:path';

const DATA_DIR = path.resolve(process.cwd(), 'data');
const DEVICES_FILE = path.join(DATA_DIR, 'devices.json');
const SCANS_FILE = path.join(DATA_DIR, 'scans.json');
const BACKUPS_DIR = path.join(DATA_DIR, 'backups');

function ensureDataDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function sanitizeKey(str) {
  return String(str || 'device').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 64) || 'device';
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonSafe(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2), 'utf8');
}

export function getWorkingDevices() {
  return readJsonSafe(DEVICES_FILE, []);
}

export function saveWorkingDevices(devices) {
  writeJsonSafe(DEVICES_FILE, devices);
  return devices;
}

export function upsertWorkingDevice(device) {
  const list = getWorkingDevices();
  const normalizedHost = String(device.host || device.ip || '').trim();
  const id = device.id || device.mac || normalizedHost;
  const idx = list.findIndex(
    (d) =>
      (device.mac && d.mac && d.mac === device.mac) ||
      d.id === id ||
      d.host === normalizedHost
  );

  const entry = {
    id,
    name: device.name || normalizedHost,
    host: normalizedHost,
    ip: device.ip || normalizedHost,
    mac: device.mac || null,
    ver: device.ver || null,
    arch: device.arch || null,
    ledCount: device.ledCount ?? null,
    addedAt: idx >= 0 ? list[idx].addedAt : new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  if (idx >= 0) {
    list[idx] = { ...list[idx], ...entry };
  } else {
    list.push(entry);
  }
  saveWorkingDevices(list);
  return entry;
}

export function removeWorkingDevice(id) {
  const list = getWorkingDevices().filter((d) => d.id !== id && d.host !== id);
  saveWorkingDevices(list);
  return list;
}

export function getSavedScans() {
  return readJsonSafe(SCANS_FILE, []);
}

export function saveScanSession(scan) {
  const scans = getSavedScans();
  const id = scan.id || `scan_${Date.now()}`;
  const record = {
    ...scan,
    id,
    savedAt: new Date().toISOString(),
  };
  const idx = scans.findIndex((s) => s.id === id);
  if (idx >= 0) {
    scans[idx] = record;
  } else {
    scans.unshift(record);
  }
  const trimmed = scans.slice(0, 30);
  writeJsonSafe(SCANS_FILE, trimmed);
  return record;
}

export function deleteScanSession(id) {
  const scans = getSavedScans().filter((s) => s.id !== id);
  writeJsonSafe(SCANS_FILE, scans);
  return scans;
}

// ======================== WLED Settings Backups ========================

function getDeviceBackupDir(deviceId) {
  return path.join(BACKUPS_DIR, sanitizeKey(deviceId));
}

/**
 * Saves a complete WLED backup JSON file under data/backups/<deviceId>/<backupId>.json.
 */
export function saveDeviceBackup(deviceId, backupPayload) {
  const safeDev = sanitizeKey(deviceId);
  const id = backupPayload.meta?.id || `backup_${Date.now()}`;
  const safeId = sanitizeKey(id);
  const filePath = path.join(getDeviceBackupDir(safeDev), `${safeId}.json`);

  const record = {
    meta: {
      ...backupPayload.meta,
      id: safeId,
      deviceId: safeDev,
      createdAt: backupPayload.meta?.createdAt || new Date().toISOString(),
      relativePath: path.relative(process.cwd(), filePath).replace(/\\/g, '/'),
    },
    cfg: backupPayload.cfg || null,
    presets: backupPayload.presets || null,
    state: backupPayload.state || null,
    ledmaps: backupPayload.ledmaps || {},
  };

  writeJsonSafe(filePath, record);
  return record.meta;
}

/**
 * Lists backup summaries for a specific deviceId, or across all devices if omitted.
 */
export function listDeviceBackups(deviceId = null) {
  if (!fs.existsSync(BACKUPS_DIR)) return [];
  const results = [];

  const dirs = deviceId
    ? [getDeviceBackupDir(deviceId)]
    : fs
        .readdirSync(BACKUPS_DIR, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => path.join(BACKUPS_DIR, d.name));

  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
    for (const file of files) {
      const fullPath = path.join(dir, file);
      const data = readJsonSafe(fullPath, null);
      if (data && data.meta) {
        results.push({
          ...data.meta,
          ledmapFiles: Object.keys(data.ledmaps || {}),
          hasPresets: Boolean(data.presets && Object.keys(data.presets).length > 0),
          relativePath: path.relative(process.cwd(), fullPath).replace(/\\/g, '/'),
        });
      }
    }
  }

  // Sort Original backup first, then newest first
  results.sort((a, b) => {
    if (Boolean(a.isOriginal) !== Boolean(b.isOriginal)) {
      return a.isOriginal ? -1 : 1;
    }
    return String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
  });
  return results;
}

export function hasOriginalBackup(deviceId) {
  return listDeviceBackups(deviceId).some((b) => b.isOriginal);
}

export function getDeviceBackup(deviceId, backupId) {
  const filePath = path.join(getDeviceBackupDir(deviceId), `${sanitizeKey(backupId)}.json`);
  return readJsonSafe(filePath, null);
}

export function deleteDeviceBackup(deviceId, backupId) {
  const filePath = path.join(getDeviceBackupDir(deviceId), `${sanitizeKey(backupId)}.json`);
  if (fs.existsSync(filePath)) {
    fs.unlinkSync(filePath);
  }
  return listDeviceBackups(deviceId);
}
