/**
 * BSC Textiles HRMS — showroom edge connector
 *
 * For a terminal on a LAN the server cannot route to. It polls the local
 * eSSL/ZKTeco terminals over the ZK protocol and forwards punches to the HRMS
 * ingest endpoint, buffering to disk when the link is down.
 *
 * The device list is **read from the HRMS API** (`GET /api/devices`), not from
 * environment constants: hardcoding three showroom IPs is what let a device
 * appear "connected" while nothing was plugged in, and it made every deployment
 * identical. Per-device IP, port, comm key, timezone and poll cadence all come
 * from the registry now; `CONNECTOR_LOCATION_CODE` scopes which site this
 * instance serves.
 *
 *   npm run connector            (from connector/)
 *   CONNECTOR_LOCATION_CODE=DAV CLOUD_API_URL=https://hrms.example/api npm run connector
 */

import * as http from 'node:http';
import * as fs from 'node:fs';
import * as path from 'node:path';
import dotenv from 'dotenv';
import sql from 'mssql';
import { ZkProtocolClient } from '../src/services/zkProtocolAdapter.js';
import { wallTimeToInstant, formatWallString, toSafePunchInstant } from '../src/services/biometric/timeCodec.js';
import {
  parseSqlServerTarget,
  sanitizeSqlIdentifier,
  instantToSqlServerWallDate,
  sqlServerValueToWallString,
} from '../src/services/esslSqlServerService.js';

dotenv.config({ path: path.resolve(process.cwd(), '.env') });
dotenv.config({ path: path.resolve(process.cwd(), '..', '.env') });

const CLOUD_API_URL = (process.env.CLOUD_API_URL || 'http://localhost:4000/api').replace(/\/$/, '');
const CONNECTOR_KEY = process.env.BIOMETRIC_CONNECTOR_KEY || '';
const HEALTH_PORT = Number(process.env.CONNECTOR_HEALTH_PORT) || 4371;
const LOCATION_CODE = (process.env.CONNECTOR_LOCATION_CODE || '').toUpperCase();
/** How often the registry is re-read, so adding a terminal needs no restart. */
const REGISTRY_REFRESH_MS = Number(process.env.CONNECTOR_REFRESH_MS) || 30_000;
const DEFAULT_POLL_MS = Number(process.env.CONNECTOR_POLL_INTERVAL) || 2500;
const QUEUE_FILE = path.resolve(process.cwd(), 'offline-punch-queue.json');
const MAX_QUEUE_ENTRIES = 20_000;

interface RemoteDevice {
  deviceId: string;
  serialNumber: string;
  name: string;
  ipAddress: string;
  port: number;
  commKey: number;
  timezone: string;
  pollIntervalMs: number;
  locationCode: string;
}

interface QueuedPunch {
  serialNumber: string;
  enrollmentNumber: string;
  /** Naive device wall time; the server interprets it in the device's zone. */
  punchTime: string;
  punchState: number | null;
  verifyMode: number | null;
  workCode: number | null;
  matchValue: number | null;
  queuedAt: string;
}

let devices: RemoteDevice[] = [];
let lastRegistryError: string | null = null;
const nextAllowedPollAt = new Map<string, number>();
const lastWatermark = new Map<string, number>();
const lastUserSyncAt = new Map<string, number>();
const USER_SYNC_INTERVAL_MS = 5 * 60 * 1000;

let totalForwarded = 0;
let totalPulled = 0;
let consecutiveUploadFailures = 0;
let lastPollAt: string | null = null;
let lastUploadAt: string | null = null;

