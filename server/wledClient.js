import dgram from 'node:dgram';
import dns from 'node:dns/promises';

const DDP_PORT = 4048;
const DDP_MAX_LEDS_PER_PACKET = 480;

/**
 * Normalizes user-entered WLED host / IP into a base HTTP URL and bare hostname.
 */
export function normalizeHost(rawHost) {
  let clean = String(rawHost || '').trim();
  clean = clean.replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
  if (!clean) {
    throw new Error('WLED host/IP is required');
  }
  const [hostname, port] = clean.split(':');
  const baseUrl = port ? `http://${hostname}:${port}` : `http://${hostname}`;
  return { clean, hostname, port: port ? Number(port) : 80, baseUrl };
}

/**
 * Fetches JSON from a WLED device with timeout and helpful error messages.
 */
async function wledFetchJson(host, endpoint, options = {}, timeoutMs = 4500) {
  const { baseUrl } = normalizeHost(host);
  const url = `${baseUrl}${endpoint}`;
  const res = await fetch(url, {
    ...options,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`WLED HTTP ${res.status} on ${endpoint}${body ? `: ${body.slice(0, 120)}` : ''}`);
  }
  return res.json();
}

/**
 * Builds a raw RFC-7578 multipart/form-data Buffer with an exact Content-Length.
 * Avoids Node fetch/undici chunked streaming and filename percent-encoding issues
 * that can trip up ESPAsyncWebServer on ESP32/ESP8266.
 */
