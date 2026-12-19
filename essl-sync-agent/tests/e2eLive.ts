/**
 * Live end-to-end test: the real SyncEngine (with an in-memory eSSL source in
 * place of SQL Server) against a real running HRMS backend and its MySQL
 * database. Verifies the path eSSL rows → agent queue → HTTPS API → ingest →
 * biometric_raw_punches → attendance → website APIs, plus mapping, commands,
 * RBAC, live socket events, the installer download and revocation.
 *
 * NEVER point this at production: it creates employees and attendance.
 *
 *   E2E_API=http://127.0.0.1:4000/api \
 *   E2E_DATABASE_URL=mysql://user:<MYSQL_PASSWORD>@127.0.0.1:3399/bsc_hrms_e2e \
 *   E2E_ADMIN_EMAIL=admin@bsctextiles.com E2E_ADMIN_PASSWORD=... \
 *   E2E_EMPLOYEE_EMAIL=rbac.employee@bsctextiles.com E2E_EMPLOYEE_PASSWORD=... \
 *   npx tsx tests/e2eLive.ts
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import mysql from 'mysql2/promise';
import { io as ioClient } from 'socket.io-client';
import { SyncEngine } from '../src/engine.js';
import { AgentConfig } from '../src/config.js';
import { HrmsApi } from '../src/api.js';
import { FakeSqlSource, FakeRow } from './fakeSource.js';

const API = process.env.E2E_API || 'http://127.0.0.1:4000/api';
const DB_URL = process.env.E2E_DATABASE_URL || '';
const dbName = DB_URL ? new URL(DB_URL).pathname.slice(1) : '';
if (!/e2e|test/i.test(dbName)) {
  console.error(`Refusing to run: E2E_DATABASE_URL must name a test database (name containing "e2e" or "test"), got "${dbName}".`);
  process.exit(2);
}
process.env.BSC_SYNC_SKIP_ACL = '1';
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'bsc-sync-e2e-'));
process.env.BSC_SYNC_DATA_DIR = DATA;
for (const sub of ['state', 'queue', 'failed', 'logs', 'diagnostics']) fs.mkdirSync(path.join(DATA, sub), { recursive: true });

const results: Array<{ name: string; ok: boolean; detail?: string }> = [];
async function step(name: string, fn: () => Promise<string | void>) {
  const t0 = Date.now();
  try {
    const detail = (await fn()) || '';
    results.push({ name, ok: true, detail });
    console.log(`  PASS  ${name} (${((Date.now() - t0) / 1000).toFixed(1)}s)${detail ? `\n        ${detail}` : ''}`);
  } catch (err: any) {
    results.push({ name, ok: false, detail: err?.message });
    console.log(`  FAIL  ${name}\n        ${String(err?.stack || err).split('\n').slice(0, 4).join('\n        ')}`);
  }
}

async function waitFor<T>(what: string, fn: () => Promise<T | null | undefined | false>, timeoutMs = 60_000): Promise<T> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v as T;
    if (Date.now() > until) throw new Error(`Timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

async function http(method: string, route: string, token: string | null, body?: unknown) {
  const res = await fetch(`${API}${route}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { status: res.status, body: json, headers: res.headers };
}

async function login(email: string, password: string): Promise<{ token: string; role: string }> {
  const r = await http('POST', '/auth/login', null, { email, password });
  assert.equal(r.status, 200, `login ${email}: HTTP ${r.status} ${JSON.stringify(r.body)}`);
  return { token: r.body.token, role: r.body.user?.role };
}

/** Today's date in IST as YYYY-MM-DD, and a wall time on it. */
function istToday(): string {
  return new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
}

