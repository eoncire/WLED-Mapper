import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

import { computeBrightnessMap, detectLedInFrame } from '../public/js/detector.js';
import { buildWledLedMap, suggestGridDimensions } from '../public/js/mapper.js';
import { createApp } from '../server/index.js';

function makeRgbaFrame(width, height, bgLevel = 20, blobs = []) {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let val = bgLevel;
      for (const b of blobs) {
        const d2 = (x - b.x) ** 2 + (y - b.y) ** 2;
        val += b.amp * Math.exp(-d2 / (2 * b.sigma * b.sigma));
      }
      const clamped = Math.max(0, Math.min(255, Math.round(val)));
      const p = (y * width + x) * 4;
      rgba[p] = clamped;
      rgba[p + 1] = clamped;
      rgba[p + 2] = clamped;
      rgba[p + 3] = 255;
    }
  }
  return rgba;
}

describe('LED Differential Detector (detector.js)', () => {
  it('accurately detects a visible LED centroid within 0.5px', () => {
    const w = 160;
    const h = 120;
    const dark = computeBrightnessMap(makeRgbaFrame(w, h, 25), w, h);
    const lit = computeBrightnessMap(
      makeRgbaFrame(w, h, 25, [{ x: 92.4, y: 47.7, amp: 210, sigma: 2.2 }]),
      w,
      h
    );

    const res = detectLedInFrame(lit, dark, w, h, { threshold: 35 });
    assert.equal(res.found, true);
    assert.ok(Math.abs(res.pixelX - 92.4) < 0.6, `expected pixelX ~92.4, got ${res.pixelX}`);
    assert.ok(Math.abs(res.pixelY - 47.7) < 0.6, `expected pixelY ~47.7, got ${res.pixelY}`);
    assert.ok(res.peakDelta > 100);
  });

  it('marks an occluded / unlit LED as not found', () => {
    const w = 120;
    const h = 90;
    const dark = computeBrightnessMap(makeRgbaFrame(w, h, 30), w, h);
    const lit = computeBrightnessMap(makeRgbaFrame(w, h, 32), w, h);

    const res = detectLedInFrame(lit, dark, w, h, { threshold: 35 });
    assert.equal(res.found, false);
    assert.equal(res.x, null);
    assert.equal(res.y, null);
  });

  it('rejects a single isolated 1px hot-pixel noise spike', () => {
    const w = 100;
    const h = 100;
    const dark = computeBrightnessMap(makeRgbaFrame(w, h, 20), w, h);
    const litRgba = makeRgbaFrame(w, h, 20);
    // Inject a single 1px spike at (50, 50)
    const p = (50 * w + 50) * 4;
    litRgba[p] = 255;
    litRgba[p + 1] = 255;
    litRgba[p + 2] = 255;
    const lit = computeBrightnessMap(litRgba, w, h);

    const res = detectLedInFrame(lit, dark, w, h, { threshold: 35, minBlobPixels: 2 });
    assert.equal(res.found, false);
  });

  it('respects ROI crop box and ignores bright reflections outside ROI', () => {
    const w = 160;
    const h = 120;
    const dark = computeBrightnessMap(makeRgbaFrame(w, h, 20), w, h);
    // Bright window reflection at x=15, y=15; real LED at x=100, y=70
    const lit = computeBrightnessMap(
      makeRgbaFrame(w, h, 20, [
        { x: 15, y: 15, amp: 235, sigma: 3.0 },
        { x: 100, y: 70, amp: 140, sigma: 2.0 },
      ]),
      w,
      h
    );

    const res = detectLedInFrame(lit, dark, w, h, {
      threshold: 35,
      roi: { x: 0.3, y: 0.2, w: 0.65, h: 0.75 },
    });
    assert.equal(res.found, true);
    assert.ok(Math.abs(res.pixelX - 100) < 1.0);
    assert.ok(Math.abs(res.pixelY - 70) < 1.0);
  });
});

