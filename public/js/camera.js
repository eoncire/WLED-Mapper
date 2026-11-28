import { averageBrightnessMaps, computeBrightnessMap } from './detector.js';

/**
 * Manages camera stream, device switching, downscaled analysis frames,
 * optional exposure lock, snapshot capture, and screen wake lock.
 */
export class CameraManager {
  constructor(videoElement) {
    this.video = videoElement;
    this.stream = null;
    this.devices = [];
    this.activeDeviceId = null;
    this.workCanvas = document.createElement('canvas');
    this.workCtx = this.workCanvas.getContext('2d', { willReadFrequently: true });
    this.previewCanvas = document.createElement('canvas');
    this.previewCtx = this.previewCanvas.getContext('2d');
    this.analysisWidth = 0;
    this.analysisHeight = 0;
    this.maxAnalysisDim = 640;
    this.wakeLock = null;
  }

  get isRunning() {
    return Boolean(this.stream && this.stream.active && this.video.videoWidth > 0);
  }

  get frameAspect() {
    if (this.video.videoWidth && this.video.videoHeight) {
      return this.video.videoWidth / this.video.videoHeight;
    }
    if (this.analysisWidth && this.analysisHeight) {
      return this.analysisWidth / this.analysisHeight;
    }
    return 16 / 9;
  }

  async listDevices() {
    if (!navigator.mediaDevices?.enumerateDevices) return [];
    const all = await navigator.mediaDevices.enumerateDevices();
    this.devices = all.filter((d) => d.kind === 'videoinput');
    return this.devices;
  }

