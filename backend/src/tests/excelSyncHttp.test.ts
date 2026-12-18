/**
 * Excel Management — HTTP and realtime smoke test against a RUNNING backend.
 *
 * Covers specification scenarios 10 (live update without refresh), 11 (other
 * modules keep working with synchronised employees) and 12 (unauthorised users
 * are blocked), over the real Express routes and Socket.IO server.
 *
 *   1. Start the backend on a test database:
 *        DB_TYPE=mysql DATABASE_URL=mysql://…/test PORT=4100 npx tsx src/index.ts
 *   2. Run this file with the same DATABASE_URL:
 *        EXCEL_SYNC_HTTP_BASE=http://127.0.0.1:4100 npx tsx src/tests/excelSyncHttp.test.ts
 *
 * It creates throw-away users (ids `xs-http-*`, unusable password hashes) and
 * employees with Employee IDs starting 9910, and removes them afterwards.
 * Never point it at production.
 */
import '../config/env.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import ExcelJS from 'exceljs';
import sharp from 'sharp';
import { io as ioClient, type Socket } from 'socket.io-client';
import { pool } from '../nativeDb.js';
import { exec, q, q1 } from '../services/excelSync/db.js';
import { issueAccessToken } from '../services/tokenService.js';

const BASE = (process.env.EXCEL_SYNC_HTTP_BASE || 'http://127.0.0.1:4100').replace(/\/+$/, '');
const API = `${BASE}/api`;
const PREFIX = '9910';
const results: Array<{ name: string; ok: boolean; error?: string }> = [];

