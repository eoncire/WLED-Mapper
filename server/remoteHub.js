/**
 * Lightweight in-memory hub for Remote Camera & Desktop Control over LAN.
 * Uses Server-Sent Events (SSE) + binary JPEG frame relay with zero external dependencies.
 */

export class RemoteHub {
  constructor() {
    /** @type {Map<string, { id: string, label: string, width: number, height: number, frameAspect: number, busy: boolean, registeredAt: number, lastSeen: number, frameBuf: Buffer|null, frameSeq: number }>} */
    this.cameras = new Map();

    /** @type {Map<string, import('express').Response>} */
    this.cameraStreams = new Map();

    /** @type {Set<{ id: string, res: import('express').Response }>} */
    this.controllerStreams = new Set();

    // Periodic keep-alive & stale camera cleanup
    this._pingTimer = setInterval(() => {
      this._sendKeepAlives();
      this._pruneStaleCameras();
    }, 15000);
    this._pingTimer.unref?.();
  }

  _writeSse(res, eventName, data) {
    try {
      res.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch {
      // Connection already closed
    }
  }

  _sendKeepAlives() {
    for (const res of this.cameraStreams.values()) {
      try { res.write(': ping\n\n'); } catch { /* ignore */ }
    }
    for (const c of this.controllerStreams) {
      try { c.res.write(': ping\n\n'); } catch { /* ignore */ }
    }
  }

  _pruneStaleCameras() {
    const now = Date.now();
    let changed = false;
    for (const [id, cam] of this.cameras.entries()) {
      const hasStream = this.cameraStreams.has(id);
      if (!hasStream && now - cam.lastSeen > 20000) {
        this.cameras.delete(id);
        changed = true;
      }
    }
    if (changed) {
      this.broadcastCameras();
    }
  }

  getCameraList() {
    return Array.from(this.cameras.values()).map((c) => ({
      id: c.id,
      label: c.label,
      width: c.width,
      height: c.height,
      frameAspect: c.frameAspect,
      busy: c.busy,
      frameSeq: c.frameSeq,
      registeredAt: c.registeredAt,
    }));
  }

  broadcastToControllers(eventName, payload) {
    for (const c of this.controllerStreams) {
      this._writeSse(c.res, eventName, payload);
    }
  }

  broadcastCameras() {
    this.broadcastToControllers('cameras', { cameras: this.getCameraList() });
  }

  /**
   * Registers an Express SSE connection for either role="camera" or role="controller".
   */
  attachSse(req, res, { role, clientId }) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(': connected\n\n');

    if (role === 'camera') {
      this.cameraStreams.set(clientId, res);
      this._writeSse(res, 'connected', { role: 'camera', clientId, watchers: this.controllerStreams.size });

      req.on('close', () => {
        if (this.cameraStreams.get(clientId) === res) {
          this.cameraStreams.delete(clientId);
        }
        if (this.cameras.has(clientId)) {
          this.cameras.delete(clientId);
          this.broadcastCameras();
          this.broadcastToControllers('camera-disconnected', { cameraId: clientId });
        }
      });
      return;
    }

    // Default: controller stream
    const entry = { id: clientId || `ctrl_${Date.now()}`, res };
    this.controllerStreams.add(entry);
    this._writeSse(res, 'cameras', { cameras: this.getCameraList() });
    this._notifyWatchersCount();

    req.on('close', () => {
      this.controllerStreams.delete(entry);
      this._notifyWatchersCount();
    });
  }

  _notifyWatchersCount() {
    const watchers = this.controllerStreams.size;
    for (const res of this.cameraStreams.values()) {
      this._writeSse(res, 'watchers', { watchers });
    }
  }

  registerCamera({ clientId, label, width, height, frameAspect }) {
    if (!clientId) throw new Error('clientId is required');
    const existing = this.cameras.get(clientId);
    const cam = {
      id: clientId,
      label: String(label || 'Remote Camera').slice(0, 60),
      width: Number(width) || 640,
      height: Number(height) || 480,
      frameAspect: Number(frameAspect) || ((Number(width) || 640) / (Number(height) || 480)),
      busy: existing?.busy || false,
      registeredAt: existing?.registeredAt || Date.now(),
      lastSeen: Date.now(),
      frameBuf: existing?.frameBuf || null,
      frameSeq: existing?.frameSeq || 0,
    };
    this.cameras.set(clientId, cam);
    this.broadcastCameras();
    return {
      camera: this.getCameraList().find((c) => c.id === clientId),
      watchers: this.controllerStreams.size,
    };
  }

  unregisterCamera(clientId) {
    if (this.cameras.delete(clientId)) {
      this.broadcastCameras();
      this.broadcastToControllers('camera-disconnected', { cameraId: clientId });
    }
    return { ok: true };
  }

  updateFrame(clientId, jpegBuffer, { width, height } = {}) {
    const cam = this.cameras.get(clientId);
    if (!cam) return { ok: false, watchers: this.controllerStreams.size };
    cam.frameBuf = jpegBuffer;
    cam.frameSeq += 1;
    cam.lastSeen = Date.now();
    if (width) cam.width = Number(width);
    if (height) cam.height = Number(height);
    if (cam.width && cam.height) {
      cam.frameAspect = cam.width / cam.height;
    }

    this.broadcastToControllers('camera-frame', {
      cameraId: clientId,
      seq: cam.frameSeq,
      width: cam.width,
      height: cam.height,
      frameAspect: cam.frameAspect,
    });
    return { ok: true, seq: cam.frameSeq, watchers: this.controllerStreams.size };
  }

  getLatestFrame(clientId) {
    const cam = this.cameras.get(clientId);
    return cam?.frameBuf || null;
  }

  /**
   * Sends a remote command from a Desktop controller to a connected Phone camera.
   */
  sendCommandToCamera(cameraId, command) {
    const cam = this.cameras.get(cameraId);
    const stream = this.cameraStreams.get(cameraId);
    if (!cam || !stream) {
      throw new Error('Remote camera is not connected');
    }
    cam.lastSeen = Date.now();
    this._writeSse(stream, 'command', command);
    return { ok: true };
  }

  /**
   * Relays live scan telemetry / calibration results / scan completion from Phone camera -> Desktop controllers.
   */
  relayCameraEvent(cameraId, eventType, payload) {
    const cam = this.cameras.get(cameraId);
    if (cam) {
      cam.lastSeen = Date.now();
      if (eventType === 'scan-status' && typeof payload?.isScanning === 'boolean') {
        cam.busy = payload.isScanning;
        this.broadcastCameras();
      }
    }
    this.broadcastToControllers(eventType, { cameraId, ...payload });
    return { ok: true };
  }

  close() {
    clearInterval(this._pingTimer);
  }
}