(async () => {
  console.log(`BSC HRMS Biometric Sync — live end-to-end test\n  API ${API}\n  DB  ${dbName}\n`);
  const db = await mysql.createConnection({ uri: DB_URL, timezone: '+05:30' });
  const tag = crypto.randomBytes(3).toString('hex');
  const today = istToday();
  let admin = { token: '', role: '' };
  let agentId = '';
  let agentToken = '';
  let engine: SyncEngine | null = null;
  let engineDone: Promise<void> | null = null;
  const sql = new FakeSqlSource();
  const [locRows]: any = await db.query("SELECT id FROM location WHERE code = 'DAV' LIMIT 1");
  const davId = locRows[0].id;
  const emp = (n: number) => ({ id: `e2e-${tag}-${n}`, code: `77${tag.replace(/\D/g, '').padEnd(3, '0').slice(0, 3)}${n}`.slice(0, 9) });
  const e1 = emp(1); // mapped by biometric device id (tier 1)
  const e2 = emp(2); // mapped by employee code (tier 2)
  const e3 = emp(3); // mapped later from the review queue
  const bio1 = `5${tag.replace(/\D/g, '').slice(0, 2)}01`;
  const bio3 = `5${tag.replace(/\D/g, '').slice(0, 2)}99`;

  await step('admin and employee can sign in', async () => {
    admin = await login(process.env.E2E_ADMIN_EMAIL || 'admin@bsctextiles.com', process.env.E2E_ADMIN_PASSWORD || '');
    assert.ok(['SUPER_ADMIN', 'ADMIN'].includes(admin.role), `admin role ${admin.role}`);
    return `admin role ${admin.role}`;
  });

  await step('test employees created at DAV', async () => {
    for (const [e, name, deviceId] of [
      [e1, 'E2E Tier One', bio1],
      [e2, 'E2E Tier Two', null],
      [e3, 'E2E Later Mapped', null],
    ] as const) {
      await db.query(
        `INSERT INTO employee (id, employeeCode, firstName, lastName, fullName, joiningDate, locationId, status, biometricDeviceEmployeeId, createdAt, updatedAt)
         VALUES (?, ?, ?, 'E2E', ?, '2025-01-01', ?, 'ACTIVE', ?, NOW(3), NOW(3))`,
        [e.id, e.code, name.split(' ')[0], name, davId, deviceId]
      );
    }
    return `${e1.code} (device id ${bio1}), ${e2.code} (by code), ${e3.code} (to map: ${bio3})`;
  });

  await step('RBAC: an employee account cannot open the integration API', async () => {
    const email = process.env.E2E_EMPLOYEE_EMAIL;
    if (!email) return 'skipped (E2E_EMPLOYEE_EMAIL not set)';
    const u = await login(email, process.env.E2E_EMPLOYEE_PASSWORD || '');
    const r = await http('GET', '/essl-integration/overview', u.token);
    assert.equal(r.status, 403, `expected 403, got ${r.status}`);
    const c = await http('POST', '/essl-integration/agents', u.token, { name: 'x', locationCode: 'DAV' });
    assert.equal(c.status, 403);
    return `${u.role}: overview 403, register 403`;
  });

  let enrollmentCode = '';
  await step('admin registers a sync service and gets a one-time enrollment code', async () => {
    const r = await http('POST', '/essl-integration/agents', admin.token, { name: `E2E DAV ${tag}`, locationCode: 'DAV', syncIntervalSeconds: 5 });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    agentId = r.body.agent.id;
    enrollmentCode = r.body.enrollmentCode;
    assert.match(enrollmentCode, /^[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    assert.equal(r.body.agent.connection, 'NOT_INSTALLED');
    assert.ok(!JSON.stringify(r.body.agent).includes(enrollmentCode), 'code not echoed inside the agent object');
    return `agent ${agentId}`;
  });

  await step('enrollment issues a token once; the code cannot be reused', async () => {
    const api = new HrmsApi(API, null, true);
    const body = { enrollmentCode, hostname: 'E2E-HOST', osInfo: 'test', agentVersion: '1.0.0', sqlServerLabel: 'fake\\SQLEXPRESS/etimetracklite1', sqlAuthMode: 'SQL Server' };
    const res = await api.enroll(body);
    agentToken = res.token;
    assert.match(agentToken, /^bsa1\.esa-[0-9a-f]{16}\./);
    const again = await http('POST', '/essl-agent/enroll', null, body);
    assert.equal(again.status, 401, `reuse must fail, got ${again.status}`);
    const row: any = (await db.query('SELECT token_hash FROM essl_sync_agent WHERE id = ?', [agentId]))[0];
    assert.ok(row[0].token_hash && !String(row[0].token_hash).includes(agentToken.split('.')[2]), 'only a hash is stored');
    return 'token issued, second use rejected, only SHA-256 stored';
  });

  await step('agent token cannot open admin APIs', async () => {
    const r = await http('GET', '/essl-integration/overview', agentToken);
    assert.ok(r.status === 401 || r.status === 403, `got ${r.status}`);
    return `HTTP ${r.status}`;
  });

  // Socket listener for live updates.
  const socketEvents: any[] = [];
  const socket = ioClient(API.replace(/\/api$/, ''), { auth: { token: admin.token }, transports: ['websocket'], reconnection: false });
  socket.on('connect', () => socket.emit('join:essl-integration'));
  socket.on('essl-agent:update', (e: any) => socketEvents.push(e));

  const table = `DeviceLogs_${Number(today.slice(5, 7))}_${today.slice(0, 4)}`;
  const rows: FakeRow[] = [
    { id: 1, user: bio1, time: `${today} 09:02:11.000`, device: '1', direction: 'in' },
    { id: 2, user: e2.code, time: `${today} 09:05:40.000`, device: '1', direction: 'in' },
    { id: 3, user: bio3, time: `${today} 09:07:00.000`, device: '1', direction: 'in' },
    { id: 4, user: bio1, time: `${today} 18:31:05.000`, device: '1', direction: 'out' },
    { id: 5, user: e2.code, time: `${today} 18:02:00.000`, device: '1', direction: 'out' },
    { id: 6, user: bio3, time: `${today} 18:10:00.000`, device: '1', direction: 'out' },
    { id: 7, user: bio1, time: '2031-01-01 09:00:00.000', device: '1', direction: 'in' }, // future dated: must be rejected, not dropped
  ];
  sql.addRows(table, rows);
  sql.devices = [{ sourceDeviceId: '1', serialNumber: `E2E${tag.toUpperCase()}`, name: 'E2E Gate', ipAddress: '192.168.50.10', location: 'DAV gate', lastPing: `${today} 08:59:00.000`, lastLog: null, status: '1' }];
  sql.employees = [
    { biometricId: bio1, name: 'E2E Tier One', code: e1.code, department: 'QA', status: 'Working' },
    { biometricId: e2.code, name: 'E2E Tier Two', code: e2.code, department: 'QA', status: 'Working' },
    { biometricId: bio3, name: 'E2E Later Mapped', code: null, department: 'QA', status: 'Working' },
  ];

  const cfg: AgentConfig = {
    version: 1,
    agentId: agentToken.split('.')[1],
    agentName: `E2E DAV ${tag}`,
    locationCode: 'DAV',
    api: { baseUrl: API, allowInsecureHttp: true },
    sql: { host: 'fake', instance: 'SQLEXPRESS', port: null, database: 'etimetracklite1', authMode: 'sql', username: 'reader', domain: null, encrypt: false, trustServerCertificate: true },
    sync: { intervalSeconds: 5, batchSize: 500, historyStartDate: today, timezone: 'Asia/Kolkata' },
    mapping: {},
    configuredAt: new Date().toISOString(),
  };

  await step('service starts, reports ONLINE with SQL connected', async () => {
    engine = new SyncEngine(cfg, { sqlPassword: 'x', apiToken: agentToken }, { sql });
    engineDone = engine.start();
    const a = await waitFor('agent online', async () => {
      const r = await http('GET', `/essl-integration/agents/${agentId}`, admin.token);
      return r.body?.agent?.connection === 'ONLINE' && r.body.agent.sql.status === 'CONNECTED' ? r.body.agent : null;
    });
    return `state ${a.serviceState}, version ${a.agentVersion}, host ${a.hostname}`;
  });

  await step('punches are ingested: tier-1 and tier-2 mapped, unknown id held, future punch rejected', async () => {
    const stats = await waitFor('7 raw punches / receipts', async () => {
      const [r]: any = await db.query('SELECT COUNT(*) AS n FROM essl_sync_receipt WHERE agent_id = ?', [agentId]);
      return Number(r[0].n) >= 6 ? r[0] : null;
    });
    const [raw]: any = await db.query(
      `SELECT enrollmentNumber, mappingStatus, syncStatus, employeeId FROM biometric_raw_punches WHERE serialNumber = ? ORDER BY punchTimeUtc`,
      [`E2E${tag.toUpperCase()}`]
    );
    const by = (id: string) => raw.filter((r: any) => r.enrollmentNumber === id);
    assert.equal(by(bio1).length, 2, `tier-1 punches: ${JSON.stringify(by(bio1))}`);
    assert.ok(by(bio1).every((r: any) => r.employeeId === e1.id), 'tier-1 → e1');
    assert.ok(by(e2.code).every((r: any) => r.employeeId === e2.id) && by(e2.code).length === 2, 'tier-2 → e2');
    assert.ok(by(bio3).length === 2 && by(bio3).every((r: any) => r.mappingStatus === 'UNMAPPED'), `unknown id held: ${JSON.stringify(by(bio3))}`);
    const failedDir = path.join(DATA, 'failed');
    await waitFor('future punch in the failed store', async () => fs.readdirSync(failedDir).some((f) => fs.readFileSync(path.join(failedDir, f), 'utf8').includes(`${table}#7`)));
    return `${raw.length} raw punches stored; receipts ${stats.n}; future-dated punch kept in the agent's failed store`;
  });

  await step('attendance records created with first/last punch and hours', async () => {
    const [att]: any = await waitFor('attendance', async () => {
      const r: any = await db.query(
        `SELECT employeeId, actualLogin, actualLogout, totalWorkingSeconds, status FROM attendance WHERE employeeId IN (?, ?) AND DATE(attendanceDate) = ?`,
        [e1.id, e2.id, today]
      );
      return r[0].length === 2 && r[0].every((a: any) => a.actualLogin && a.actualLogout) ? r : null;
    });
    const a1 = att.find((a: any) => a.employeeId === e1.id);
    const fmt = (d: any) => new Date(d).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour12: false });
    assert.equal(fmt(a1.actualLogin), '09:02:11');
    assert.equal(fmt(a1.actualLogout), '18:31:05');
    return `e1 ${fmt(a1.actualLogin)} → ${fmt(a1.actualLogout)} (${Math.round(Number(a1.totalWorkingSeconds) / 60)} min, ${a1.status}); timezone IST preserved`;
  });

  await step('Live Attendance API (website) shows the employees with punches', async () => {
    const r = await http('GET', `/essl-biometric/live-attendance?locationCode=DAV&employeeQuery=E2E`, admin.token);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const names = r.body.rows.map((x: any) => x.fullName);
    assert.ok(names.includes('E2E Tier One') && names.includes('E2E Tier Two'), names.join(', '));
    const row = r.body.rows.find((x: any) => x.fullName === 'E2E Tier One');
    assert.ok(row.actualLogin && row.actualLogout && row.workingHoursFormatted);
    return `${r.body.rows.length} row(s); hours ${row.workingHoursFormatted}`;
  });

  await step('dashboard overview, terminals and logs reflect the sync', async () => {
    const o = await waitFor('overview with devices', async () => {
      const r = await http('GET', '/essl-integration/overview?locationCode=DAV', admin.token);
      return r.status === 200 && r.body.devices.total >= 1 && r.body.totals.inserted >= 4 ? r.body : null;
    }, 90_000);
    const d = await http('GET', '/essl-integration/devices?locationCode=DAV', admin.token);
    assert.ok(d.body.devices.some((x: any) => x.serialNumber === `E2E${tag.toUpperCase()}` && x.ipAddress === '192.168.50.10'));
    const runs = await waitFor('run logs', async () => {
      const r = await http('GET', `/essl-integration/runs?agentId=${agentId}`, admin.token);
      return r.body?.runs?.length ? r.body : null;
    }, 60_000);
    const body = JSON.stringify([o, d.body, runs]);
    assert.ok(!body.includes(agentToken.split('.')[2]), 'no token secret in responses');
    return `online ${o.agents.online}, inserted ${o.totals.inserted}, unmapped ${o.totals.unmapped}, terminals ${o.devices.total}, runs ${runs.total}`;
  });

  await step('unmapped id appears in the review queue and mapping it records the held punches', async () => {
    const q = await waitFor('id in mapping queue', async () => {
      const r = await http('GET', `/essl-integration/mappings?status=UNMAPPED&q=${bio3}`, admin.token);
      return r.body?.items?.find((i: any) => i.biometricId === bio3) || null;
    });
    assert.ok(q.heldPunches >= 2, `held ${q.heldPunches}`);
    const m = await http('POST', '/essl-integration/mappings', admin.token, { biometricId: bio3, employeeId: e3.id });
    assert.equal(m.status, 200, JSON.stringify(m.body));
    assert.equal(m.body.ok, true, JSON.stringify(m.body));
    const att = await waitFor('attendance for e3', async () => {
      const [r]: any = await db.query(`SELECT actualLogin, actualLogout FROM attendance WHERE employeeId = ? AND DATE(attendanceDate) = ?`, [e3.id, today]);
      return r[0]?.actualLogin && r[0]?.actualLogout ? r[0] : null;
    });
    const dup = await http('POST', '/essl-integration/mappings', admin.token, { biometricId: bio1, employeeId: e3.id });
    assert.equal(dup.status, 409, 'an id already on another employee is refused');
    return `replay mapped ${m.body.replay?.mapped}; e3 attendance ${!!att}; conflicting remap refused (409)`;
  });

  await step('new punches after start arrive within seconds (continuous sync)', async () => {
    const t0 = Date.now();
    sql.addRows(table, [{ id: 8, user: e2.code, time: `${today} 19:15:00.000`, device: '1', direction: 'out' }]);
    await waitFor('row 8 receipt', async () => {
      const [r]: any = await db.query('SELECT COUNT(*) AS n FROM essl_sync_receipt WHERE agent_id = ? AND source_key = ?', [agentId, `${table}#8`]);
      return Number(r[0].n) === 1;
    }, 30_000).catch(async () => {
      const [r]: any = await db.query('SHOW COLUMNS FROM essl_sync_receipt');
      throw new Error(`receipt not found; columns: ${r.map((c: any) => c.Field).join(',')}`);
    });
    return `${((Date.now() - t0) / 1000).toFixed(1)}s from SQL insert to HRMS`;
  });

  await step('admin commands: PAUSE / RESUME / RESYNC are delivered and acknowledged; re-sync creates no duplicates', async () => {
    const [before]: any = await db.query('SELECT COUNT(*) AS n FROM biometric_raw_punches WHERE serialNumber = ?', [`E2E${tag.toUpperCase()}`]);
    for (const [command, payload] of [['PAUSE', {}], ['RESUME', {}], ['RESYNC', { from: today }]] as const) {
      const r = await http('POST', `/essl-integration/agents/${agentId}/commands`, admin.token, { command, payload });
      assert.equal(r.status, 202, JSON.stringify(r.body));
      await waitFor(`${command} done`, async () => {
        const d = await http('GET', `/essl-integration/agents/${agentId}`, admin.token);
        return d.body.commands.find((c: any) => c.id === r.body.id && c.status === 'DONE');
      }, 75_000);
    }
    await waitFor('re-read reported as duplicates', async () => {
      const [r]: any = await db.query('SELECT total_duplicates FROM essl_sync_agent WHERE id = ?', [agentId]);
      return Number(r[0].total_duplicates) >= 6;
    }, 60_000);
    const [after]: any = await db.query('SELECT COUNT(*) AS n FROM biometric_raw_punches WHERE serialNumber = ?', [`E2E${tag.toUpperCase()}`]);
    assert.equal(Number(after[0].n), Number(before[0].n), 'no duplicate raw punches after RESYNC');
    return `raw punches before ${before[0].n}, after re-sync ${after[0].n}`;
  });

  await step('live socket updates reached the browser room', async () => {
    assert.ok(socket.connected, 'socket connected');
    assert.ok(socketEvents.length > 0, 'events received');
    return `${socketEvents.length} essl-agent:update events (${[...new Set(socketEvents.map((e) => e.kind))].join(', ')})`;
  });

  await step('installer manifest and audited download match the published file', async () => {
    const r = await http('GET', '/essl-integration/installer', admin.token);
    assert.equal(r.status, 200);
    if (!r.body.available) return 'skipped (no installer published to ESSL_INSTALLER_DIR)';
    const res = await fetch(`${API}/essl-integration/installer/download`, { headers: { Authorization: `Bearer ${admin.token}` } });
    assert.equal(res.status, 200);
    const buf = Buffer.from(await res.arrayBuffer());
    const sha = crypto.createHash('sha256').update(buf).digest('hex');
    assert.equal(sha, r.body.manifest.sha256);
    assert.equal(res.headers.get('x-content-sha256'), sha);
    return `${r.body.manifest.fileName} v${r.body.manifest.version}, ${buf.length} bytes, sha256 verified`;
  });

  await step('revoking the service stops it immediately', async () => {
    const r = await http('POST', `/essl-integration/agents/${agentId}/revoke`, admin.token);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const s = await http('GET', '/essl-agent/status', agentToken);
    assert.equal(s.status, 401);
    await waitFor('engine in ERROR', async () => engine!.state === 'ERROR', 45_000);
    return 'token rejected (401); service reports ERROR and keeps its queue';
  });

  socket.close();
  if (engine) {
    await (engine as SyncEngine).stop('e2e finished');
    await engineDone;
  }
  await db.end();
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  fs.writeFileSync(path.join(DATA, 'e2e-results.json'), JSON.stringify({ at: new Date().toISOString(), api: API, results }, null, 2));
  console.log(`Results: ${path.join(DATA, 'e2e-results.json')}`);
  process.exit(failed.length ? 1 : 0);
})();