async function test(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  ✔ ${name}`);
  } catch (err: any) {
    results.push({ name, ok: false, error: err?.stack || String(err) });
    console.log(`  ✘ ${name}\n      ${String(err?.message || err).split('\n').join('\n      ')}`);
  }
}

type Who = 'super' | 'hr' | 'floor' | 'employee' | 'payroll';
const ROLE: Record<Who, string> = { super: 'SUPER_ADMIN', hr: 'HR_EXECUTIVE', floor: 'FLOOR_MANAGER', employee: 'EMPLOYEE', payroll: 'PAYROLL_MANAGER' };
const tokens: Partial<Record<Who, string>> = {};

async function call(who: Who | null, method: string, path: string, body?: any, headers: Record<string, string> = {}) {
  const h: Record<string, string> = { ...headers };
  if (who) h.Authorization = `Bearer ${tokens[who]}`;
  let payload: any = undefined;
  if (Buffer.isBuffer(body)) {
    payload = body;
    h['Content-Type'] = h['Content-Type'] || 'application/octet-stream';
  } else if (body !== undefined) {
    payload = JSON.stringify(body);
    h['Content-Type'] = 'application/json';
  }
  let res = await fetch(`${API}${path}`, { method, headers: h, body: payload });
  // Upload/export limiters are per minute; wait them out instead of failing the scenario.
  for (let i = 0; i < 3 && res.status === 429; i++) {
    const wait = Math.min(65, Number(res.headers.get('retry-after')) || 30);
    console.log(`      (rate limited — waiting ${wait}s)`);
    await new Promise((r) => setTimeout(r, wait * 1000));
    res = await fetch(`${API}${path}`, { method, headers: h, body: payload });
  }
  const type = res.headers.get('content-type') || '';
  const data = type.includes('json') ? await res.json().catch(() => null) : Buffer.from(await res.arrayBuffer());
  return { status: res.status, data: data as any, headers: res.headers };
}

async function columns(table: string): Promise<Set<string>> {
  const rows = await q<any>(`SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`, [table]);
  return new Set(rows.map((r) => r.c));
}

async function createUsers(locationId: string) {
  const cols = await columns('user');
  for (const who of Object.keys(ROLE) as Who[]) {
    const id = `xs-http-${who}`;
    const row: Record<string, any> = {
      id,
      email: `${id}@bsc-test.example`,
      fullName: `XS HTTP ${who}`,
      // Not a valid bcrypt hash: these accounts can never sign in with a password.
      passwordHash: `!disabled-${crypto.randomBytes(8).toString('hex')}`,
      role: ROLE[who],
      isActive: 1,
      status: 'ACTIVE',
      locationId: who === 'floor' ? locationId : null,
      mustChangePassword: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const keys = Object.keys(row).filter((k) => cols.has(k));
    await exec(`DELETE FROM user WHERE id = ?`, [id]);
    await exec(`INSERT INTO user (${keys.map((k) => `\`${k}\``).join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`, keys.map((k) => row[k]));
    tokens[who] = (await issueAccessToken({ id, email: row.email, role: ROLE[who], tokenVersion: 0 })).token;
  }
}

async function cleanup() {
  await exec(`DELETE FROM excel_sync_row_error WHERE employee_code LIKE ? OR job_ref IN (SELECT job_ref FROM excel_sync_job WHERE source_name LIKE 'xs-http-%')`, [`${PREFIX}%`]).catch(() => 0);
  await exec(`DELETE FROM excel_sync_pending_change WHERE employee_code LIKE ?`, [`${PREFIX}%`]);
  await exec(`DELETE FROM excel_sync_row_state WHERE employee_code LIKE ?`, [`${PREFIX}%`]);
  await exec(`DELETE FROM excel_sync_photo WHERE employee_code LIKE ?`, [`${PREFIX}%`]);
  await exec(`DELETE FROM excel_sync_job WHERE source_name LIKE 'xs-http-%' OR source_name LIKE '${PREFIX}%'`);
  await exec(`DELETE FROM employee_field_change WHERE employee_code LIKE ?`, [`${PREFIX}%`]);
  await exec(`DELETE FROM notification WHERE userId LIKE 'xs-http-%'`).catch(() => 0);
  await exec(`DELETE FROM employee WHERE employeeCode LIKE ?`, [`${PREFIX}%`]);
  await exec(`DELETE FROM user WHERE id LIKE 'xs-http-%'`);
  // Photo sync also writes the shared avatar copy under the server's uploads/photos (server cwd = backend/).
  for (const dir of [path.resolve('uploads', 'photos'), path.resolve('backend', 'uploads', 'photos')]) {
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir)) if (f.startsWith(PREFIX)) fs.rmSync(path.join(dir, f), { force: true });
  }
  // Employee creation also makes a per-employee folder named after the employee.
  for (const root of [path.resolve('uploads'), path.resolve('..', 'uploads')]) {
    for (const name of ['Http One', 'Http Two', 'Http Three', 'Http Four']) {
      fs.rmSync(path.join(root, name), { recursive: true, force: true });
    }
  }
}

async function workbook(rows: Array<[string, string, string]>): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Staff');
  ws.addRow(['Emp Code', 'Employee Name', 'Branch', 'Department', 'Designation', 'Mobile No', 'DOJ', 'Status']);
  rows.forEach(([code, name, branch]) => ws.addRow([code, name, branch, 'SALES', 'Sales Executive', `97${code.slice(-8).padStart(8, '0')}`, '01/02/2025', 'Working']));
  return Buffer.from(await wb.xlsx.writeBuffer());
}

function connect(who: Who): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const s = ioClient(BASE, { auth: { token: tokens[who] }, transports: ['websocket'], reconnection: false, timeout: 8000 });
    s.on('connect', () => resolve(s));
    s.on('connect_error', reject);
  });
}

function waitFor<T = any>(socket: Socket, event: string, pred: (p: T) => boolean, ms = 60_000): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      socket.off(event, h);
      reject(new Error(`timed out waiting for ${event}`));
    }, ms);
    const h = (p: T) => {
      if (pred(p)) {
        clearTimeout(t);
        socket.off(event, h);
        resolve(p);
      }
    };
    socket.on(event, h);
  });
}

async function main() {
  console.log(`\nExcel Management — HTTP & realtime (${BASE})`);
  const health = await fetch(`${BASE}/api/health`).catch(() => null);
  assert.ok(health, `backend not reachable at ${BASE}`);

  await cleanup();
  const bel = await q1<any>(`SELECT id, code FROM location WHERE code = 'BEL'`);
  const dav = await q1<any>(`SELECT id, code FROM location WHERE code = 'DAV'`);
  assert.ok(bel && dav, 'locations BEL and DAV must exist');
  await createUsers(bel.id);
  const previousConfig = await q1<any>(`SELECT * FROM excel_sync_config LIMIT 1`);

  await test('Scenario 12: unauthenticated and unauthorised requests are refused', async () => {
    assert.equal((await call(null, 'GET', '/excel-sync/dashboard')).status, 401);
    assert.equal((await call(null, 'POST', '/excel-sync/ingest', Buffer.from('x'), { 'X-File-Name': 'a.csv' })).status, 401);
    assert.equal((await call(null, 'POST', '/excel-sync/ingest', Buffer.from('x'), { 'X-File-Name': 'a.csv', Authorization: 'Bearer xs_wrong' })).status, 401);
    const me = await call('employee', 'GET', '/excel-sync/me');
    assert.equal(me.status, 200);
    assert.deepEqual(me.data.capabilities, []);
    for (const [m, p] of [['GET', '/excel-sync/dashboard'], ['GET', '/excel-sync/employees'], ['GET', '/excel-sync/export?format=csv'], ['GET', '/excel-sync/audit'], ['GET', '/excel-sync/errors'], ['PUT', '/excel-sync/config']] as const) {
      assert.equal((await call('employee', m, p, m === 'PUT' ? {} : undefined)).status, 403, `EMPLOYEE ${m} ${p}`);
    }
    assert.equal((await call('employee', 'POST', '/excel-sync/upload', Buffer.from('a,b'), { 'X-File-Name': 'x.csv' })).status, 403);
    assert.equal((await call('employee', 'POST', '/excel-sync/photos', Buffer.from('x'), { 'X-File-Name': `${PREFIX}001.jpg` })).status, 403);
    // Floor manager: read-only master data, nothing else.
    assert.equal((await call('floor', 'GET', '/excel-sync/dashboard')).status, 403);
    assert.equal((await call('floor', 'GET', '/excel-sync/export?format=csv')).status, 403);
    assert.equal((await call('floor', 'POST', '/excel-sync/sync-now', {})).status, 403);
    // HR executive: no configuration rights.
    assert.equal((await call('hr', 'PUT', '/excel-sync/config', {})).status, 403);
    assert.equal((await call('hr', 'POST', '/excel-sync/config/confirm')).status, 403);
    assert.equal((await call('hr', 'POST', '/excel-sync/config/ingest-token')).status, 403);
    assert.equal((await call('payroll', 'GET', '/excel-sync/dashboard')).status, 403);
  });

  await test('One-time setup through the API: save, confirm, then uploads run automatically', async () => {
    const fields = await call('super', 'GET', '/excel-sync/fields');
    assert.equal(fields.status, 200);
    assert.ok(fields.data.fields.some((f: any) => f.key === 'employee_id'));
    const cfg = await call('super', 'GET', '/excel-sync/config');
    const settings = cfg.data.settings;
    settings.columnMapping = { ...settings.columnMapping, empcode: 'employee_id', employeename: 'full_name', branch: 'location_code', department: 'department', designation: 'designation', mobileno: 'mobile_number', doj: 'joining_date', status: 'employment_status' };
    settings.source = { type: 'UPLOAD', folderPath: '', filePattern: '*.xlsx' };
    settings.schedule = { ...settings.schedule, mode: 'MANUAL', watchFolder: false };
    const saved = await call('super', 'PUT', '/excel-sync/config', { settings });
    assert.equal(saved.status, 200, JSON.stringify(saved.data));
    if (saved.data.status === 'DRAFT') {
      const confirmed = await call('super', 'POST', '/excel-sync/config/confirm');
      assert.equal(confirmed.status, 200, JSON.stringify(confirmed.data));
      assert.equal(confirmed.data.status, 'ACTIVE');
    } else {
      assert.ok(['ACTIVE', 'PAUSED'].includes(saved.data.status));
    }
  });

  let createdIds: string[] = [];
  await test('Scenario 10: upload → live progress and employee events reach the browser without refresh', async () => {
    const admin = await connect('super');
    const outsider = await connect('employee');
    const leaked: any[] = [];
    outsider.on('excel-sync:job', (e) => leaked.push(e));
    admin.emit('join:excel-sync');
    outsider.emit('join:excel-sync');
    await new Promise((r) => setTimeout(r, 400));

    const created = waitFor<any>(admin, 'employee:created', (p) => p?.bulk === true && p?.source === 'EXCEL_SYNC');
    const buf = await workbook([[`${PREFIX}001`, 'Http One', 'BEL'], [`${PREFIX}002`, 'Http Two', 'BEL'], [`${PREFIX}003`, 'Http Three', 'DAV']]);
    const up = await call('hr', 'POST', '/excel-sync/upload', buf, { 'X-File-Name': encodeURIComponent('xs-http-staff.xlsx') });
    assert.equal(up.status, 202, JSON.stringify(up.data));
    const ref = up.data.job.jobRef;
    const done = await waitFor<any>(admin, 'excel-sync:job', (e) => e.jobRef === ref && ['COMPLETED', 'COMPLETED_WITH_ERRORS', 'FAILED'].includes(e.status));
    assert.equal(done.status, 'COMPLETED');
    assert.equal(done.created, 3);
    const ev = await created;
    createdIds = ev.ids || ev.employeeIds || [];
    assert.equal(ev.created, 3);
    assert.equal(leaked.length, 0, 'an EMPLOYEE socket must not be admitted to the excel-sync room');
    admin.close();
    outsider.close();

    const again = await call('hr', 'POST', '/excel-sync/upload', buf, { 'X-File-Name': 'xs-http-staff-copy.xlsx' });
    assert.equal(again.status, 200);
    assert.equal(again.data.duplicate, true);
  });

  await test('Scenario 12: location scoping and sensitive-data masking over HTTP', async () => {
    const floor = await call('floor', 'GET', `/excel-sync/employees?search=${PREFIX}&limit=50`);
    assert.equal(floor.status, 200);
    assert.ok(floor.data.employees.length >= 2);
    assert.ok(floor.data.employees.every((e: any) => e.locationCode === 'BEL'), 'floor manager sees only BEL');
    const tryOther = await call('floor', 'GET', `/excel-sync/employees?search=${PREFIX}&locationId=${dav.id}`);
    assert.ok(tryOther.data.employees.every((e: any) => e.locationCode === 'BEL'), 'locationId query cannot widen the scope');
    const all = await call('super', 'GET', `/excel-sync/employees?search=${PREFIX}`);
    assert.equal(all.data.total, 3);
    // HR (no exportSensitive) gets masked statutory columns; Super Admin gets them in full.
    await exec(`UPDATE employee SET pfNo = 'KN/BGM/77777777' WHERE employeeCode = ?`, [`${PREFIX}001`]);
    const csv = await call('hr', 'GET', '/excel-sync/export?format=csv&report=master');
    assert.equal(csv.status, 200);
    const text = Buffer.isBuffer(csv.data) ? csv.data.toString('utf8') : '';
    assert.ok(text.includes(`${PREFIX}001`), 'export contains the synced employee');
    assert.ok(!text.includes('KN/BGM/77777777'), 'PF number masked for HR Executive');
    const full = await call('super', 'GET', '/excel-sync/export?format=csv&report=master');
    assert.ok((full.data as Buffer).toString('utf8').includes('KN/BGM/77777777'), 'Super Admin export is unmasked');
  });

  await test('Scenario 7 over HTTP: photo upload serves a stored thumbnail', async () => {
    const img = await sharp({ create: { width: 240, height: 320, channels: 3, background: { r: 200, g: 40, b: 40 } } }).jpeg().toBuffer();
    const res = await call('hr', 'POST', '/excel-sync/photos', img, { 'X-File-Name': `${PREFIX}001_photo.jpg` });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.equal(res.data.results[0].status, 'UPDATED');
    const emp = await q1<any>(`SELECT id FROM employee WHERE employeeCode = ?`, [`${PREFIX}001`]);
    const thumb = await call('super', 'GET', `/employees/${emp.id}/photo?size=thumb`);
    assert.equal(thumb.status, 200);
    assert.match(thumb.headers.get('content-type') || '', /image\//);
    const meta = await sharp(thumb.data as Buffer).metadata();
    assert.equal(meta.width, 160);
  });

  await test('Scenario 11: synchronised employees appear in the existing HRMS modules', async () => {
    const list = await call('super', 'GET', `/employees?search=${PREFIX}&limit=50`);
    assert.equal(list.status, 200, JSON.stringify(list.data).slice(0, 300));
    const rows = list.data.employees || list.data.data || list.data;
    assert.ok(Array.isArray(rows) && rows.length === 3, `directory lists the 3 synced employees (got ${Array.isArray(rows) ? rows.length : typeof rows})`);
    const emp = await q1<any>(`SELECT id FROM employee WHERE employeeCode = ?`, [`${PREFIX}002`]);
    const one = await call('super', 'GET', `/employees/${emp.id}`);
    assert.equal(one.status, 200);
    const tpl = await call('super', 'GET', '/employees/import/template');
    assert.equal(tpl.status, 200, 'the existing bulk-import module still works');
    const loc = await call('super', 'GET', '/locations/all');
    assert.equal(loc.status, 200);
    const logins = await q1<any>(`SELECT COUNT(*) AS c FROM user WHERE employeeId IN (SELECT id FROM employee WHERE employeeCode LIKE ?)`, [`${PREFIX}%`]).catch(() => ({ c: 0 }));
    assert.equal(Number(logins.c), 0, 'no login accounts were issued');
  });

  await test('Connector ingest: a one-time token lets an external tool push a workbook; HR cannot issue one', async () => {
    const denied = await call('hr', 'POST', '/excel-sync/config/ingest-token');
    assert.equal(denied.status, 403, 'only configuration owners may issue connector tokens');
    const issued = await call('super', 'POST', '/excel-sync/config/ingest-token');
    assert.equal(issued.status, 200, JSON.stringify(issued.data));
    const token = String(issued.data.token);
    assert.ok(token.startsWith('xs_') && token.length > 40);
    const cfg = await call('super', 'GET', '/excel-sync/config');
    assert.ok(!JSON.stringify(cfg.data).includes(token), 'the token is never returned again');

    const buf = await workbook([[`${PREFIX}004`, 'Http Four', 'BEL']]);
    const bad = await fetch(`${API}/excel-sync/ingest`, { method: 'POST', headers: { Authorization: 'Bearer xs_wrong', 'Content-Type': 'application/octet-stream', 'X-File-Name': 'xs-http-connector.xlsx' }, body: buf });
    assert.equal(bad.status, 401);
    let res = await fetch(`${API}/excel-sync/ingest`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream', 'X-File-Name': 'xs-http-connector.xlsx' }, body: buf });
    for (let i = 0; i < 3 && res.status === 429; i++) {
      await new Promise((r) => setTimeout(r, (Number(res.headers.get('retry-after')) || 30) * 1000));
      res = await fetch(`${API}/excel-sync/ingest`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream', 'X-File-Name': 'xs-http-connector.xlsx' }, body: buf });
    }
    const body: any = await res.json();
    assert.equal(res.status, 202, JSON.stringify(body));
    let job: any = null;
    for (let i = 0; i < 120; i++) {
      const r = await call('hr', 'GET', `/excel-sync/jobs/${encodeURIComponent(body.jobRef)}`);
      job = r.data?.job || r.data;
      if (['COMPLETED', 'COMPLETED_WITH_ERRORS', 'FAILED'].includes(job?.status)) break;
      await new Promise((r2) => setTimeout(r2, 500));
    }
    assert.equal(job?.status, 'COMPLETED', JSON.stringify(job));
    assert.equal(job.trigger, 'API');

    const revoked = await call('super', 'DELETE', '/excel-sync/config/ingest-token');
    assert.equal(revoked.status, 200);
    const after = await fetch(`${API}/excel-sync/ingest`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream', 'X-File-Name': 'xs-http-connector2.xlsx' }, body: buf });
    assert.equal(after.status, 401, 'a revoked token stops working');
  });

  await test('Error report and job history endpoints', async () => {
    const jobs = await call('hr', 'GET', '/excel-sync/jobs?search=xs-http');
    assert.equal(jobs.status, 200);
    assert.ok(jobs.data.jobs.length >= 2);
    const rep = await call('hr', 'GET', '/excel-sync/errors/report');
    assert.equal(rep.status, 200);
    assert.equal((rep.data as Buffer).subarray(0, 2).toString(), 'PK');
  });

  // Restore the configuration that existed before the test.
  if (previousConfig) {
    await exec(`UPDATE excel_sync_config SET status = ?, config_json = ?, config_hash = ?, version = ?, confirmed_by = ?, confirmed_by_name = ?, confirmed_at = ?, ingest_token_hash = ?, ingest_token_hint = ? WHERE id = ?`, [
      previousConfig.status, previousConfig.config_json, previousConfig.config_hash, previousConfig.version, previousConfig.confirmed_by, previousConfig.confirmed_by_name, previousConfig.confirmed_at,
      previousConfig.ingest_token_hash ?? null, previousConfig.ingest_token_hint ?? null, previousConfig.id,
    ]);
  } else {
    await exec(`DELETE FROM excel_sync_config`);
  }
  await cleanup();
  void createdIds;

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  await (pool as any).end?.().catch?.(() => {});
  process.exit(failed.length ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