describe('2D Matrix Quantizer & WLED ledmap.json Builder (mapper.js)', () => {
  it('omits unfound LEDs, fills empty cells with -1, and preserves exact WLED format', () => {
    // Only LEDs 0, 2, 5, 9 are visible; LEDs 1, 3, 4, 6, 7, 8 are hidden on back of tree
    const visibleLeds = [
      { physicalIndex: 0, x: 0.5, y: 0.1 }, // top of tree
      { physicalIndex: 2, x: 0.35, y: 0.5 },
      { physicalIndex: 5, x: 0.65, y: 0.5 },
      { physicalIndex: 9, x: 0.2, y: 0.9 }, // bottom-left
    ];

    const built = buildWledLedMap(visibleLeds, {
      name: 'My Christmas Tree',
      width: 10,
      height: 12,
      frameAspect: 0.75,
      preserveAspect: true,
    });

    assert.equal(built.ledmap.n, 'My Christmas Tree');
    assert.equal(built.ledmap.width, 10);
    assert.equal(built.ledmap.height, 12);
    assert.equal(built.ledmap.map.length, 120);

    const present = built.ledmap.map.filter((v) => v !== -1).sort((a, b) => a - b);
    assert.deepEqual(present, [0, 2, 5, 9]);
    assert.equal(built.stats.mappedCount, 4);
    assert.equal(built.stats.emptyCells, 116);
    assert.equal(built.stats.overflowCount, 0);
  });

  it('resolves collisions to nearest free cell without losing any visible LED', () => {
    // 4 LEDs clustered at almost the exact same spot (all round to cell 4,4 on an 8x8 grid)
    const clustered = [
      { physicalIndex: 10, x: 0.55, y: 0.55 },
      { physicalIndex: 11, x: 0.551, y: 0.551 },
      { physicalIndex: 12, x: 0.552, y: 0.55 },
      { physicalIndex: 13, x: 0.549, y: 0.552 },
      { physicalIndex: 14, x: 0.0, y: 0.0 },
      { physicalIndex: 15, x: 1.0, y: 1.0 },
    ];

    const built = buildWledLedMap(clustered, { width: 8, height: 8, preserveAspect: false });
    const present = built.ledmap.map.filter((v) => v !== -1).sort((a, b) => a - b);
    assert.deepEqual(present, [10, 11, 12, 13, 14, 15]);
    assert.equal(built.stats.collisionCount, 3);
    assert.equal(built.stats.overflowCount, 0);
  });

  it('suggests taller grid for tall Christmas tree in vertical camera orientation', () => {
    const treeLeds = [];
    for (let i = 0; i < 60; i += 1) {
      const t = i / 59; // 0 = top, 1 = bottom
      const y = 0.05 + t * 0.9;
      const halfWidth = 0.04 + t * 0.25;
      const x = 0.5 + Math.sin(i * 1.1) * halfWidth;
      treeLeds.push({ physicalIndex: i, x, y });
    }
    const dims = suggestGridDimensions(treeLeds, { frameAspect: 9 / 16 });
    assert.ok(dims.height > dims.width, `Expected height > width for tree, got ${dims.width}x${dims.height}`);
    assert.ok(dims.width * dims.height >= treeLeds.length);
  });

  it('supports flipX and flipY transformations', () => {
    const leds = [
      { physicalIndex: 0, x: 0.0, y: 0.0 },
      { physicalIndex: 1, x: 1.0, y: 1.0 },
    ];
    const normal = buildWledLedMap(leds, { width: 5, height: 5, preserveAspect: false, flipX: false, flipY: false });
    const flipped = buildWledLedMap(leds, { width: 5, height: 5, preserveAspect: false, flipX: true, flipY: true });

    assert.equal(normal.ledmap.map[0], 0);
    assert.equal(normal.ledmap.map[24], 1);
    assert.equal(flipped.ledmap.map[24], 0);
    assert.equal(flipped.ledmap.map[0], 1);
  });
});