function log(message: string, extra: Record<string, unknown> = {}): void {
  const parts = Object.entries(extra).map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`);
  console.log(`[${new Date().toISOString()}] [connector] ${message}${parts.length ? ` ${parts.join(' ')}` : ''}`);
}

function loadQueue(): QueuedPunch[] {
  try {
    if (fs.existsSync(QUEUE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(QUEUE_FILE, 'utf-8'));
      return Array.isArray(parsed) ? parsed : [];
    }
  } catch (err: any) {
    log('queue file unreadable, starting empty', { error: err.message });
  }
  return [];
}

function saveQueue(queue: QueuedPunch[]): void {
  try {
    const trimmed = queue.length > MAX_QUEUE_ENTRIES ? queue.slice(-MAX_QUEUE_ENTRIES) : queue;
    fs.writeFileSync(QUEUE_FILE, JSON.stringify(trimmed), 'utf-8');
  } catch (err: any) {
    log('could not persist queue', { error: err.message });
  }
}

async function apiFetch(pathname: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${CLOUD_API_URL}${pathname}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      'x-connector-key': CONNECTOR_KEY,
      ...(CONNECTOR_KEY ? { Authorization: `Bearer ${CONNECTOR_KEY}` } : {}),
      ...(init.headers || {}),
    },
  });
}

/** Pull the terminal registry from the HRMS so nothing is hardcoded here. */
async function refreshRegistry(): Promise<void> {
  try {
    const response = await apiFetch('/devices');
    if (!response.ok) {
      lastRegistryError = `HTTP ${response.status}`;
      log('registry fetch rejected', { status: response.status });
      return;
    }
    const payload: any = await response.json();
    const rows = Array.isArray(payload.devices) ? payload.devices : [];
    devices = rows
      .filter((row: any) => !LOCATION_CODE || String(row.locationCode || '').toUpperCase() === LOCATION_CODE)
      .map((row: any) => ({
        deviceId: row.id,
        serialNumber: String(row.serialNumber),
        name: String(row.name || row.serialNumber),
        ipAddress: String(row.ipAddress || ''),
        port: Number(row.port) || 4370,
        commKey: Number(row.commKey ?? 0),
        timezone: String(row.timezone || 'Asia/Kolkata'),
        pollIntervalMs: Number(row.pollIntervalMs) || DEFAULT_POLL_MS,
        locationCode: String(row.locationCode || LOCATION_CODE || 'ALL'),
      }))
      .filter((device: RemoteDevice) => Boolean(device.ipAddress));

    lastRegistryError = null;
  } catch (err: any) {
    lastRegistryError = err.message;
    log('registry fetch failed', { error: err.message, api: CLOUD_API_URL });
  }
}

async function uploadQueue(): Promise<void> {
  const queue = loadQueue();
  if (queue.length === 0) return;

  try {
    const response = await apiFetch('/devices/ingest-raw', {
      method: 'POST',
      body: JSON.stringify({ punches: queue.map(({ queuedAt, ...punch }) => ({ ...punch, source: 'CONNECTOR' })) }),
    });

    if (!response.ok) {
      consecutiveUploadFailures++;
      log('cloud rejected batch', { status: response.status, body: (await response.text()).slice(0, 200) });
      return;
    }

    const result: any = await response.json();
    const accepted = result?.result?.inserted ?? queue.length;
    totalForwarded += queue.length;
    lastUploadAt = new Date().toISOString();
    consecutiveUploadFailures = 0;
    saveQueue([]);
    log('uploaded', { batch: queue.length, stored: accepted, detail: result?.message || '' });
  } catch (err: any) {
    // Offline is normal here: the queue is on disk and will be retried.
    consecutiveUploadFailures++;
    log('cloud unreachable, buffering locally', { error: err.message, queued: queue.length });
  }
}

async function pollDevice(device: RemoteDevice): Promise<void> {
  if (Date.now() < (nextAllowedPollAt.get(device.deviceId) ?? 0)) return;

  const client = new ZkProtocolClient(device.ipAddress, device.port, 3000, device.commKey);
  try {
    const connection = await client.connect();
    if (!connection.connected) {
      scheduleRetry(device, 1);
      log('terminal unreachable', { device: device.serialNumber, error: connection.error });
      return;
    }

    // Report live terminal heartbeat to cloud HRMS so device status pill shows LIVE
    apiFetch('/devices/heartbeat', {
      method: 'POST',
      body: JSON.stringify({ serialNumber: device.serialNumber }),
    }).catch(() => {});

    const records = await client.getAttendanceRecords();

    // Sync enrolled terminal users to the website on startup and every 5 minutes
    const nowMs = Date.now();
    if (nowMs - (lastUserSyncAt.get(device.serialNumber) ?? 0) >= USER_SYNC_INTERVAL_MS) {
      try {
        const users = await client.getDeviceUsers();
        if (users.length > 0) {
          const userRes = await apiFetch('/devices/ingest-users', {
            method: 'POST',
            body: JSON.stringify({ serialNumber: device.serialNumber, users }),
          });
          if (userRes.ok) {
            lastUserSyncAt.set(device.serialNumber, nowMs);
            log('synced terminal users', { device: device.serialNumber, count: users.length });
          }
        }
      } catch {
        // Non-fatal: attendance records still proceed
      }
    }

    await client.disconnect();

    const watermark = lastWatermark.get(device.serialNumber) ?? 0;
    const fresh = records.filter((record) => {
      const instant = wallTimeToInstant(record.wall, device.timezone);
      return instant.getTime() > watermark;
    });

    if (fresh.length > 0) {
      const newest = Math.max(...fresh.map((record) => wallTimeToInstant(record.wall, device.timezone).getTime()));
      lastWatermark.set(device.serialNumber, newest - 1000);

      const queue = loadQueue();
      for (const record of fresh) {
        const instant = wallTimeToInstant(record.wall, device.timezone);
        queue.push({
          serialNumber: device.serialNumber,
          enrollmentNumber: record.enrollmentNumber,
          punchTime: formatWallString(instant, device.timezone, false),
          punchState: record.punchState,
          verifyMode: record.verifyMode,
          workCode: record.workCode,
          matchValue: record.matchValue,
          queuedAt: new Date().toISOString(),
        });
      }
      saveQueue(queue);
      totalPulled += fresh.length;
      log('pulled', { device: device.serialNumber, records: fresh.length, queued: queue.length });
    }

    nextAllowedPollAt.set(device.deviceId, Date.now() + device.pollIntervalMs);
  } catch (err: any) {
    scheduleRetry(device, 1);
    log('poll failed', { device: device.serialNumber, error: err.message });
    try { await client.disconnect(); } catch { /* already gone */ }
  }
}

function scheduleRetry(device: RemoteDevice, failures: number): void {
  const wait = Math.min(60_000, 2_000 * 2 ** Math.min(failures, 5));
  nextAllowedPollAt.set(device.deviceId, Date.now() + wait);
}

function startHealthServer(): http.Server {
  const server = http.createServer((req, res) => {
    if (req.url === '/health' || req.url === '/' || req.url === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        status: consecutiveUploadFailures > 3 ? 'DEGRADED' : 'HEALTHY',
        api: CLOUD_API_URL,
        locationScope: LOCATION_CODE || 'ALL',
        registryDevices: devices.length,
        registryError: lastRegistryError,
        lastPollAt,
        lastUploadAt,
        totalPulled,
        totalForwarded,
        queuedPunches: loadQueue().length,
        consecutiveUploadFailures,
        pid: process.pid,
      }, null, 2));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not Found');
  });
  server.listen(HEALTH_PORT, () => log('health server listening', { port: HEALTH_PORT }));
  return server;
}

let lastSqlPollAt = 0;
let sqlWatermark: Date = new Date(Date.now() - 24 * 60 * 60 * 1000);

async function pollLocalSqlServer(): Promise<void> {
  const host = (process.env.ESSL_SQL_HOST || '').trim();
  const database = (process.env.ESSL_SQL_DATABASE || process.env.ESSL_SQL_DB || '').trim();
  const user = (process.env.ESSL_SQL_USER || '').trim();
  const password = (process.env.ESSL_SQL_PASSWORD || '').trim();
  if (!host || !database || !user || !password) return;

  const intervalMs = Math.max(15, Number(process.env.ESSL_SQL_POLL_INTERVAL_SECONDS || 60)) * 1000;
  if (Date.now() - lastSqlPollAt < intervalMs) return;
  lastSqlPollAt = Date.now();

  let mssqlPool: sql.ConnectionPool | null = null;
  try {
    const target = parseSqlServerTarget(host, Number(process.env.ESSL_SQL_PORT || 1433));
    mssqlPool = new sql.ConnectionPool({
      server: target.server,
      ...(target.port ? { port: target.port } : {}),
      database,
      user,
      password,
      connectionTimeout: 8000,
      requestTimeout: 15000,
      options: {
        encrypt: process.env.ESSL_SQL_ENCRYPT === 'true',
        trustServerCertificate: process.env.ESSL_SQL_TRUST_CERT !== 'false',
        ...(target.instanceName ? { instanceName: target.instanceName } : {}),
        enableArithAbort: true,
      },
    });
    await mssqlPool.connect();

    // Send live heartbeats for showroom devices bridged by local SQL Server
    for (const dev of devices) {
      apiFetch('/devices/heartbeat', {
        method: 'POST',
        body: JSON.stringify({ serialNumber: dev.serialNumber }),
      }).catch(() => {});
    }

    // Periodically sync SQL Server Employees master -> website device user registry
    const sqlUserSyncKey = `sql:${host}:${database}`;
    if (Date.now() - (lastUserSyncAt.get(sqlUserSyncKey) ?? 0) >= USER_SYNC_INTERVAL_MS) {
      try {
        const empTable = sanitizeSqlIdentifier(process.env.ESSL_SQL_EMP_TABLE || 'dbo.Employees', 'empTable');
        const empRes = await mssqlPool.request().query(
          `SELECT TOP (5000) EmployeeCode AS enrollmentNumber, EmployeeName AS name FROM ${empTable} WHERE EmployeeCode IS NOT NULL`
        );
        const empUsers = (empRes.recordset || [])
          .filter((u: any) => String(u.enrollmentNumber || '').trim())
          .map((u: any) => ({
            enrollmentNumber: String(u.enrollmentNumber).trim(),
            name: String(u.name || '').trim() || undefined,
          }));
        const targetSn = devices[0]?.serialNumber || process.env.BIOMETRIC_DEV1_SERIAL || 'ESSL-SQL-01';
        if (empUsers.length > 0) {
          const pushRes = await apiFetch('/devices/ingest-users', {
            method: 'POST',
            body: JSON.stringify({ serialNumber: targetSn, users: empUsers }),
          });
          if (pushRes.ok) {
            lastUserSyncAt.set(sqlUserSyncKey, Date.now());
            log('synced SQL Server employees to website', { count: empUsers.length });
          }
        }
      } catch {
        // Optional: Employees table may have custom schema
      }
    }

    const staticTable = (process.env.ESSL_SQL_ATTENDANCE_TABLE || '').trim();
    const pattern = (process.env.ESSL_SQL_MONTHLY_TABLE_PATTERN || 'DeviceLogs_{M}_{YYYY}').trim();
    const ist = new Date(Date.now() + 330 * 60 * 1000);
    const m = ist.getUTCMonth() + 1;
    const tableName = staticTable || pattern
      .replace(/\{MM\}/g, String(m).padStart(2, '0'))
      .replace(/\{M\}/g, String(m))
      .replace(/\{YYYY\}/g, String(ist.getUTCFullYear()));

    const safeTable = sanitizeSqlIdentifier(tableName, 'tableName');
    const safeEmpCol = sanitizeSqlIdentifier(process.env.ESSL_SQL_EMP_COL || 'UserId', 'empCol');
    const safeTimeCol = sanitizeSqlIdentifier(process.env.ESSL_SQL_TIME_COL || 'LogDate', 'timeCol');
    const safeDevCol = sanitizeSqlIdentifier(process.env.ESSL_SQL_DEVICE_COL || 'DeviceId', 'devCol');

    const req = mssqlPool.request();
    req.input('since', sql.DateTime, instantToSqlServerWallDate(new Date(sqlWatermark.getTime() - 5000), 'Asia/Kolkata'));
    const res = await req.query(
      `SELECT TOP (1000) ${safeEmpCol} AS enrollmentNumber, ${safeTimeCol} AS punchTime, ${safeDevCol} AS deviceSerial
       FROM ${safeTable} WHERE ${safeTimeCol} >= @since ORDER BY ${safeTimeCol} ASC`
    );

    const rows = res.recordset || [];
    if (rows.length > 0) {
      const queue = loadQueue();
      const defaultSn = devices[0]?.serialNumber || process.env.BIOMETRIC_DEV1_SERIAL || 'ESSL-SQL-01';
      for (const r of rows) {
        const wallStr = sqlServerValueToWallString(r.punchTime);
        if (!wallStr) continue;
        const parsed = toSafePunchInstant(wallStr, { timeZone: 'Asia/Kolkata' });
        if (parsed.ok && parsed.instant && parsed.instant > sqlWatermark) {
          sqlWatermark = parsed.instant;
        }
        queue.push({
          serialNumber: String(r.deviceSerial || defaultSn).trim(),
          enrollmentNumber: String(r.enrollmentNumber || '').trim(),
          punchTime: wallStr,
          punchState: null,
          verifyMode: null,
          workCode: null,
          matchValue: null,
          queuedAt: new Date().toISOString(),
        });
      }
      saveQueue(queue);
      totalPulled += rows.length;
      log('pulled from local SQL Server', { table: tableName, records: rows.length });
    }
  } catch (err: any) {
    log('local SQL Server poll failed', { error: err?.message || String(err) });
  } finally {
    if (mssqlPool) {
      try { await mssqlPool.close(); } catch {}
    }
  }
}

async function main(): Promise<void> {
  log('starting', { api: CLOUD_API_URL, scope: LOCATION_CODE || 'ALL', defaultPollMs: DEFAULT_POLL_MS, queueFile: QUEUE_FILE });
  if (!CONNECTOR_KEY) log('BIOMETRIC_CONNECTOR_KEY is not set — the API will reject ingest');

  startHealthServer();
  await refreshRegistry();
  setInterval(() => void refreshRegistry(), REGISTRY_REFRESH_MS);

  for (;;) {
    lastPollAt = new Date().toISOString();
    for (const device of devices) {
      await pollDevice(device);
    }
    await pollLocalSqlServer();
    await uploadQueue();
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

process.on('SIGINT', () => { log('stopping'); process.exit(0); });
process.on('SIGTERM', () => { log('stopping'); process.exit(0); });
process.on('unhandledRejection', (reason: any) => log('unhandled rejection', { error: reason?.message || String(reason) }));

main().catch((err) => {
  console.error('Fatal connector error:', err);
  process.exit(1);
});
