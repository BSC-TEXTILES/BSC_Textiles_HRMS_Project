/**
 * Builds a zero-dependency, pre-configured Windows Edge Connector ZIP package
 * so showroom administrators can install & auto-run the eSSL LAN bridge on
 * a showroom Windows PC in one click.
 */
import JSZip from 'jszip';

export interface ConnectorPackageOptions {
  cloudApiUrl: string;
  connectorKey: string;
  locationCode: string;
}

function buildConnectorScript(): string {
  return `// BSC Textiles HRMS — Standalone Windows eSSL Edge Connector (zero external dependencies)
import * as http from 'node:http';
import * as net from 'node:net';
import * as fs from 'node:fs';
import * as path from 'node:path';

function loadEnv() {
  try {
    const envPath = path.resolve(process.cwd(), '.env');
    if (!fs.existsSync(envPath)) return;
    for (const rawLine of fs.readFileSync(envPath, 'utf8').split(/\\r?\\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq === -1) continue;
      const k = line.slice(0, eq).trim();
      let v = line.slice(eq + 1).trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
        v = v.slice(1, -1);
      }
      if (!process.env[k]) process.env[k] = v;
    }
  } catch {}
}
loadEnv();

const CLOUD_API_URL = (process.env.CLOUD_API_URL || 'http://localhost:4000/api').replace(/\\/+$/, '');
const CONNECTOR_KEY = process.env.BIOMETRIC_CONNECTOR_KEY || '';
const LOCATION_CODE = (process.env.CONNECTOR_LOCATION_CODE || '').toUpperCase();
const HEALTH_PORT = Number(process.env.CONNECTOR_HEALTH_PORT) || 4371;
const POLL_MS = Number(process.env.CONNECTOR_POLL_INTERVAL) || 2500;
const QUEUE_FILE = path.resolve(process.cwd(), 'offline-punch-queue.json');

let devices = [];
let totalPulled = 0;
let totalForwarded = 0;
let totalUsersSynced = 0;
let lastPollAt = null;
let lastUploadAt = null;
let lastRegistryError = null;
const lastWatermark = new Map();
const lastUserSyncAt = new Map();
const USER_SYNC_MS = 5 * 60 * 1000;

function log(msg, extra = {}) {
  const parts = Object.entries(extra).map(([k, v]) => \`\${k}=\${typeof v === 'object' ? JSON.stringify(v) : v}\`);
  console.log(\`[\${new Date().toISOString()}] [bsc-connector] \${msg}\${parts.length ? ' ' + parts.join(' ') : ''}\`);
}

function loadQueue() {
  try {
    if (fs.existsSync(QUEUE_FILE)) {
      const data = JSON.parse(fs.readFileSync(QUEUE_FILE, 'utf8'));
      return Array.isArray(data) ? data : [];
    }
  } catch {}
  return [];
}

function saveQueue(q) {
  try {
    fs.writeFileSync(QUEUE_FILE, JSON.stringify(q.slice(-20000)), 'utf8');
  } catch {}
}

async function apiFetch(pathname, init = {}) {
  return fetch(\`\${CLOUD_API_URL}\${pathname}\`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      'x-connector-key': CONNECTOR_KEY,
      ...(CONNECTOR_KEY ? { Authorization: \`Bearer \${CONNECTOR_KEY}\` } : {}),
      ...(init.headers || {}),
    },
  });
}

// ── Minimal ZK TCP Protocol Client (eSSL MB160 / ZKTeco) ──────────────────────
const CMD_CONNECT = 1000;
const CMD_EXIT = 1001;
const CMD_AUTH = 1102;
const CMD_ACK_OK = 2000;
const CMD_ACK_UNAUTH = 2005;
const CMD_PREPARE_DATA = 1500;
const CMD_DATA = 1501;
const CMD_FREE_DATA = 1502;
const CMD_ATTLOG_RRQ = 13;
const CMD_USERTEMP_RRQ = 9;

function zkChecksum(buf) {
  let sum = 0;
  for (let i = 0; i < buf.length; i += 2) {
    sum += i + 1 < buf.length ? buf.readUInt16LE(i) : buf[i];
  }
  while (sum > 0xffff) sum = (sum & 0xffff) + (sum >>> 16);
  return (~sum) & 0xffff;
}

function makeZkPacket(cmd, sessionId, replyId, payload = Buffer.alloc(0)) {
  const pkt = Buffer.alloc(8 + payload.length);
  pkt.writeUInt16LE(cmd, 0);
  pkt.writeUInt16LE(0, 2);
  pkt.writeUInt16LE(sessionId & 0xffff, 4);
  pkt.writeUInt16LE(replyId & 0xffff, 6);
  if (payload.length) payload.copy(pkt, 8);
  pkt.writeUInt16LE(zkChecksum(pkt), 2);
  const tcp = Buffer.alloc(8 + pkt.length);
  tcp.writeUInt32LE(0x7d825050, 0);
  tcp.writeUInt32LE(pkt.length, 4);
  pkt.copy(tcp, 8);
  return tcp;
}

function makeCommKey(key, sessionId) {
  let k = 0;
  for (let i = 0; i < 32; i++) {
    k = (k << 1) | ((key & (1 << i)) ? 1 : 0);
  }
  k = (k + sessionId) >>> 0;
  const b = Buffer.alloc(4);
  b.writeUInt32LE(k, 0);
  b[0] ^= 0x5a; b[1] ^= 0x4b; b[2] ^= 0x53; b[3] ^= 0x4f;
  const hi = b.readUInt16LE(2);
  const lo = b.readUInt16LE(0);
  b.writeUInt16LE(hi, 0);
  b.writeUInt16LE(lo, 2);
  const tick = 0x50;
  b[0] ^= tick; b[1] ^= tick; b[2] = tick; b[3] ^= tick;
  return b;
}

function decodeZkTime(t) {
  const sec = t % 60; t = Math.floor(t / 60);
  const min = t % 60; t = Math.floor(t / 60);
  const hour = t % 24; t = Math.floor(t / 24);
  const day = (t % 31) + 1; t = Math.floor(t / 31);
  const month = (t % 12) + 1;
  const year = Math.floor(t / 12) + 2000;
  const p = (n) => String(n).padStart(2, '0');
  return \`\${year}-\${p(month)}-\${p(day)} \${p(hour)}:\${p(min)}:\${p(sec)}\`;
}

async function pollOneTerminal(dev) {
  return new Promise((resolve) => {
    const sock = new net.Socket();
    let sessionId = 0;
    let replyId = 0;
    let stage = 'CONNECT';
    let rx = Buffer.alloc(0);
    let expectedBytes = 0;
    let dataBuf = Buffer.alloc(0);
    const punches = [];
    const users = [];
    let settled = false;

    const done = (ok, err) => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch {}
      resolve({ ok, err, punches, users });
    };

    sock.setTimeout(3500);
    sock.on('timeout', () => done(false, 'timeout'));
    sock.on('error', (e) => done(false, e.message));

    const sendCmd = (cmd, payload = Buffer.alloc(0)) => {
      sock.write(makeZkPacket(cmd, sessionId, ++replyId, payload));
    };

    const parseUsers = (buf) => {
      const recSize = buf.length % 72 === 0 ? 72 : 28;
      for (let off = 4; off + recSize <= buf.length; off += recSize) {
        const uid = recSize === 72
          ? buf.subarray(off + 48, off + 72).toString('utf8').replace(/\\0.*/g, '').trim()
          : String(buf.readUInt16LE(off));
        const name = recSize === 72
          ? buf.subarray(off + 11, off + 35).toString('utf8').replace(/\\0.*/g, '').trim()
          : buf.subarray(off + 8, off + 16).toString('utf8').replace(/\\0.*/g, '').trim();
        if (uid) users.push({ enrollmentNumber: uid, name: name || undefined });
      }
    };

    const parseAttLogs = (buf) => {
      const recSize = buf.length % 40 === 0 ? 40 : 8;
      for (let off = 4; off + recSize <= buf.length; off += recSize) {
        if (recSize === 40) {
          const pin = buf.subarray(off + 2, off + 11).toString('utf8').replace(/\\0.*/g, '').trim();
          const verifyMode = buf[off + 26];
          const t = buf.readUInt32LE(off + 27);
          const punchState = buf[off + 31];
          if (pin) punches.push({ enrollmentNumber: pin, punchTime: decodeZkTime(t), verifyMode, punchState });
        }
      }
    };

    sock.on('data', (chunk) => {
      rx = Buffer.concat([rx, chunk]);
      while (rx.length >= 8) {
        if (rx.readUInt32LE(0) !== 0x7d825050) { rx = Buffer.alloc(0); break; }
        const len = rx.readUInt32LE(4);
        if (rx.length < 8 + len) break;
        const frame = rx.subarray(8, 8 + len);
        rx = rx.subarray(8 + len);
        const code = frame.readUInt16LE(0);
        const sid = frame.readUInt16LE(4);
        const payload = frame.subarray(8);

        if (stage === 'CONNECT') {
          if (code === CMD_ACK_UNAUTH) {
            sessionId = sid;
            sendCmd(CMD_AUTH, makeCommKey(Number(dev.commKey || 0), sessionId));
            continue;
          }
          if (code === CMD_ACK_OK) {
            sessionId = sid;
            stage = 'ATTLOG';
            sendCmd(CMD_ATTLOG_RRQ);
            continue;
          }
          return done(false, \`auth failed (\${code})\`);
        }

        if (code === CMD_PREPARE_DATA) {
          expectedBytes = payload.readUInt32LE(0);
          dataBuf = Buffer.alloc(0);
          continue;
        }
        if (code === CMD_DATA) {
          dataBuf = Buffer.concat([dataBuf, payload]);
          continue;
        }
        if (code === CMD_ACK_OK) {
          if (stage === 'ATTLOG') {
            if (dataBuf.length) parseAttLogs(dataBuf);
            dataBuf = Buffer.alloc(0);
            const needUsers = Date.now() - (lastUserSyncAt.get(dev.serialNumber) || 0) >= USER_SYNC_MS;
            if (needUsers) {
              stage = 'USERS';
              sendCmd(CMD_USERTEMP_RRQ, Buffer.from([5]));
              continue;
            }
            sendCmd(CMD_EXIT);
            return done(true);
          }
          if (stage === 'USERS') {
            if (dataBuf.length) parseUsers(dataBuf);
            sendCmd(CMD_FREE_DATA);
            sendCmd(CMD_EXIT);
            return done(true);
          }
        }
      }
    });

    sock.connect(Number(dev.port) || 4370, dev.ipAddress, () => {
      sendCmd(CMD_CONNECT);
    });
  });
}

async function refreshRegistry() {
  try {
    const res = await apiFetch('/devices');
    if (!res.ok) { lastRegistryError = \`HTTP \${res.status}\`; return; }
    const data = await res.json();
    const list = Array.isArray(data.devices) ? data.devices : [];
    devices = list.filter((d) => (!LOCATION_CODE || LOCATION_CODE === 'ALL' || String(d.locationCode || '').toUpperCase() === LOCATION_CODE) && d.ipAddress);
    lastRegistryError = null;
  } catch (e) {
    lastRegistryError = e.message;
  }
}

async function uploadQueue() {
  const q = loadQueue();
  if (!q.length) return;
  try {
    const res = await apiFetch('/devices/ingest-raw', {
      method: 'POST',
      body: JSON.stringify({ punches: q.map(({ queuedAt, ...p }) => ({ ...p, source: 'CONNECTOR' })) }),
    });
    if (res.ok) {
      totalForwarded += q.length;
      lastUploadAt = new Date().toISOString();
      saveQueue([]);
      log('uploaded punches', { count: q.length });
    }
  } catch {}
}

http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({
    status: 'HEALTHY',
    api: CLOUD_API_URL,
    locationScope: LOCATION_CODE || 'ALL',
    devices: devices.length,
    registryError: lastRegistryError,
    lastPollAt,
    lastUploadAt,
    totalPulled,
    totalForwarded,
    totalUsersSynced,
    queuedPunches: loadQueue().length,
  }, null, 2));
}).listen(HEALTH_PORT, () => log('health endpoint ready', { url: \`http://localhost:\${HEALTH_PORT}/health\` }));

async function main() {
  log('starting', { api: CLOUD_API_URL, scope: LOCATION_CODE || 'ALL' });
  await refreshRegistry();
  setInterval(refreshRegistry, 30000);
  for (;;) {
    lastPollAt = new Date().toISOString();
    for (const dev of devices) {
      const r = await pollOneTerminal(dev);
      if (r.ok) {
        apiFetch('/devices/heartbeat', { method: 'POST', body: JSON.stringify({ serialNumber: dev.serialNumber }) }).catch(() => {});
        const wm = lastWatermark.get(dev.serialNumber) || '';
        const fresh = r.punches.filter((p) => p.punchTime > wm);
        if (fresh.length) {
          lastWatermark.set(dev.serialNumber, fresh[fresh.length - 1].punchTime);
          const q = loadQueue();
          for (const p of fresh) {
            q.push({ serialNumber: dev.serialNumber, ...p, queuedAt: new Date().toISOString() });
          }
          saveQueue(q);
          totalPulled += fresh.length;
        }
        if (r.users.length) {
          const uRes = await apiFetch('/devices/ingest-users', {
            method: 'POST',
            body: JSON.stringify({ serialNumber: dev.serialNumber, users: r.users }),
          }).catch(() => null);
          if (uRes && uRes.ok) {
            lastUserSyncAt.set(dev.serialNumber, Date.now());
            totalUsersSynced += r.users.length;
            log('synced users', { device: dev.serialNumber, count: r.users.length });
          }
        }
      }
    }
    await uploadQueue();
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
`;
}

