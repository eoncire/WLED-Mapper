import { Bonjour } from 'bonjour-service';
import { getLanAddresses } from './certs.js';
import { probeWledInfo } from './wledClient.js';

const discoveredMap = new Map();
let bonjourInstance = null;
let wledBrowser = null;
let httpBrowser = null;

function isPrivateLanIp(ip) {
  return (
    /^192\.168\.\d+\.\d+$/.test(ip) ||
    /^10\.\d+\.\d+\.\d+$/.test(ip) ||
    /^172\.(1[6-9]|2\d|3[0-1])\.\d+\.\d+$/.test(ip)
  );
}

function extractIpv4(service) {
  if (Array.isArray(service.addresses)) {
    const v4 = service.addresses.find((a) => /^\d{1,3}(\.\d{1,3}){3}$/.test(a));
    if (v4) return v4;
  }
  if (service.referer?.address && /^\d{1,3}(\.\d{1,3}){3}$/.test(service.referer.address)) {
    return service.referer.address;
  }
  return service.host || null;
}

async function handleCandidate(host, source) {
  if (!host) return null;
  try {
    const info = await probeWledInfo(host, 1800);
    const key = info.mac || info.ip;
    const record = {
      ...info,
      source,
      lastSeen: new Date().toISOString(),
    };
    discoveredMap.set(key, record);
    return record;
  } catch {
    return null;
  }
}

/**
 * Starts continuous background mDNS browsing for _wled._tcp and WLED _http._tcp services.
 */
export function startBackgroundDiscovery() {
  if (bonjourInstance) return;
  try {
    bonjourInstance = new Bonjour();

    wledBrowser = bonjourInstance.find({ type: 'wled' }, (service) => {
      const host = extractIpv4(service);
      if (host) {
        handleCandidate(host, 'mdns').catch(() => {});
      }
    });

    httpBrowser = bonjourInstance.find({ type: 'http' }, (service) => {
      const name = String(service.name || '').toLowerCase();
      const hostName = String(service.host || '').toLowerCase();
      const txtStr = JSON.stringify(service.txt || {}).toLowerCase();
      if (name.includes('wled') || hostName.includes('wled') || txtStr.includes('wled')) {
        const host = extractIpv4(service);
        if (host) {
          handleCandidate(host, 'mdns-http').catch(() => {});
        }
      }
    });
  } catch (err) {
    console.warn('[Discovery] Background mDNS init warning:', err.message);
  }
}

export function stopBackgroundDiscovery() {
  try {
    wledBrowser?.stop();
    httpBrowser?.stop();
    bonjourInstance?.destroy();
  } catch {
    // ignore cleanup errors
  }
  wledBrowser = null;
  httpBrowser = null;
  bonjourInstance = null;
}

export function getCachedDiscoveredDevices() {
  return Array.from(discoveredMap.values()).sort((a, b) =>
    String(a.name || '').localeCompare(String(b.name || ''))
  );
}

/**
 * Runs an active discovery pass: short mDNS burst + optional /24 LAN subnet probe.
 */
export async function discoverWledDevices({ subnetScan = false } = {}) {
  const candidates = new Set();

  // Include previously seen devices so we refresh their status
  for (const dev of discoveredMap.values()) {
    if (dev.ip) candidates.add(dev.ip);
  }

  // Run an active mDNS browse window for 2 seconds
  let tempBonjour = null;
  try {
    tempBonjour = new Bonjour();
    const b1 = tempBonjour.find({ type: 'wled' }, (service) => {
      const host = extractIpv4(service);
      if (host) candidates.add(host);
    });
    const b2 = tempBonjour.find({ type: 'http' }, (service) => {
      const text = `${service.name || ''} ${service.host || ''} ${JSON.stringify(service.txt || {})}`.toLowerCase();
      if (text.includes('wled')) {
        const host = extractIpv4(service);
        if (host) candidates.add(host);
      }
    });

    await new Promise((r) => setTimeout(r, 2000));
    b1.stop();
    b2.stop();
  } catch {
    // mDNS unavailable on this interface; continue with subnet scan if requested
  } finally {
    try {
      tempBonjour?.destroy();
    } catch {
      // ignore
    }
  }

  // Probe all mDNS candidates in parallel
  await Promise.all(Array.from(candidates).map((ip) => handleCandidate(ip, 'mdns')));

  // Optional fast /24 LAN subnet sweep for routers that block mDNS multicast
  if (subnetScan) {
    const lanAddrs = getLanAddresses()
      .map((a) => a.address)
      .filter(isPrivateLanIp);

    const prefixes = Array.from(
      new Set(lanAddrs.map((ip) => ip.split('.').slice(0, 3).join('.')))
    );

    const ipsToProbe = [];
    for (const prefix of prefixes) {
      for (let last = 1; last <= 254; last += 1) {
        const ip = `${prefix}.${last}`;
        if (!lanAddrs.includes(ip)) {
          ipsToProbe.push(ip);
        }
      }
    }

    const CONCURRENCY = 45;
    let cursor = 0;

    async function worker() {
      while (cursor < ipsToProbe.length) {
        const ip = ipsToProbe[cursor];
        cursor += 1;
        try {
          const info = await probeWledInfo(ip, 650);
          const key = info.mac || info.ip;
          discoveredMap.set(key, {
            ...info,
            source: 'subnet',
            lastSeen: new Date().toISOString(),
          });
        } catch {
          // Not a WLED host or unreachable
        }
      }
    }

    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, ipsToProbe.length) }, () => worker()));
  }

  return getCachedDiscoveredDevices();
}