export function buildMultipartBody(fields) {
  const boundary = `----WledMapperBoundary${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const chunks = [];

  for (const field of fields) {
    let header = `--${boundary}\r\nContent-Disposition: form-data; name="${field.name}"`;
    if (field.filename != null) {
      header += `; filename="${field.filename}"`;
    }
    header += '\r\n';
    if (field.contentType) {
      header += `Content-Type: ${field.contentType}\r\n`;
    }
    header += '\r\n';
    chunks.push(Buffer.from(header, 'utf8'));
    chunks.push(Buffer.isBuffer(field.value) ? field.value : Buffer.from(String(field.value ?? ''), 'utf8'));
    chunks.push(Buffer.from('\r\n', 'utf8'));
  }

  chunks.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
  const body = Buffer.concat(chunks);
  return {
    body,
    contentType: `multipart/form-data; boundary=${boundary}`,
    contentLength: String(body.length),
  };
}

/**
 * Reads /json from WLED and returns normalized device metadata, LED count, 2D matrix info, and segments.
 */
export async function getDeviceStatus(host, timeoutMs = 4000) {
  const { clean, hostname } = normalizeHost(host);
  const data = await wledFetchJson(clean, '/json', { method: 'GET' }, timeoutMs);
  if (!data || !data.info || !data.info.leds || !data.state) {
    throw new Error(`Host ${clean} did not return a valid WLED /json payload`);
  }

  const { info, state } = data;
  const totalLeds = Number(info.leds.count) || 0;
  const matrix = info.leds.matrix && info.leds.matrix.w > 0 && info.leds.matrix.h > 0
    ? { w: info.leds.matrix.w, h: info.leds.matrix.h }
    : null;
  const is2d = Boolean(matrix);

  const rawSegments = Array.isArray(state.seg) ? state.seg : [];
  const segments = rawSegments
    .filter((s) => s && typeof s.stop === 'number' && s.stop > (s.start ?? 0))
    .map((s, idx) => {
      const id = s.id ?? idx;
      const start = s.start ?? 0;
      const stop = s.stop ?? totalLeds;
      const startY = s.startY ?? 0;
      const stopY = s.stopY ?? 0;
      const segIs2d = stopY > startY && stopY > 1;
      const len = typeof s.len === 'number' && s.len > 0
        ? s.len
        : segIs2d
          ? (stop - start) * (stopY - startY)
          : Math.max(0, stop - start);
      return {
        id,
        name: s.n || `Segment ${id}`,
        start,
        stop,
        startY,
        stopY,
        is2d: segIs2d,
        len,
        on: Boolean(s.on),
        sel: Boolean(s.sel),
        bri: s.bri ?? 255,
        fx: s.fx ?? 0,
      };
    });

  const selectedSeg =
    segments.find((s) => s.sel) ||
    segments.find((s) => s.id === state.mainseg) ||
    segments[0] ||
    null;

  return {
    name: info.name || hostname,
    host: clean,
    ip: info.ip || hostname,
    mac: info.mac || null,
    ver: info.ver || 'unknown',
    arch: info.arch || 'unknown',
    ledCount: totalLeds,
    matrix,
    is2d,
    on: Boolean(state.on),
    bri: state.bri ?? 128,
    ledmap: state.ledmap ?? 0,
    mainseg: state.mainseg ?? 0,
    activeSegmentId: selectedSeg ? selectedSeg.id : 0,
    segments,
    rawState: state,
  };
}

/**
 * Quick probe used by LAN discovery to check if an IP is a WLED controller.
 */
export async function probeWledInfo(host, timeoutMs = 1500) {
  const { clean, hostname } = normalizeHost(host);
  const info = await wledFetchJson(clean, '/json/info', { method: 'GET' }, timeoutMs);
  if (!info || !info.leds || typeof info.leds.count !== 'number' || !info.ver) {
    throw new Error('Not a WLED device');
  }
  return {
    id: info.mac || info.ip || hostname,
    name: info.name || hostname,
    host: info.ip || clean,
    ip: info.ip || hostname,
    mac: info.mac || null,
    ver: info.ver,
    arch: info.arch || 'unknown',
    ledCount: info.leds.count,
    matrix: info.leds.matrix || null,
  };
}

/**
 * Lists existing files on WLED's filesystem and returns ledmap*.json entries.
 */
export async function listLedMaps(host) {
  const { clean } = normalizeHost(host);
  try {
    const files = await wledFetchJson(clean, '/edit?list=/', { method: 'GET' }, 4000);
    if (!Array.isArray(files)) return [];
    return files
      .map((f) => (typeof f === 'string' ? f : f.name))
      .filter((name) => typeof name === 'string' && /^\/?ledmap\d*\.json$/i.test(name))
      .map((name) => (name.startsWith('/') ? name.slice(1) : name))
      .sort();
  } catch {
    return [];
  }
}

/**
 * Uploads any file to WLED flash storage via POST /upload (primary WLED endpoint)
 * with automatic fallback to POST /edit, then verifies the file is readable.
 */
export async function uploadFileToWled(host, remoteFilename, contentString, contentType = 'application/json') {
  const { baseUrl } = normalizeHost(host);
  const cleanName = String(remoteFilename || '').replace(/^\/+/, '');
  if (!cleanName) throw new Error('Remote filename is required');
  const remotePath = `/${cleanName}`;

  const multipart = buildMultipartBody([
    {
      name: 'data',
      filename: remotePath,
      contentType,
      value: contentString,
    },
  ]);

  const endpoints = ['/upload', '/edit'];
  let lastError = null;
  let usedEndpoint = null;

  for (const endpoint of endpoints) {
    try {
      const res = await fetch(`${baseUrl}${endpoint}`, {
        method: 'POST',
        headers: {
          'Content-Type': multipart.contentType,
          'Content-Length': multipart.contentLength,
        },
        body: multipart.body,
        signal: AbortSignal.timeout(12000),
      });
      if (res.ok) {
        usedEndpoint = endpoint;
        break;
      }
      const txt = await res.text().catch(() => '');
      lastError = new Error(`HTTP ${res.status} on ${endpoint}${txt ? `: ${txt.slice(0, 120)}` : ''}`);
    } catch (err) {
      lastError = err;
    }
  }

  if (!usedEndpoint) {
    throw lastError || new Error(`Failed to upload ${remotePath} to WLED`);
  }

  // Verify the file is actually saved and readable on WLED flash
  let verified = false;
  try {
    const check = await fetch(`${baseUrl}${remotePath}`, {
      method: 'GET',
      signal: AbortSignal.timeout(4000),
    });
    if (check.ok) {
      const text = await check.text();
      verified = text.length > 0;
    }
  } catch {
    // Some mock or restricted builds may not serve the file directly; keep going
  }

  return {
    ok: true,
    filename: cleanName,
    endpoint: usedEndpoint,
    bytes: Buffer.byteLength(contentString, 'utf8'),
    verified,
  };
}

/**
 * Deletes a file from WLED's LittleFS/SPIFFS storage via DELETE /edit (matching WLED's own /edit UI).
 */
export async function deleteFileFromWled(host, remoteFilename) {
  const { baseUrl } = normalizeHost(host);
  const cleanName = String(remoteFilename || '').replace(/^\/+/, '');
  if (!cleanName) throw new Error('Filename is required');
  const remotePath = `/${cleanName}`;

  const multipart = buildMultipartBody([
    { name: 'path', value: remotePath },
  ]);

  let deleted = false;
  let lastErr = null;

  // Attempt 1: Exact method WLED's /edit UI uses: DELETE /edit with FormData("path", "/ledmap.json")
  try {
    const res = await fetch(`${baseUrl}/edit`, {
      method: 'DELETE',
      headers: {
        'Content-Type': multipart.contentType,
        'Content-Length': multipart.contentLength,
      },
      body: multipart.body,
      signal: AbortSignal.timeout(6000),
    });
    if (res.ok) deleted = true;
    else lastErr = new Error(`DELETE /edit HTTP ${res.status}`);
  } catch (err) {
    lastErr = err;
  }

  // Attempt 2: Fallback query string DELETE /edit?path=/ledmap.json
  if (!deleted) {
    try {
      const res = await fetch(`${baseUrl}/edit?path=${encodeURIComponent(remotePath)}`, {
        method: 'DELETE',
        signal: AbortSignal.timeout(6000),
      });
      if (res.ok) deleted = true;
      else lastErr = new Error(`DELETE /edit?path HTTP ${res.status}`);
    } catch (err) {
      lastErr = err;
    }
  }

  if (!deleted) {
    throw lastErr || new Error(`Could not delete ${remotePath} from WLED`);
  }

  return { ok: true, filename: cleanName };
}

/**
 * Configures WLED's 2D Matrix settings (or resets to 1D Strip) via POST /settings/2D.
 * Matches WLED 0.14/0.15's native 2D Setup form fields (SOMP, MPC, P0B, P0R, P0V, P0S, P0W, P0H, P0X, P0Y).
 */
export async function configure2dMatrix(host, options = {}) {
  const { baseUrl } = normalizeHost(host);
  const enabled = Boolean(options.enabled);
  const params = new URLSearchParams();

  if (!enabled) {
    params.set('SOMP', '0');
    params.set('MPC', '1');
  } else {
    const panels = Array.isArray(options.panels) && options.panels.length > 0
      ? options.panels
      : [
          {
            b: false,
            r: false,
            v: false,
            s: false,
            w: Math.max(1, Math.min(255, Math.round(Number(options.width) || 16))),
            h: Math.max(1, Math.min(255, Math.round(Number(options.height) || 16))),
            x: 0,
            y: 0,
          },
        ];

    params.set('SOMP', '1');
    params.set('MPC', String(panels.length));
    panels.forEach((p, idx) => {
      params.set(`P${idx}B`, p.b ? '1' : '0');
      params.set(`P${idx}R`, p.r ? '1' : '0');
      params.set(`P${idx}V`, p.v ? '1' : '0');
      if (p.s) params.set(`P${idx}S`, 'on');
      params.set(`P${idx}W`, String(Math.max(1, Math.min(255, Math.round(Number(p.w) || 1)))));
      params.set(`P${idx}H`, String(Math.max(1, Math.min(255, Math.round(Number(p.h) || 1)))));
      params.set(`P${idx}X`, String(Math.max(0, Math.min(255, Math.round(Number(p.x) || 0)))));
      params.set(`P${idx}Y`, String(Math.max(0, Math.min(255, Math.round(Number(p.y) || 0)))));
    });
  }

  const encoded = params.toString();
  const res = await fetch(`${baseUrl}/settings/2D`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Content-Length': String(Buffer.byteLength(encoded, 'utf8')),
    },
    body: encoded,
    signal: AbortSignal.timeout(8000),
  });

  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`WLED 2D settings update failed (HTTP ${res.status}): ${txt.slice(0, 120)}`);
  }

  return {
    ok: true,
    enabled,
    width: enabled ? Number(options.width || options.panels?.[0]?.w || 0) : null,
    height: enabled ? Number(options.height || options.panels?.[0]?.h || 0) : null,
  };
}

/**
 * Reboots WLED cleanly and polls until it comes back online.
 */
export async function rebootAndWait(host, timeoutMs = 18000) {
  try {
    await wledFetchJson(host, '/json/state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rb: true }),
    }, 3500);
  } catch {
    // Device may close the socket immediately upon starting reboot; that's expected
  }

  const deadline = Date.now() + timeoutMs;
  // Wait briefly so we don't catch the device BEFORE it reboots
  await new Promise((r) => setTimeout(r, 2200));

  while (Date.now() < deadline) {
    try {
      const status = await getDeviceStatus(host, 2000);
      return { rebooted: true, online: true, status };
    } catch {
      await new Promise((r) => setTimeout(r, 750));
    }
  }

  return { rebooted: true, online: false, status: null };
}

/**
 * Captures a full backup of WLED's settings, presets, live state, and existing ledmap*.json files.
 */
export async function captureFullBackup(host, { label = null, isOriginal = false } = {}) {
  const { baseUrl } = normalizeHost(host);
  const [status, cfg, ledmapNames] = await Promise.all([
    getDeviceStatus(host, 5000),
    wledFetchJson(host, '/json/cfg', { method: 'GET' }, 5000).catch(() => null),
    listLedMaps(host),
  ]);

  let presets = null;
  try {
    const pRes = await fetch(`${baseUrl}/presets.json`, { signal: AbortSignal.timeout(4000) });
    if (pRes.ok) {
      presets = await pRes.json();
    }
  } catch {
    presets = null;
  }

  const ledmaps = {};
  for (const name of ledmapNames) {
    try {
      const lmRes = await fetch(`${baseUrl}/${name}`, { signal: AbortSignal.timeout(4000) });
      if (lmRes.ok) {
        ledmaps[name] = await lmRes.text();
      }
    } catch {
      // skip unreadable map
    }
  }

  const deviceId = status.mac || status.ip || status.host;
  const now = new Date();
  const autoLabel =
    label ||
    (isOriginal
      ? 'Original (Pre-Map Backup)'
      : `Backup ${now.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}`);

  return {
    meta: {
      id: isOriginal ? 'original_pre_map' : `backup_${Date.now()}`,
      label: autoLabel,
      isOriginal: Boolean(isOriginal),
      deviceId,
      deviceName: status.name,
      host: status.ip || status.host,
      mac: status.mac,
      ver: status.ver,
      arch: status.arch,
      ledCount: status.ledCount,
      is2d: status.is2d,
      matrix: status.matrix,
      createdAt: now.toISOString(),
    },
    cfg,
    presets,
    state: status.rawState,
    ledmaps,
  };
}

/**
 * Uploads a ledmap.json (or ledmap1.json..ledmap9.json) directly to WLED,
 * optionally configures WLED 2D Matrix dimensions (W x H), activates the slot,
 * reboots WLED cleanly, and unfreezes segment 0 across the full 2D matrix.
 */
export async function deployLedMapAndConfigure(host, options = {}) {
  const {
    filename = 'ledmap.json',
    ledmap,
    configure2d = true,
    activate = true,
    reboot = true,
  } = options;

  const cleanName = String(filename || 'ledmap.json').replace(/^\/+/, '');
  if (!/^ledmap([1-9])?\.json$/i.test(cleanName)) {
    throw new Error('Filename must be ledmap.json or ledmap1.json through ledmap9.json');
  }

  const parsed = typeof ledmap === 'string' ? JSON.parse(ledmap) : ledmap;
  const serialized = JSON.stringify(parsed);

  // 1. Upload file to WLED flash storage
  const uploadResult = await uploadFileToWled(host, cleanName, serialized, 'application/json');

  // 2. Configure 2D Matrix dimensions if requested
  let matrixConfigured = false;
  if (configure2d && parsed.width > 0 && parsed.height > 0) {
    await configure2dMatrix(host, {
      enabled: true,
      width: parsed.width,
      height: parsed.height,
    });
    matrixConfigured = true;
  }

  // 3. Determine ledmap slot index (0 for ledmap.json, 1..9 for ledmap1..9.json)
  const match = cleanName.match(/^ledmap(\d)?\.json$/i);
  const slot = match && match[1] ? Number(match[1]) : 0;

  // 4. Reboot WLED so the new ledmap.json & 2D matrix buffers load cleanly
  let onlineStatus = null;
  if (reboot) {
    const rb = await rebootAndWait(host, 20000);
    onlineStatus = rb.status;
  }

  // 5. Activate slot & unfreeze segment 0 so 2D effects immediately play across the whole map
  let activatedSlot = null;
  try {
    const statePayload = {
      on: true,
      live: false,
      lor: 0,
    };
    if (activate) {
      statePayload.ledmap = slot;
      activatedSlot = slot;
    }
    if (matrixConfigured && parsed.width > 0 && parsed.height > 0) {
      statePayload.seg = [
        {
          id: 0,
          start: 0,
          stop: parsed.width,
          startY: 0,
          stopY: parsed.height,
          on: true,
          frz: false,
        },
      ];
    } else {
      statePayload.seg = [{ id: 0, on: true, frz: false }];
    }

    await wledFetchJson(host, '/json/state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(statePayload),
    }, 5000);

    onlineStatus = await getDeviceStatus(host, 4000).catch(() => onlineStatus);
  } catch {
    // Ignore if device is still finishing startup
  }

  return {
    ok: true,
    filename: cleanName,
    bytes: uploadResult.bytes,
    endpoint: uploadResult.endpoint,
    verified: uploadResult.verified,
    matrixConfigured,
    width: parsed.width,
    height: parsed.height,
    activatedSlot,
    rebooted: Boolean(reboot),
    status: onlineStatus,
  };
}

/**
 * Resets a WLED device back to normal 1D Strip operation by deleting ledmap file(s),
 * switching 2D Configuration to 1D Strip (SOMP=0), rebooting, and unfreezing segment 0.
 * Fixes devices that are "stuck" on an uploaded ledmap.json so all physical LEDs work again.
 */
export async function resetToNormal1D(host, { deleteAllLedMaps = true, reboot = true } = {}) {
  const existingMaps = await listLedMaps(host);
  const targets = deleteAllLedMaps
    ? existingMaps
    : existingMaps.filter((m) => m.toLowerCase() === 'ledmap.json');

  const deletedMaps = [];
  const deleteErrors = [];
  for (const name of targets) {
    try {
      await deleteFileFromWled(host, name);
      deletedMaps.push(name);
    } catch (err) {
      deleteErrors.push(`${name}: ${err.message}`);
    }
  }

  // Switch WLED 2D Configuration back to 1D Strip
  await configure2dMatrix(host, { enabled: false });

  let status = null;
  if (reboot) {
    const rb = await rebootAndWait(host, 20000);
    status = rb.status;
  }

  // Ensure segment 0 is unfrozen and spans the full physical strip
  try {
    const curStatus = status || (await getDeviceStatus(host, 4000));
    await wledFetchJson(host, '/json/state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        on: true,
        live: false,
        lor: 0,
        ledmap: 0,
        seg: [
          {
            id: 0,
            start: 0,
            stop: curStatus.ledCount,
            on: true,
            frz: false,
          },
        ],
      }),
    }, 4500);
    status = await getDeviceStatus(host, 4000);
  } catch {
    // keep latest status
  }

  const remainingMaps = await listLedMaps(host);

  return {
    ok: true,
    deletedMaps,
    deleteErrors,
    remainingMaps,
    rebooted: Boolean(reboot),
    status,
  };
}

/**
 * Restores a WLED device from a previously saved backup (data/backups/...).
 * Safely restores ledmaps, 1D/2D matrix config, non-network cfg settings, optional presets,
 * reboots WLED, and restores the original live state without ever overwriting Wi-Fi credentials.
 */
export async function restoreFromBackup(host, backup, { restorePresets = false } = {}) {
  if (!backup || !backup.meta) {
    throw new Error('Invalid backup payload');
  }

  const backupLedMaps = backup.ledmaps || {};
  const existingMaps = await listLedMaps(host);

  // 1. Delete any ledmap*.json currently on WLED that was NOT in the backup
  const deletedMaps = [];
  for (const name of existingMaps) {
    if (!Object.prototype.hasOwnProperty.call(backupLedMaps, name)) {
      await deleteFileFromWled(host, name).catch(() => {});
      deletedMaps.push(name);
    }
  }

  // 2. Re-upload any ledmap*.json files that WERE present in the backup
  const restoredMaps = [];
  for (const [name, content] of Object.entries(backupLedMaps)) {
    if (typeof content === 'string' && content.length > 0) {
      await uploadFileToWled(host, name, content, 'application/json');
      restoredMaps.push(name);
    }
  }

  // 3. Restore 1D vs 2D Matrix configuration via /settings/2D
  const backedUpMatrix = backup.cfg?.hw?.led?.matrix;
  const was2d = Boolean(backup.meta.is2d || (backedUpMatrix && backedUpMatrix.mpc > 0 && Array.isArray(backedUpMatrix.panels) && backedUpMatrix.panels.length > 0));
  if (was2d) {
    await configure2dMatrix(host, {
      enabled: true,
      width: backup.meta.matrix?.w || backedUpMatrix?.panels?.[0]?.w || 16,
      height: backup.meta.matrix?.h || backedUpMatrix?.panels?.[0]?.h || 16,
      panels: backedUpMatrix?.panels || null,
    });
  } else {
    await configure2dMatrix(host, { enabled: false });
  }

  // 4. Restore safe non-network sections of cfg via /json/cfg (NEVER touches nw/ap/wifi passwords!)
  if (backup.cfg && typeof backup.cfg === 'object') {
    const safeCfg = {};
    if (backup.cfg.light) safeCfg.light = backup.cfg.light;
    if (backup.cfg.def) safeCfg.def = backup.cfg.def;
    if (backup.cfg.hw?.led) {
      const { matrix: _omitMatrix, ...ledHardware } = backup.cfg.hw.led;
      safeCfg.hw = { led: ledHardware };
    }
    if (Object.keys(safeCfg).length > 0) {
      await wledFetchJson(host, '/json/cfg', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(safeCfg),
      }, 5000).catch(() => {});
    }
  }

  // 5. Optionally restore presets.json
  let presetsRestored = false;
  if (restorePresets && backup.presets) {
    await uploadFileToWled(host, 'presets.json', JSON.stringify(backup.presets), 'application/json');
    presetsRestored = true;
  }

  // 6. Reboot WLED cleanly so all restored files & 1D/2D config take effect
  const rb = await rebootAndWait(host, 20000);

  // 7. Restore original live state (effects, colors, brightness, segments, unfreeze)
  if (backup.state) {
    const cleanState = {
      ...backup.state,
      seg: Array.isArray(backup.state.seg)
        ? backup.state.seg.map((s) => ({ ...s, frz: false }))
        : undefined,
    };
    await restoreState(host, cleanState).catch(() => {});
  }

  const finalStatus = await getDeviceStatus(host, 4500).catch(() => rb.status);
  const remainingMaps = await listLedMaps(host);

  return {
    ok: true,
    backupId: backup.meta.id,
    label: backup.meta.label,
    restoredMode: was2d ? '2D Matrix' : '1D Strip',
    deletedMaps,
    restoredMaps,
    remainingMaps,
    presetsRestored,
    status: finalStatus,
  };
}

/**
 * Legacy wrapper preserved for compatibility.
 */
export async function uploadLedMap(host, filename, jsonContent, activate = false) {
  return deployLedMapAndConfigure(host, {
    filename,
    ledmap: jsonContent,
    configure2d: false,
    activate,
    reboot: false,
  });
}

/**
 * Sends raw RGB LED data to WLED over DDP (UDP port 4048).
 */
async function sendDdpFrame(host, rgbBuffer) {
  const { hostname } = normalizeHost(host);
  let targetIp = hostname;
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname)) {
    const resolved = await dns.lookup(hostname, { family: 4 });
    targetIp = resolved.address;
  }

  const socket = dgram.createSocket('udp4');
  const totalBytes = rgbBuffer.length;
  const maxChunkBytes = DDP_MAX_LEDS_PER_PACKET * 3;

  try {
    for (let offset = 0; offset < totalBytes; offset += maxChunkBytes) {
      const end = Math.min(offset + maxChunkBytes, totalBytes);
      const chunkLen = end - offset;
      const isLast = end >= totalBytes;

      const header = Buffer.alloc(10);
      header[0] = 0x40 | (isLast ? 0x01 : 0x00); // Version 1 + PUSH on last packet
      header[1] = 0x00;
      header[2] = 0x01; // Data type: RGB 8-bit
      header[3] = 0x01; // Output ID
      header.writeUInt32BE(offset, 4);
      header.writeUInt16BE(chunkLen, 8);

      const packet = Buffer.concat([header, rgbBuffer.subarray(offset, end)]);

      await new Promise((resolve, reject) => {
        socket.send(packet, DDP_PORT, targetIp, (err) => {
          if (err) reject(err);
          else resolve();
        });
      });
    }
  } finally {
    socket.close();
  }
}

/**
 * Compacts sorted LED indices with matching colors into WLED seg.i range/single commands.
 */
function buildCompactLedCommands(entries) {
  if (!entries.length) return [];
  const sorted = [...entries].sort((a, b) => a.relIdx - b.relIdx);
  const commands = [];
  let i = 0;

  while (i < sorted.length) {
    const start = sorted[i].relIdx;
    const color = sorted[i].color;
    let end = start + 1;
    let j = i + 1;
    while (
      j < sorted.length &&
      sorted[j].relIdx === end &&
      sorted[j].color[0] === color[0] &&
      sorted[j].color[1] === color[1] &&
      sorted[j].color[2] === color[2]
    ) {
      end += 1;
      j += 1;
    }

    if (end - start === 1) {
      commands.push({ tokens: [start, color] });
    } else {
      commands.push({ tokens: [start, end, color] });
    }
    i = j;
  }

  return commands;
}

/**
 * Prepares WLED for scanning: snapshots current state, turns off all segments/LEDs,
 * and configures instant transitions (transition: 0) with the target segment frozen/solid.
 */
export async function prepareScan(host, options = {}) {
  const {
    segmentId = 0,
    scanAll = false,
    totalLeds = 0,
    brightness = 255,
    protocol = 'http',
  } = options;

  const status = await getDeviceStatus(host, 4500);
  const savedState = status.rawState;
  const ledCount = totalLeds || status.ledCount;

  if (protocol === 'ddp') {
    await wledFetchJson(host, '/json/state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        on: true,
        bri: Math.max(1, Math.min(255, Number(brightness) || 255)),
        transition: 0,
        lor: 0,
      }),
    });
    const blackBuf = Buffer.alloc(Math.max(1, ledCount) * 3, 0);
    await sendDdpFrame(host, blackBuf);
    return { savedState, ledCount, protocol: 'ddp' };
  }

  const segUpdates = [];
  if (scanAll) {
    segUpdates.push({
      id: 0,
      start: 0,
      stop: ledCount,
      on: true,
      bri: 255,
      fx: 0,
      col: [[0, 0, 0], [0, 0, 0], [0, 0, 0]],
      i: [0, ledCount, [0, 0, 0]],
    });
    for (const seg of status.segments) {
      if (seg.id !== 0) {
        segUpdates.push({ id: seg.id, stop: 0, on: false });
      }
    }
  } else {
    for (const seg of status.segments) {
      if (seg.id === Number(segmentId)) {
        segUpdates.push({
          id: seg.id,
          on: true,
          bri: 255,
          fx: 0,
          col: [[0, 0, 0], [0, 0, 0], [0, 0, 0]],
          i: [0, seg.len, [0, 0, 0]],
        });
      } else {
        segUpdates.push({
          id: seg.id,
          on: false,
          col: [[0, 0, 0], [0, 0, 0], [0, 0, 0]],
        });
      }
    }
  }

  await wledFetchJson(host, '/json/state', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      on: true,
      bri: Math.max(1, Math.min(255, Number(brightness) || 255)),
      transition: 0,
      live: false,
      lor: 1,
      seg: segUpdates,
    }),
  });

  return { savedState, ledCount, protocol: 'http' };
}

/**
 * Illuminates one or more specific LEDs while keeping all others off.
 */
export async function illuminateLeds(host, options = {}) {
  const {
    protocol = 'http',
    segmentId = 0,
    scanAll = false,
    segLen = 1,
    totalLeds = 1,
    brightness = 255,
    leds = [],
  } = options;

  const clampedBri = Math.max(1, Math.min(255, Number(brightness) || 255));

  if (protocol === 'ddp') {
    const count = Math.max(1, Number(totalLeds) || 1);
    const buf = Buffer.alloc(count * 3, 0);
    for (const led of leds) {
      const pIdx = Number(led.physicalIndex);
      if (Number.isInteger(pIdx) && pIdx >= 0 && pIdx < count) {
        const [r, g, b] = led.color || [255, 255, 255];
        buf[pIdx * 3] = Math.max(0, Math.min(255, Math.round(r)));
        buf[pIdx * 3 + 1] = Math.max(0, Math.min(255, Math.round(g)));
        buf[pIdx * 3 + 2] = Math.max(0, Math.min(255, Math.round(b)));
      }
    }
    await sendDdpFrame(host, buf);
    return { ok: true, count: leds.length, protocol: 'ddp' };
  }

  const targetSegId = scanAll ? 0 : Number(segmentId);
  const clearLen = Math.max(1, Number(scanAll ? totalLeds : segLen) || 1);

  const normalizedEntries = leds
    .map((l) => ({
      relIdx: scanAll ? Number(l.physicalIndex) : Number(l.relIdx ?? l.physicalIndex),
      color: Array.isArray(l.color) && l.color.length === 3
        ? l.color.map((c) => Math.max(0, Math.min(255, Math.round(Number(c) || 0))))
        : [255, 255, 255],
    }))
    .filter((l) => Number.isInteger(l.relIdx) && l.relIdx >= 0 && l.relIdx < clearLen);

  const commands = buildCompactLedCommands(normalizedEntries);

  const MAX_COMMANDS_PER_REQ = 50;
  if (commands.length === 0) {
    await wledFetchJson(host, '/json/state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        on: true,
        bri: clampedBri,
        transition: 0,
        seg: [{ id: targetSegId, on: true, bri: 255, fx: 0, i: [0, clearLen, [0, 0, 0]] }],
      }),
    });
    return { ok: true, count: 0, protocol: 'http' };
  }

  for (let offset = 0; offset < commands.length; offset += MAX_COMMANDS_PER_REQ) {
    const slice = commands.slice(offset, offset + MAX_COMMANDS_PER_REQ);
    const iArray = offset === 0 ? [0, clearLen, [0, 0, 0]] : [];
    for (const cmd of slice) {
      iArray.push(...cmd.tokens);
    }
    await wledFetchJson(host, '/json/state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        on: true,
        bri: clampedBri,
        transition: 0,
        seg: [{ id: targetSegId, on: true, bri: 255, fx: 0, i: iArray }],
      }),
    });
  }

  return { ok: true, count: normalizedEntries.length, protocol: 'http' };
}

/**
 * Restores a previously saved WLED state (exiting scan/DDP mode cleanly).
 */
export async function restoreState(host, savedState) {
  if (!savedState || typeof savedState !== 'object') {
    await wledFetchJson(host, '/json/state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ live: false, lor: 0, seg: [{ id: 0, frz: false }] }),
    });
    return { ok: true };
  }

  const payload = {
    on: savedState.on,
    bri: savedState.bri,
    transition: savedState.transition ?? 7,
    ledmap: savedState.ledmap ?? 0,
    live: false,
    lor: 0,
  };

  if (Array.isArray(savedState.seg)) {
    payload.seg = savedState.seg.map((s) => ({
      id: s.id,
      start: s.start,
      stop: s.stop,
      startY: s.startY,
      stopY: s.stopY,
      on: s.on,
      bri: s.bri,
      fx: s.fx,
      sx: s.sx,
      ix: s.ix,
      pal: s.pal,
      col: s.col,
      frz: Boolean(s.frz),
    }));
  }

  await wledFetchJson(host, '/json/state', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

  return { ok: true };
}