export async function buildConnectorInstallerZip(opts: ConnectorPackageOptions): Promise<Buffer> {
  const zip = new JSZip();
  const loc = (opts.locationCode || 'ALL').toUpperCase();

  zip.file(
    '.env',
    [
      `CLOUD_API_URL="${opts.cloudApiUrl.replace(/"/g, '')}"`,
      `BIOMETRIC_CONNECTOR_KEY="${opts.connectorKey.replace(/"/g, '')}"`,
      `CONNECTOR_LOCATION_CODE="${loc === 'ALL' ? '' : loc}"`,
      `CONNECTOR_POLL_INTERVAL=2500`,
      `CONNECTOR_HEALTH_PORT=4371`,
      ``,
    ].join('\r\n')
  );

  zip.file('bsc-connector.mjs', buildConnectorScript());

  zip.file(
    'install-connector.bat',
    [
      '@echo off',
      'setlocal',
      'echo ============================================================',
      'echo  BSC Textiles HRMS - eSSL Biometric Edge Connector Setup',
      'echo ============================================================',
      'where node >nul 2>nul',
      'if errorlevel 1 (',
      '  echo Node.js not found. Installing Node.js LTS via winget...',
      '  winget install OpenJS.NodeJS.LTS -e --accept-package-agreements --accept-source-agreements',
      ')',
      'set "DEST=%LOCALAPPDATA%\\BSC-Textiles\\Connector"',
      'if not exist "%DEST%" mkdir "%DEST%"',
      'copy /Y "%~dp0bsc-connector.mjs" "%DEST%\\bsc-connector.mjs" >nul',
      'copy /Y "%~dp0.env" "%DEST%\\.env" >nul',
      'copy /Y "%~dp0uninstall-connector.bat" "%DEST%\\uninstall-connector.bat" >nul',
      '',
      'echo Creating background launcher...',
      '(',
      '  echo Set WshShell = CreateObject("WScript.Shell"^)',
      '  echo WshShell.CurrentDirectory = "%DEST%"',
      '  echo WshShell.Run "cmd /c node bsc-connector.mjs >> connector.log 2>&1", 0, False',
      ') > "%DEST%\\start-hidden.vbs"',
      '',
      'copy /Y "%DEST%\\start-hidden.vbs" "%APPDATA%\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\BSC-eSSL-Connector.vbs" >nul',
      'schtasks /Create /TN "BSC-Textiles-eSSL-Connector" /TR "wscript.exe \\"%DEST%\\start-hidden.vbs\\"" /SC ONLOGON /F >nul 2>nul',
      '',
      'echo Starting BSC eSSL Edge Connector now...',
      'start "" wscript.exe "%DEST%\\start-hidden.vbs"',
      'timeout /t 3 /nobreak >nul',
      'start "" http://localhost:4371/health',
      'echo.',
      'echo Installed and running! Your website will now show eSSL: Live automatically.',
      'pause',
      '',
    ].join('\r\n')
  );

  zip.file(
    'uninstall-connector.bat',
    [
      '@echo off',
      'schtasks /Delete /TN "BSC-Textiles-eSSL-Connector" /F >nul 2>nul',
      'del /F /Q "%APPDATA%\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\BSC-eSSL-Connector.vbs" >nul 2>nul',
      'wmic process where "commandline like \'%%bsc-connector.mjs%%\'" call terminate >nul 2>nul',
      'echo BSC Textiles eSSL Edge Connector stopped and uninstalled.',
      'pause',
      '',
    ].join('\r\n')
  );

  zip.file(
    'README.txt',
    [
      'BSC TEXTILES HRMS — WINDOWS eSSL EDGE CONNECTOR',
      '================================================',
      '1. Extract all files from this ZIP into a folder.',
      '2. Double-click "install-connector.bat".',
      '3. It installs to %LOCALAPPDATA%\\BSC-Textiles\\Connector, registers',
      '   auto-start on Windows login, and immediately begins syncing:',
      '   - Live terminal heartbeats (eSSL: Live status in top bar)',
      '   - Enrolled terminal users -> HRMS website',
      '   - Live biometric punches -> HRMS website in real time',
      '',
      'Health check URL: http://localhost:4371/health',
      'To uninstall: run uninstall-connector.bat',
      '',
    ].join('\r\n')
  );

  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}