describe('Express Backend & WLED Proxy Integration (server/index.js)', () => {
  let mockWledServer;
  let mockWledPort;
  let appServer;
  let appPort;
  const MOCK_MAC = 'testmockaabbcc';
  const receivedStatePosts = [];
  const received2dPosts = [];
  const receivedCfgPosts = [];
  const deletedPaths = [];
  const mockFs = new Map();
  let mockMatrix = null;

  before(async () => {
    mockFs.set('/ledmap.json', JSON.stringify({ n: 'Old Map', width: 2, height: 2, map: [0, 1, 2, 3] }));

    // 1. Start realistic mock WLED 0.15.1 controller HTTP server
    mockWledServer = http.createServer((req, res) => {
      if (req.method === 'GET' && req.url === '/json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          state: {
            on: true,
            bri: 180,
            transition: 7,
            mainseg: 0,
            ledmap: 0,
            seg: [
              { id: 0, n: 'Tree Main', start: 0, stop: 150, len: 150, on: true, sel: true, bri: 255, fx: 2, col: [[255, 160, 0]] },
              { id: 1, n: 'Star Topper', start: 150, stop: 170, len: 20, on: true, sel: false, bri: 255, fx: 0, col: [[255, 255, 255]] },
            ],
          },
          info: {
            ver: '0.15.1',
            name: 'Mock Christmas Tree',
            ip: '127.0.0.1',
            mac: MOCK_MAC,
            arch: 'esp32',
            leds: {
              count: 170,
              ...(mockMatrix ? { matrix: mockMatrix } : {}),
            },
          },
        }));
        return;
      }

      if (req.method === 'GET' && req.url === '/json/cfg') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          nw: { ins: [{ ssid: 'HomeWiFi', pskl: 12 }] },
          hw: { led: { total: 170, maxpwr: 2500 } },
          light: { 'scale-bri': 100 },
          def: { ps: 1 },
        }));
        return;
      }

      if (req.method === 'POST' && req.url === '/json/cfg') {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
          receivedCfgPosts.push(JSON.parse(body));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true }));
        });
        return;
      }

      if (req.method === 'GET' && req.url === '/presets.json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ '0': {}, '1': { n: 'Warm White' } }));
        return;
      }

      if (req.method === 'GET' && req.url === '/edit?list=/') {
        const list = [{ type: 'file', name: '/cfg.json' }, { type: 'file', name: '/presets.json' }];
        for (const name of mockFs.keys()) {
          list.push({ type: 'file', name });
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(list));
        return;
      }

      if (req.method === 'GET' && mockFs.has(req.url)) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(mockFs.get(req.url));
        return;
      }

      if (req.method === 'POST' && req.url === '/json/state') {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
          receivedStatePosts.push(JSON.parse(body));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true }));
        });
        return;
      }

      if (req.method === 'POST' && req.url === '/settings/2D') {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
          const parsed = Object.fromEntries(new URLSearchParams(body));
          received2dPosts.push(parsed);
          if (parsed.SOMP === '1') {
            mockMatrix = { w: Number(parsed.P0W), h: Number(parsed.P0H) };
          } else {
            mockMatrix = null;
          }
          res.writeHead(200, { 'Content-Type': 'text/plain' });
          res.end('Saved!');
        });
        return;
      }

      if (req.method === 'POST' && (req.url === '/upload' || req.url === '/edit')) {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
          const fnMatch = body.match(/filename="([^"]+)"/);
          const filePath = fnMatch ? (fnMatch[1].startsWith('/') ? fnMatch[1] : `/${fnMatch[1]}`) : '/ledmap.json';
          const parts = body.split('\r\n\r\n');
          const content = parts.length > 1 ? parts[1].split('\r\n--')[0] : '';
          mockFs.set(filePath, content);
          res.writeHead(200, { 'Content-Type': 'text/plain' });
          res.end('File Uploaded!');
        });
        return;
      }

      if (req.method === 'DELETE' && req.url.startsWith('/edit')) {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
          const match = body.match(/name="path"\r\n\r\n([^\r\n]+)/);
          const target = match ? match[1] : new URL(req.url, 'http://localhost').searchParams.get('path');
          if (target) {
            deletedPaths.push(target);
            mockFs.delete(target);
          }
          res.writeHead(200, { 'Content-Type': 'text/plain' });
          res.end('OK');
        });
        return;
      }

      res.writeHead(404);
      res.end('Not found');
    });

    await new Promise((resolve) => mockWledServer.listen(0, '127.0.0.1', resolve));
    mockWledPort = mockWledServer.address().port;

    // 2. Start WLED Mapper Express server
    const app = createApp();
    appServer = http.createServer(app);
    await new Promise((resolve) => appServer.listen(0, '127.0.0.1', resolve));
    appPort = appServer.address().port;
  });

  after(async () => {
    await new Promise((resolve) => appServer.close(resolve));
    await new Promise((resolve) => mockWledServer.close(resolve));
    // Clean up temporary test backups folder
    fs.rmSync(path.resolve(process.cwd(), 'data', 'backups', MOCK_MAC), { recursive: true, force: true });
  });

  it('queries live WLED status, segment counts, and existing ledmaps', async () => {
    const res = await fetch(`http://127.0.0.1:${appPort}/api/wled/status?host=127.0.0.1:${mockWledPort}`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.name, 'Mock Christmas Tree');
    assert.equal(data.ledCount, 170);
    assert.equal(data.segments.length, 2);
    assert.equal(data.activeSegmentId, 0);
    assert.equal(data.segments[0].len, 150);
    assert.deepEqual(data.existingLedMaps, ['ledmap.json']);
  });

  it('illuminates a single LED cleanly and compacts consecutive unfound LEDs into ranges', async () => {
    receivedStatePosts.length = 0;

    const r1 = await fetch(`http://127.0.0.1:${appPort}/api/wled/illuminate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        host: `127.0.0.1:${mockWledPort}`,
        protocol: 'http',
        segmentId: 0,
        segLen: 150,
        totalLeds: 170,
        brightness: 220,
        leds: [{ relIdx: 42, physicalIndex: 42, color: [255, 255, 255] }],
      }),
    });
    assert.equal(r1.status, 200);
    assert.deepEqual(receivedStatePosts[0].seg[0].i, [0, 150, [0, 0, 0], 42, [255, 255, 255]]);

    const r2 = await fetch(`http://127.0.0.1:${appPort}/api/wled/illuminate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        host: `127.0.0.1:${mockWledPort}`,
        protocol: 'http',
        segmentId: 0,
        segLen: 150,
        totalLeds: 170,
        brightness: 220,
        leds: [
          { relIdx: 10, physicalIndex: 10, color: [255, 35, 35] },
          { relIdx: 11, physicalIndex: 11, color: [255, 35, 35] },
          { relIdx: 12, physicalIndex: 12, color: [255, 35, 35] },
          { relIdx: 25, physicalIndex: 25, color: [255, 35, 35] },
        ],
      }),
    });
    assert.equal(r2.status, 200);
    assert.deepEqual(receivedStatePosts[1].seg[0].i, [
      0, 150, [0, 0, 0],
      10, 13, [255, 35, 35],
      25, [255, 35, 35],
    ]);
  });

  it('auto-backups, uploads ledmap to /upload, configures 2D Matrix via /settings/2D, and verifies file', async () => {
    receivedStatePosts.length = 0;
    received2dPosts.length = 0;
    const ledmap = { n: 'Test Tree', width: 9, height: 22, map: [0, -1, 2, 5] };

    const res = await fetch(`http://127.0.0.1:${appPort}/api/wled/upload-map`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        host: `127.0.0.1:${mockWledPort}`,
        filename: 'ledmap2.json',
        ledmap,
        configure2d: true,
        activate: true,
        reboot: false,
        autoBackup: true,
      }),
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.equal(data.filename, 'ledmap2.json');
    assert.equal(data.endpoint, '/upload');
    assert.equal(data.verified, true);
    assert.equal(data.matrixConfigured, true);
    assert.equal(data.activatedSlot, 2);
    assert.ok(data.originalBackup, 'Expected automatic Original Pre-Map backup to be created');
    assert.equal(data.originalBackup.isOriginal, true);

    assert.equal(mockFs.get('/ledmap2.json'), JSON.stringify(ledmap));
    assert.equal(received2dPosts[0].SOMP, '1');
    assert.equal(received2dPosts[0].P0W, '9');
    assert.equal(received2dPosts[0].P0H, '22');
  });

  it('resets WLED back to normal 1D strip and deletes all ledmap*.json files', async () => {
    deletedPaths.length = 0;
    received2dPosts.length = 0;

    const res = await fetch(`http://127.0.0.1:${appPort}/api/wled/reset-1d`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        host: `127.0.0.1:${mockWledPort}`,
        deleteAllLedMaps: true,
        reboot: false,
      }),
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.ok(data.deletedMaps.includes('ledmap.json'));
    assert.ok(data.deletedMaps.includes('ledmap2.json'));
    assert.deepEqual(data.remainingMaps, []);
    assert.equal(received2dPosts[0].SOMP, '0');
    assert.equal(mockMatrix, null);
  });

  it('reverts WLED from saved Original backup without touching Wi-Fi credentials', async () => {
    receivedCfgPosts.length = 0;
    const listRes = await fetch(`http://127.0.0.1:${appPort}/api/backups?deviceId=${MOCK_MAC}`);
    const { backups } = await listRes.json();
    const orig = backups.find((b) => b.isOriginal);
    assert.ok(orig, 'Original backup should exist');

    // Add a temporary extra ledmap that was NOT in the original backup
    mockFs.set('/ledmap5.json', '{"map":[0,1]}');

    const res = await fetch(`http://127.0.0.1:${appPort}/api/wled/restore-backup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        host: `127.0.0.1:${mockWledPort}`,
        deviceId: MOCK_MAC,
        backupId: orig.id,
        restorePresets: false,
      }),
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.ok(data.deletedMaps.includes('ledmap5.json'));
    assert.ok(data.restoredMaps.includes('ledmap.json'));
    assert.equal(mockFs.has('/ledmap5.json'), false);
    assert.equal(mockFs.has('/ledmap.json'), true);

    // Crucial safety check: Wi-Fi network config (nw/ap/wifi) MUST NEVER be overwritten
    assert.ok(receivedCfgPosts.length > 0);
    assert.equal(receivedCfgPosts[0].nw, undefined);
    assert.equal(receivedCfgPosts[0].wifi, undefined);
    assert.equal(receivedCfgPosts[0].ap, undefined);
  });

  it('relays remote phone camera frames, desktop commands, and live scan progress over SSE', async () => {
    const camId = 'phone-cam-1';
    const ctrlId = 'desktop-ctrl-1';

    function openSse(url) {
      const events = [];
      let reqRef;
      const ready = new Promise((resolve) => {
        reqRef = http.get(url, (res) => {
          let buf = '';
          res.on('data', (chunk) => {
            buf += chunk.toString('utf8');
            const blocks = buf.split('\n\n');
            buf = blocks.pop();
            for (const block of blocks) {
              const evMatch = block.match(/^event:\s*(.+)$/m);
              const dataMatch = block.match(/^data:\s*(.+)$/m);
              if (evMatch && dataMatch) {
                events.push({ event: evMatch[1].trim(), data: JSON.parse(dataMatch[1]) });
              }
            }
          });
          resolve();
        });
      });
      return {
        ready,
        events,
        close: () => reqRef.destroy(),
      };
    }

    const camSse = openSse(`http://127.0.0.1:${appPort}/api/remote/events?role=camera&clientId=${camId}`);
    const ctrlSse = openSse(`http://127.0.0.1:${appPort}/api/remote/events?role=controller&clientId=${ctrlId}`);
    await Promise.all([camSse.ready, ctrlSse.ready]);

    try {
      // 1. Phone registers camera
      const regRes = await fetch(`http://127.0.0.1:${appPort}/api/remote/camera/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clientId: camId, label: 'iPhone Camera', width: 720, height: 1280, frameAspect: 720 / 1280 }),
      });
      assert.equal(regRes.status, 200);

      // 2. Phone pushes JPEG preview frame
      const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 0xff, 0xd9]);
      const framePost = await fetch(`http://127.0.0.1:${appPort}/api/remote/camera/${camId}/frame?w=360&h=640`, {
        method: 'POST',
        headers: { 'Content-Type': 'image/jpeg' },
        body: fakeJpeg,
      });
      assert.equal(framePost.status, 200);

      // Verify desktop can fetch latest frame bytes
      const frameGet = await fetch(`http://127.0.0.1:${appPort}/api/remote/camera/${camId}/frame`);
      assert.equal(frameGet.status, 200);
      const gotBuf = Buffer.from(await frameGet.arrayBuffer());
      assert.deepEqual(gotBuf, fakeJpeg);

      // 3. Desktop sends start-scan command to phone
      const cmdRes = await fetch(`http://127.0.0.1:${appPort}/api/remote/command`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cameraId: camId, type: 'start-scan', payload: { host: '192.168.0.210' } }),
      });
      assert.equal(cmdRes.status, 200);

      // 4. Phone relays scan-progress event back to desktop
      const evRes = await fetch(`http://127.0.0.1:${appPort}/api/remote/camera-event`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cameraId: camId, eventType: 'scan-progress', payload: { doneCount: 12, totalCount: 114, foundCount: 10 } }),
      });
      assert.equal(evRes.status, 200);

      await new Promise((r) => setTimeout(r, 80));

      assert.ok(camSse.events.some((e) => e.event === 'command' && e.data.type === 'start-scan'));
      assert.ok(ctrlSse.events.some((e) => e.event === 'cameras' && e.data.cameras.some((c) => c.id === camId)));
      assert.ok(ctrlSse.events.some((e) => e.event === 'camera-frame' && e.data.cameraId === camId));
      assert.ok(ctrlSse.events.some((e) => e.event === 'scan-progress' && e.data.doneCount === 12));
    } finally {
      camSse.close();
      ctrlSse.close();
    }
  });
});