  async start(deviceId = null) {
    if (!navigator.mediaDevices?.getUserMedia) {
      const insecureHint = !window.isSecureContext
        ? ' Camera access on a phone requires HTTPS. Open the https://<LAN-IP>:3443 URL shown in Server Info.'
        : '';
      throw new Error(`Camera API is unavailable in this browser.${insecureHint}`);
    }

    this.stop();

    const videoConstraints = deviceId
      ? { deviceId: { exact: deviceId }, width: { ideal: 1280 }, height: { ideal: 720 } }
      : { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } };

    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: videoConstraints, audio: false });
    } catch (err) {
      // Fallback to basic video constraints if ideal/exact failed
      stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
    }

    this.stream = stream;
    this.video.srcObject = stream;
    this.video.muted = true;
    this.video.playsInline = true;

    await new Promise((resolve, reject) => {
      const onLoaded = () => {
        this.video.removeEventListener('loadedmetadata', onLoaded);
        resolve();
      };
      const onError = (e) => {
        this.video.removeEventListener('error', onError);
        reject(new Error('Failed to start video element'));
      };
      if (this.video.readyState >= 1) {
        resolve();
      } else {
        this.video.addEventListener('loadedmetadata', onLoaded, { once: true });
        this.video.addEventListener('error', onError, { once: true });
      }
    });

    await this.video.play();

    const track = stream.getVideoTracks()[0];
    this.activeDeviceId = track?.getSettings?.().deviceId || deviceId || null;

    this._syncAnalysisDimensions();
    await this.listDevices();

    return {
      width: this.video.videoWidth,
      height: this.video.videoHeight,
      analysisWidth: this.analysisWidth,
      analysisHeight: this.analysisHeight,
      deviceId: this.activeDeviceId,
      devices: this.devices,
    };
  }

  _syncAnalysisDimensions() {
    const vw = this.video.videoWidth || 640;
    const vh = this.video.videoHeight || 480;
    const scale = Math.min(1, this.maxAnalysisDim / Math.max(vw, vh));
    this.analysisWidth = Math.max(64, Math.round(vw * scale));
    this.analysisHeight = Math.max(64, Math.round(vh * scale));
    this.workCanvas.width = this.analysisWidth;
    this.workCanvas.height = this.analysisHeight;
  }

  /**
   * Attempts to lock camera focus/exposure/white-balance where supported (e.g. Android Chrome).
   * Silently skips unsupported properties on iOS Safari / basic webcams.
   */
  async tryLockCameraSettings(lock = true) {
    const track = this.stream?.getVideoTracks?.()[0];
    if (!track || typeof track.getCapabilities !== 'function' || typeof track.applyConstraints !== 'function') {
      return { supported: false, applied: [] };
    }
    try {
      const caps = track.getCapabilities();
      const advanced = {};
      const applied = [];

      if (Array.isArray(caps.exposureMode) && caps.exposureMode.includes(lock ? 'manual' : 'continuous')) {
        advanced.exposureMode = lock ? 'manual' : 'continuous';
        applied.push('exposureMode');
      }
      if (Array.isArray(caps.focusMode) && caps.focusMode.includes(lock ? 'manual' : 'continuous')) {
        advanced.focusMode = lock ? 'manual' : 'continuous';
        applied.push('focusMode');
      }
      if (Array.isArray(caps.whiteBalanceMode) && caps.whiteBalanceMode.includes(lock ? 'manual' : 'continuous')) {
        advanced.whiteBalanceMode = lock ? 'manual' : 'continuous';
        applied.push('whiteBalanceMode');
      }

      if (applied.length > 0) {
        await track.applyConstraints({ advanced: [advanced] });
      }
      return { supported: applied.length > 0, applied };
    } catch {
      return { supported: false, applied: [] };
    }
  }

  /**
   * Captures a single downscaled brightness Float32Array from the live camera.
   */
  captureBrightnessFrame() {
    if (!this.isRunning) {
      throw new Error('Camera is not running');
    }
    if (this.analysisWidth === 0 || this.analysisHeight === 0) {
      this._syncAnalysisDimensions();
    }
    this.workCtx.drawImage(this.video, 0, 0, this.analysisWidth, this.analysisHeight);
    const imgData = this.workCtx.getImageData(0, 0, this.analysisWidth, this.analysisHeight);
    return {
      map: computeBrightnessMap(imgData.data, this.analysisWidth, this.analysisHeight),
      width: this.analysisWidth,
      height: this.analysisHeight,
    };
  }

  /**
   * Captures N consecutive frames spaced by a short delay and averages them for clean noise reduction.
   */
  async captureAveragedBrightnessFrame(frameCount = 3, spacingMs = 35) {
    const maps = [];
    let width = 0;
    let height = 0;
    for (let i = 0; i < frameCount; i += 1) {
      const frame = this.captureBrightnessFrame();
      maps.push(frame.map);
      width = frame.width;
      height = frame.height;
      if (i < frameCount - 1) {
        await new Promise((r) => setTimeout(r, spacingMs));
      }
    }
    return {
      map: averageBrightnessMaps(maps),
      width,
      height,
    };
  }

  /**
   * Captures a JPEG data URL snapshot of the current camera scene for post-scan review.
   */
  captureSnapshotDataUrl(quality = 0.78) {
    if (!this.isRunning) return null;
    this._syncAnalysisDimensions();
    this.workCtx.drawImage(this.video, 0, 0, this.analysisWidth, this.analysisHeight);
    return this.workCanvas.toDataURL('image/jpeg', quality);
  }

  /**
   * Captures a lightweight JPEG Blob for streaming to a remote desktop controller over Wi-Fi.
   */
  capturePreviewJpegBlob(maxDim = 520, quality = 0.58) {
    if (!this.isRunning) return Promise.resolve(null);
    const vw = this.video.videoWidth || 640;
    const vh = this.video.videoHeight || 480;
    const scale = Math.min(1, maxDim / Math.max(vw, vh));
    const pw = Math.max(64, Math.round(vw * scale));
    const ph = Math.max(64, Math.round(vh * scale));
    if (this.previewCanvas.width !== pw || this.previewCanvas.height !== ph) {
      this.previewCanvas.width = pw;
      this.previewCanvas.height = ph;
    }
    this.previewCtx.drawImage(this.video, 0, 0, pw, ph);
    return new Promise((resolve) => {
      this.previewCanvas.toBlob(
        (blob) => resolve(blob ? { blob, width: pw, height: ph } : null),
        'image/jpeg',
        quality
      );
    });
  }

  async acquireWakeLock() {
    try {
      if ('wakeLock' in navigator && !this.wakeLock) {
        this.wakeLock = await navigator.wakeLock.request('screen');
        this.wakeLock.addEventListener('release', () => {
          this.wakeLock = null;
        });
      }
    } catch {
      // Ignore wake lock rejection
    }
  }

  async releaseWakeLock() {
    try {
      await this.wakeLock?.release();
    } catch {
      // Ignore
    }
    this.wakeLock = null;
  }

  stop() {
    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        track.stop();
      }
      this.stream = null;
    }
    if (this.video) {
      this.video.srcObject = null;
    }
    this.releaseWakeLock();
  }
}
