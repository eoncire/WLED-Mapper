import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import selfsigned from 'selfsigned';

const CERTS_DIR = path.resolve(process.cwd(), '.certs');
const KEY_PATH = path.join(CERTS_DIR, 'server.key');
const CERT_PATH = path.join(CERTS_DIR, 'server.crt');
const META_PATH = path.join(CERTS_DIR, 'meta.json');

/**
 * Returns all non-internal IPv4 addresses on this host (for phone access over LAN Wi-Fi).
 */
export function getLanAddresses() {
  const interfaces = os.networkInterfaces();
  const addresses = [];
  for (const [name, ifaceList] of Object.entries(interfaces)) {
    if (!ifaceList) continue;
    for (const iface of ifaceList) {
      if (iface.family === 'IPv4' && !iface.internal) {
        addresses.push({ name, address: iface.address });
      }
    }
  }
  return addresses;
}

/**
 * Loads or generates a self-signed TLS certificate that covers localhost, 127.0.0.1,
 * and all active LAN IPv4 addresses so mobile browsers allow camera access over HTTPS.
 */
export async function getTlsCredentials() {
  const lanIps = getLanAddresses().map((a) => a.address).sort();
  const fingerprint = JSON.stringify(lanIps);

  if (fs.existsSync(KEY_PATH) && fs.existsSync(CERT_PATH) && fs.existsSync(META_PATH)) {
    try {
      const meta = JSON.parse(fs.readFileSync(META_PATH, 'utf8'));
      const ageDays = (Date.now() - (meta.createdAt || 0)) / (1000 * 60 * 60 * 24);
      if (meta.fingerprint === fingerprint && ageDays < 300) {
        return {
          key: fs.readFileSync(KEY_PATH, 'utf8'),
          cert: fs.readFileSync(CERT_PATH, 'utf8'),
        };
      }
    } catch {
      // Fall through to regenerate certificate
    }
  }

  fs.mkdirSync(CERTS_DIR, { recursive: true });

  const altNames = [
    { type: 2, value: 'localhost' },
    { type: 7, ip: '127.0.0.1' },
    ...lanIps.map((ip) => ({ type: 7, ip })),
  ];

  const attrs = [{ name: 'commonName', value: 'WLED Mapper Local' }];
  const pems = await selfsigned.generate(attrs, {
    keySize: 2048,
    days: 365,
    algorithm: 'sha256',
    extensions: [
      {
        name: 'basicConstraints',
        cA: false,
      },
      {
        name: 'keyUsage',
        digitalSignature: true,
        keyEncipherment: true,
      },
      {
        name: 'extKeyUsage',
        serverAuth: true,
      },
      {
        name: 'subjectAltName',
        altNames,
      },
    ],
  });

  fs.writeFileSync(KEY_PATH, pems.private, 'utf8');
  fs.writeFileSync(CERT_PATH, pems.cert, 'utf8');
  fs.writeFileSync(META_PATH, JSON.stringify({ fingerprint, createdAt: Date.now() }, null, 2), 'utf8');

  return {
    key: pems.private,
    cert: pems.cert,
  };
}
