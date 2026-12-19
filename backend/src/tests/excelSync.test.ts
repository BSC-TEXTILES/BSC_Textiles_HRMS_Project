/**
 * Excel Management & automatic synchronisation — end-to-end service tests.
 *
 * Runs against a real database (MySQL in CI / staging). It creates and removes
 * only employees whose Employee ID starts with 9900, so it is safe on a
 * shared development database, but never point it at production.
 *
 *   DB_TYPE=mysql DATABASE_URL=mysql://… npx tsx src/tests/excelSync.test.ts
 *
 * Covers the mandatory scenarios 1–9 and 12 of the specification at service
 * level (scenario 10/11 — live updates and the other modules — are covered by
 * the HTTP smoke test `excelSyncHttp.test.ts` against a running server).
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ExcelJS from 'exceljs';
import sharp from 'sharp';
import * as XLSX from 'xlsx';
import { getTableColumns, pool } from '../nativeDb.js';
import { ensureEmployeeImportSchema } from '../scripts/setupEmployeeImportSchema.js';
import { ensureExcelSyncSchema } from '../scripts/setupExcelSyncSchema.js';
import { capabilitiesFor } from '../services/excelSync/access.js';
import { q, q1, exec } from '../services/excelSync/db.js';
import { buildExport } from '../services/excelSync/exportService.js';
import { suggestMapping } from '../services/excelSync/fieldCatalog.js';
import { storedPhotoPath, syncEmployeePhoto, syncPhotoUpload } from '../services/excelSync/photoSync.js';
import { dashboard, listMasterData } from '../services/excelSync/queries.js';
import { computeNextRun, confirmConfig, defaultSettings, loadConfig, markChecked, saveSettings } from '../services/excelSync/settings.js';
import { correctError, decidePending, enqueueJob, nameSimilarity, retryErrors, type JobActor } from '../services/excelSync/syncEngine.js';
import { drainQueue, recoverStaleJobs, scanSourceFolder, schedulerTick } from '../services/excelSync/worker.js';
import { readWorkbook } from '../services/excelSync/workbookReader.js';

const PREFIX = '9900';
const ADMIN: JobActor = { userId: 'test-super-admin', userName: 'Test Super Admin', role: 'SUPER_ADMIN', locationId: null };
const results: Array<{ name: string; ok: boolean; ms: number; error?: string }> = [];

async function test(name: string, fn: () => Promise<void>) {
  const t = Date.now();
  try {
    await fn();
    results.push({ name, ok: true, ms: Date.now() - t });
    console.log(`  ✔ ${name}`);
  } catch (err: any) {
    results.push({ name, ok: false, ms: Date.now() - t, error: err?.stack || String(err) });
    console.log(`  ✘ ${name}\n      ${String(err?.message || err).split('\n').join('\n      ')}`);
  }
}

const HEADERS = ['Emp Code', 'Employee Name', 'Father Name', 'DOB', 'Gender', 'Mobile No', 'Email', 'Branch', 'Department', 'Designation', 'DOJ', 'Status', 'PF No', 'Photo'];
const BRANCHES = ['Belagavi', 'Davanagere', 'Shivamogga'];

interface Emp {
  code: string; name: string; father: string; dob: string; gender: string; mobile: string; email: string;
  branch: string; dept: string; desig: string; doj: string; status: string; pf: string; photo?: string;
}

function makeEmployees(from: number, count: number): Emp[] {
  const out: Emp[] = [];
  for (let i = from; i < from + count; i++) {
    out.push({
      code: `${PREFIX}${String(i).padStart(3, '0')}`,
      name: `Test${i} Kumar`,
      father: `Father${i} Rao`,
      dob: `199${i % 10}-0${(i % 9) + 1}-1${i % 9}`,
      gender: i % 2 ? 'Male' : 'Female',
      mobile: `98${String(70000000 + i).padStart(8, '0')}`,
      email: `xs.test${i}@bsc-test.example`,
      branch: BRANCHES[i % 3],
      dept: 'SALES',
      desig: 'Sales Executive',
      doj: '15/01/2025',
      status: 'Working',
      pf: `KN/BGM/${100000 + i}`,
    });
  }
  return out;
}

async function xlsx(rows: Emp[], extra?: (wb: ExcelJS.Workbook) => void): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Employees');
  ws.addRow(['BSC Textiles — Employee Master']); // title row above the header
  ws.addRow(HEADERS);
  for (const e of rows) ws.addRow([e.code, e.name, e.father, e.dob, e.gender, e.mobile, e.email, e.branch, e.dept, e.desig, e.doj, e.status, e.pf, e.photo || '']);
  extra?.(wb);
  return Buffer.from(await wb.xlsx.writeBuffer());
}

async function countTestEmployees(): Promise<number> {
  const r = await q1<any>(`SELECT COUNT(*) AS c FROM employee WHERE employeeCode LIKE ?`, [`${PREFIX}%`]);
  return Number(r?.c || 0);
}

async function lastJob(jobRef: string): Promise<any> {
  return q1('SELECT * FROM excel_sync_job WHERE job_ref = ?', [jobRef]);
}

async function runFile(buffer: Buffer, name: string, opts: { full?: boolean } = {}) {
  const res = await enqueueJob({ buffer, fileName: name, trigger: 'UPLOAD', actor: ADMIN, fullResync: opts.full });
  await drainQueue();
  return { res, job: await lastJob(res.job.job_ref) };
}

/** The rows use department SALES at BEL/DAV/SHI: create it where a database lacks it (removed in cleanup). */
async function ensureDepartments() {
  const deptCols = await getTableColumns('department', pool);
  for (const code of ['BEL', 'DAV', 'SHI']) {
    const loc = await q1<any>(`SELECT id FROM location WHERE code = ?`, [code]);
    assert.ok(loc, `location ${code} must exist in the test database`);
    const has = await q1<any>(`SELECT id FROM department WHERE locationId = ? AND (UPPER(name) = 'SALES'${deptCols.has('code') ? " OR UPPER(code) = 'SALES'" : ''})`, [loc.id]);
    if (has) continue;
    const row: Record<string, any> = { id: `xs-test-dept-${code}`, name: 'SALES', code: 'SALES', locationId: loc.id, status: 'ACTIVE', isActive: 1, createdAt: new Date(), updatedAt: new Date() };
    const keys = Object.keys(row).filter((k) => deptCols.has(k));
    await exec(`INSERT INTO department (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`, keys.map((k) => row[k]));
  }
}

async function cleanup() {
  await exec(`DELETE FROM excel_sync_row_error`);
  await exec(`DELETE FROM excel_sync_pending_change`);
  await exec(`DELETE FROM excel_sync_job`);
  await exec(`DELETE FROM excel_sync_row_state`);
  await exec(`DELETE FROM excel_sync_photo`);
  await exec(`DELETE FROM employee_field_change WHERE employee_code LIKE ?`, [`${PREFIX}%`]);
  await exec(`DELETE FROM employee_import_batch WHERE file_name LIKE '%xs-test%' OR file_name LIKE 'Retry of%'`).catch(() => 0);
  await exec(`DELETE FROM attendance WHERE id LIKE 'xs-test-att-%'`);
  await exec(`DELETE FROM employee WHERE employeeCode LIKE ?`, [`${PREFIX}%`]);
  await exec(`DELETE FROM excel_sync_config`);
  await exec(`DELETE FROM department WHERE id LIKE 'xs-test-dept-%'`);
}

async function main() {
  console.log('\nExcel Management & Automatic Synchronisation');
  await ensureEmployeeImportSchema();
  await ensureExcelSyncSchema();
  await cleanup();
  await ensureDepartments();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xs-test-'));
  process.env.EXCEL_SYNC_STORAGE_DIR = path.join(tmp, 'storage');
  process.env.EMPLOYEE_PHOTO_DIR = path.join(tmp, 'photos');
  // The importer and photo sync also write per-employee folders under <cwd>/uploads;
  // run from the temp directory so the test never touches the real uploads folder.
  const repoRoot = process.cwd();
  const childScript = fs.existsSync(path.resolve('backend/src/tests/excelSyncWorkerChild.ts'))
    ? path.resolve('backend/src/tests/excelSyncWorkerChild.ts')
    : path.resolve('src/tests/excelSyncWorkerChild.ts');
  process.chdir(tmp);

  // ── Unit-level checks ───────────────────────────────────────────────────────
  await test('Header auto-mapping recognises common master-file headings', async () => {
    const m = suggestMapping([...HEADERS, 'Aadhaar No', 'Gross Salary', 'Pin Code', 'Present Address']);
    const target = (h: string) => m.find((x) => x.header === h)?.target;
    assert.equal(target('Emp Code'), 'employee_id');
    assert.equal(target('Employee Name'), 'full_name');
    assert.equal(target('Father Name'), 'father_name');
    assert.equal(target('DOJ'), 'joining_date');
    assert.equal(target('Branch'), 'location_code');
    assert.equal(target('PF No'), 'pf_number');
    assert.equal(target('Pin Code'), 'pincode');
    assert.equal(target('Present Address'), 'current_address');
    assert.equal(target('Aadhaar No'), null);
    assert.ok(m.find((x) => x.header === 'Aadhaar No')?.refusedReason);
    assert.ok(m.find((x) => x.header === 'Gross Salary')?.refusedReason);
  });

  await test('Workbook reader keeps leading zeros, converts serial dates and reads .xls and all sheets', async () => {
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.aoa_to_sheet([['Emp Code', 'DOJ', 'Mobile'], [123, new Date(Date.UTC(2025, 0, 15)), 9845012345]]);
    ws['A2'].z = '000000';
    ws['B2'] = { t: 'n', v: 45672, z: 'dd/mm/yyyy' };
    XLSX.utils.book_append_sheet(wb, ws, 'Sheet A');
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['Emp Code'], ['5']]), 'Sheet B');
    const xls = XLSX.write(wb, { type: 'buffer', bookType: 'biff8' }) as Buffer;
    const parsed = readWorkbook(xls, 'legacy.xls');
    assert.equal(parsed.format, 'xls');
    assert.equal(parsed.sheets.length, 2);
    assert.equal(parsed.sheets[0].rows[1][0], '000123');
    assert.equal(parsed.sheets[0].rows[1][1], '2025-01-15');
    assert.equal(parsed.sheets[0].rows[1][2], '9845012345');
  });

  await test('Schedules: interval, daily (IST) and custom windows', async () => {
    const s = defaultSettings().schedule;
    const from = new Date('2026-03-02T04:00:00Z'); // Monday 09:30 IST
    assert.equal(computeNextRun({ ...s, mode: 'MANUAL' }, from), null);
    assert.equal(computeNextRun({ ...s, mode: 'INTERVAL', intervalMinutes: 15 }, from)!.toISOString(), '2026-03-02T04:15:00.000Z');
    assert.equal(computeNextRun({ ...s, mode: 'DAILY', dailyTime: '06:00' }, from)!.toISOString(), '2026-03-03T00:30:00.000Z');
    const evening = new Date('2026-03-02T15:00:00Z'); // 20:30 IST, after window
    assert.equal(computeNextRun({ ...s, mode: 'CUSTOM', customIntervalMinutes: 60, customDays: [1, 2], customWindowStart: '08:00', customWindowEnd: '20:00' }, evening)!.toISOString(), '2026-03-03T02:30:00.000Z');
  });

  await test('Name similarity separates corrections from different people', async () => {
    assert.ok(nameSimilarity('Ravi Kumar', 'Ravi K') >= 0.5);
    assert.ok(nameSimilarity('Anitha R Naik', 'Anitha Naik') >= 0.5);
    assert.ok(nameSimilarity('Ravi Kumar', 'Suresh Patil') < 0.5);
  });

  await test('Scenario 12a: role capabilities follow the access matrix', async () => {
    const st = defaultSettings();
    const caps = (r: string) => capabilitiesFor(r, st);
    assert.ok(caps('SUPER_ADMIN').has('configure'));
    assert.ok(!caps('ADMIN').has('configure') && caps('ADMIN').has('upload') && caps('ADMIN').has('settings'));
    assert.ok(caps('HR_EXECUTIVE').has('upload') && !caps('HR_EXECUTIVE').has('exportSensitive') && !caps('HR_EXECUTIVE').has('settings'));
    assert.ok(caps('HR_MANAGER').has('approve') && caps('HR_MANAGER').has('exportSensitive'));
    assert.deepEqual([...caps('FLOOR_MANAGER')], ['master']);
    assert.equal(caps('EMPLOYEE').size, 0);
    assert.equal(caps('SALES_EMPLOYEE').size, 0);
    const narrowed = { ...st, roles: { ...st.roles, upload: ['SUPER_ADMIN', 'ADMIN'] } };
    assert.ok(!capabilitiesFor('HR_EXECUTIVE', narrowed).has('upload'), 'upload role list is honoured');
  });

  // ── One-time configuration ──────────────────────────────────────────────────
  await test('One-time setup: draft cannot run, confirmation activates, schedule edits need no re-confirmation', async () => {
    const settings = defaultSettings();
    for (const m of suggestMapping(HEADERS)) if (m.target) settings.columnMapping[m.header.toLowerCase().replace(/[^a-z0-9]/g, '')] = m.target;
    settings.photo.folderPath = path.join(tmp, 'photo-src');
    const saved = await saveSettings(settings, { id: ADMIN.userId, name: ADMIN.userName }, { allowMaterial: true });
    assert.equal(saved.record.status, 'DRAFT');
    const job = await enqueueJob({ buffer: await xlsx(makeEmployees(1, 1)), fileName: 'xs-test-draft.xlsx', trigger: 'UPLOAD', actor: ADMIN });
    assert.equal(await drainQueue(), 0, 'nothing runs before confirmation');
    await exec(`DELETE FROM excel_sync_job WHERE job_ref = ?`, [job.job.job_ref]);
    const active = await confirmConfig({ id: ADMIN.userId, name: ADMIN.userName });
    assert.equal(active.status, 'ACTIVE');
    const sched = { ...active.settings, schedule: { ...active.settings.schedule, mode: 'MANUAL' as const } };
    const again = await saveSettings(sched, { id: 'admin', name: 'Admin' }, { allowMaterial: false });
    assert.equal(again.record.status, 'ACTIVE', 'schedule-only edits keep the configuration active');
    await assert.rejects(
      saveSettings({ ...sched, policies: { ...sched.policies, sensitiveChanges: 'AUTO' } }, { id: 'admin', name: 'Admin' }, { allowMaterial: false }),
      /Super Admin/
    );
  });

  const base = makeEmployees(1, 100);

  await test('Initial sync creates 100 employee profiles with mapped locations and no login accounts', async () => {
    const { job } = await runFile(await xlsx(base), 'xs-test-initial.xlsx');
    assert.equal(job.status, 'COMPLETED', job.error_message || '');
    assert.equal(Number(job.created_rows), 100);
    assert.equal(await countTestEmployees(), 100);
    const e = await q1<any>(`SELECT e.*, l.code AS loc FROM employee e JOIN location l ON l.id = e.locationId WHERE employeeCode = ?`, [`${PREFIX}004`]);
    assert.equal(e.loc, 'DAV');
    assert.equal(e.fatherName, 'Father4 Rao');
    if ('role' in e) assert.equal(e.role, 'EMPLOYEE'); // the local SQLite schema has no role column
    assert.equal(e.status, 'ACTIVE');
    const logins = await q1<any>(`SELECT COUNT(*) AS c FROM user WHERE email LIKE 'xs.test%'`);
    assert.equal(Number(logins.c), 0);
    const audit = await q1<any>(`SELECT COUNT(*) AS c FROM employee_field_change WHERE source_ref = ? AND field_name = '*'`, [job.job_ref]);
    assert.equal(Number(audit.c), 100, 'creation is recorded in the field history');
  });

  await test('Scenario 1: re-importing 100 existing employees creates no duplicates', async () => {
    const reordered = [...base].reverse();
    const { job } = await runFile(await xlsx(reordered), 'xs-test-existing.xlsx', { full: true });
    assert.equal(job.status, 'COMPLETED', job.error_message || '');
    assert.equal(Number(job.created_rows), 0);
    assert.equal(Number(job.unchanged_rows), 100);
    assert.equal(await countTestEmployees(), 100);
  });

  const withNew = [...base, ...makeEmployees(101, 10)];
  await test('Scenario 2: 10 new rows create exactly 10 new profiles', async () => {
    const { job } = await runFile(await xlsx(withNew), 'xs-test-plus10.xlsx');
    assert.equal(Number(job.created_rows), 10);
    assert.equal(Number(job.unchanged_rows), 100, 'unchanged rows are skipped incrementally');
    assert.equal(await countTestEmployees(), 110);
  });

  await test('Scenario 3: 20 modified rows update only the changed field; sensitive changes wait for approval', async () => {
    const before = await q1<any>(`SELECT updatedAt, phone FROM employee WHERE employeeCode = ?`, [`${PREFIX}050`]);
    const modified = withNew.map((e, i) => (i < 20 ? { ...e, desig: 'Senior Sales Executive' } : e));
    modified[0] = { ...modified[0], pf: 'KN/BGM/NEW-0001' };
    const { job } = await runFile(await xlsx(modified), 'xs-test-modified.xlsx');
    assert.equal(Number(job.updated_rows), 20, `updated=${job.updated_rows}`);
    const changes = await q<any>(`SELECT field_name, COUNT(*) AS c FROM employee_field_change WHERE source_ref = ? GROUP BY field_name`, [job.job_ref]);
    assert.deepEqual(changes.map((c) => [c.field_name, Number(c.c)]), [['designation', 20]]);
    const e1 = await q1<any>(`SELECT designation, pfNo FROM employee WHERE employeeCode = ?`, [`${PREFIX}001`]);
    assert.equal(e1.designation, 'Senior Sales Executive');
    assert.equal(e1.pfNo, 'KN/BGM/100001', 'PF number not changed before approval');
    const pending = await q<any>(`SELECT * FROM excel_sync_pending_change WHERE job_ref = ?`, [job.job_ref]);
    assert.equal(pending.length, 1);
    assert.equal(pending[0].reason, 'SENSITIVE_FIELD');
    assert.ok(!String(pending[0].new_value_masked).includes('NEW-0001') || String(pending[0].new_value_masked).startsWith('X'));
    const after = await q1<any>(`SELECT updatedAt, phone FROM employee WHERE employeeCode = ?`, [`${PREFIX}050`]);
    assert.equal(String(after.updatedAt), String(before.updatedAt), 'untouched employees are not rewritten');
    const decided = await decidePending([pending[0].id], 'APPROVED', { id: 'hrm', name: 'HR Manager' });
    assert.equal(decided.applied, 1);
    assert.equal((await q1<any>(`SELECT pfNo FROM employee WHERE employeeCode = ?`, [`${PREFIX}001`])).pfNo, 'KN/BGM/NEW-0001');
  });

  let current = withNew.map((e, i) => (i < 20 ? { ...e, desig: 'Senior Sales Executive' } : e));
  current[0] = { ...current[0], pf: 'KN/BGM/NEW-0001' };

  await test('Scenario 4: an employee removed from the source file is not deleted or deactivated', async () => {
    const without = current.filter((e) => e.code !== `${PREFIX}007`);
    const { job } = await runFile(await xlsx(without), 'xs-test-removed.xlsx');
    assert.ok(['COMPLETED', 'COMPLETED_WITH_ERRORS'].includes(job.status));
    const e = await q1<any>(`SELECT status FROM employee WHERE employeeCode = ?`, [`${PREFIX}007`]);
    assert.equal(e?.status, 'ACTIVE');
    assert.ok(Number(job.absent_rows) >= 1, 'absence is reported for information');
    assert.equal(await countTestEmployees(), 110);
  });

  await test('Scenario 5: the same file uploaded twice is processed only once', async () => {
    const buf = await xlsx(current, (wb) => wb.addWorksheet('Notes').addRow(['dup check']));
    const first = await runFile(buf, 'xs-test-dup.xlsx');
    assert.equal(first.job.status, 'COMPLETED');
    const second = await enqueueJob({ buffer: buf, fileName: 'xs-test-dup-again.xlsx', trigger: 'UPLOAD', actor: ADMIN });
    assert.equal(second.duplicate, true);
    assert.equal(second.job.status, 'DUPLICATE');
    assert.equal(second.job.duplicate_of, first.job.job_ref);
    assert.equal(await drainQueue(), 0);
  });

  await test('Scenario 6: rows without Employee ID are reported with row numbers and do not touch the database', async () => {
    const bad = [...current, { ...makeEmployees(150, 1)[0], code: '' }, { ...makeEmployees(151, 1)[0], code: 'AB-12' }, { ...makeEmployees(152, 1)[0], code: `${PREFIX}152`, mobile: '12345' }];
    const { job } = await runFile(await xlsx(bad), 'xs-test-missing-id.xlsx');
    assert.equal(job.status, 'COMPLETED_WITH_ERRORS');
    assert.equal(Number(job.failed_rows), 3);
    const errs = await q<any>(`SELECT * FROM excel_sync_row_error WHERE job_ref = ? ORDER BY row_no`, [job.job_ref]);
    assert.deepEqual(errs.map((e) => e.error_code), ['MISSING_ID', 'INVALID_ID', 'INVALID_MOBILE']);
    assert.equal(Number(errs[0].row_no), 113, 'Excel row number (title + header + 110 rows + 1)');
    assert.ok(errs.every((e) => e.suggestion));
    assert.equal(await countTestEmployees(), 110);

    // Correct the mobile number and retry only that row.
    await correctError(errs[2].id, { mobile_number: '9876500152' }, 'HR Exec');
    const retry = await retryErrors([errs[2].id], ADMIN);
    assert.ok(retry);
    await drainQueue();
    const rjob = await lastJob(retry!.job.job_ref);
    assert.equal(Number(rjob.created_rows), 1, rjob.error_message || '');
    assert.equal((await q1<any>(`SELECT status FROM excel_sync_row_error WHERE id = ?`, [errs[2].id])).status, 'RESOLVED');
    assert.equal(await countTestEmployees(), 111);
  });

  await test('Identity conflict: an ID arriving with a different person\'s name is held, not overwritten', async () => {
    const conflicting = current.map((e) => (e.code === `${PREFIX}030` ? { ...e, name: 'Suresh Patil' } : e));
    const { job } = await runFile(await xlsx(conflicting), 'xs-test-conflict.xlsx');
    assert.equal(Number(job.conflict_rows), 1);
    assert.equal((await q1<any>(`SELECT fullName FROM employee WHERE employeeCode = ?`, [`${PREFIX}030`])).fullName, 'Test30 Kumar');
    const err = await q1<any>(`SELECT error_code FROM excel_sync_row_error WHERE job_ref = ?`, [job.job_ref]);
    assert.equal(err.error_code, 'IDENTITY_CONFLICT');
  });

  await test('Duplicate Employee IDs inside one file are all rejected', async () => {
    const dup = [...current, { ...current[5], name: 'Test6 Kumar', mobile: '9000000006', email: 'other6@bsc-test.example' }];
    const { job } = await runFile(await xlsx(dup), 'xs-test-dupid.xlsx', { full: true });
    const errs = await q<any>(`SELECT error_code FROM excel_sync_row_error WHERE job_ref = ?`, [job.job_ref]);
    assert.equal(errs.filter((e) => e.error_code === 'DUPLICATE_ID').length, 2);
  });

  await test('Scenario 7: a photo named by Employee ID updates that profile; unrelated photos are rejected', async () => {
    const img = await sharp({ create: { width: 300, height: 400, channels: 3, background: { r: 20, g: 70, b: 160 } } }).jpeg().toBuffer();
    const before = await q1<any>(`SELECT id, photoUrl FROM employee WHERE employeeCode = ?`, [`${PREFIX}010`]);
    const res = await syncEmployeePhoto({ buffer: img, sourceName: `${PREFIX}010_photo.jpg`, source: 'BULK_UPLOAD', actor: { userId: 'hr', userName: 'HR' } });
    assert.equal(res.status, 'UPDATED', res.message);
    const after = await q1<any>(`SELECT photoUrl FROM employee WHERE employeeCode = ?`, [`${PREFIX}010`]);
    assert.notEqual(after.photoUrl, before.photoUrl);
    assert.match(after.photoUrl, new RegExp(`/api/employees/${before.id}/photo\\?v=`));
    assert.ok(storedPhotoPath(`${PREFIX}010`, 'avatar') && storedPhotoPath(`${PREFIX}010`, 'thumb'));
    const meta = await sharp(storedPhotoPath(`${PREFIX}010`, 'thumb')!).metadata();
    assert.equal(meta.width, 160);
    const same = await syncEmployeePhoto({ buffer: img, sourceName: `${PREFIX}010.jpg`, source: 'BULK_UPLOAD', actor: { userId: 'hr', userName: 'HR' } });
    assert.equal(same.status, 'UNCHANGED');
    const unknown = await syncEmployeePhoto({ buffer: img, sourceName: 'ravi_kumar.jpg', source: 'BULK_UPLOAD', actor: { userId: 'hr', userName: 'HR' } });
    assert.equal(unknown.status, 'REJECTED');
    const notImage = await syncEmployeePhoto({ buffer: Buffer.from('not an image at all, just text'), sourceName: `${PREFIX}011.jpg`, source: 'BULK_UPLOAD', actor: { userId: 'hr', userName: 'HR' } });
    assert.equal(notImage.status, 'REJECTED');
    // ZIP bulk upload
    const JSZip = (await import('jszip')).default;
    const zip = new JSZip();
    zip.file(`${PREFIX}012.png`, await sharp(img).png().toBuffer());
    zip.file(`${PREFIX}999.png`, await sharp(img).png().toBuffer());
    const results = await syncPhotoUpload(await zip.generateAsync({ type: 'nodebuffer' }), 'photos.zip', { userId: 'hr', userName: 'HR' }, 'REPLACE');
    assert.deepEqual(results.map((r) => r.status).sort(), ['REJECTED', 'UPDATED']);
    // Excel photo reference column, resolved inside the configured photo folder
    fs.mkdirSync(path.join(tmp, 'photo-src'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'photo-src', 'p013.jpg'), img);
    const withRef = current.map((e) => (e.code === `${PREFIX}013` ? { ...e, photo: '..\\..\\p013.jpg' } : e));
    const { job } = await runFile(await xlsx(withRef), 'xs-test-photoref.xlsx');
    assert.equal(Number(job.photos_synced), 1);
    assert.ok(storedPhotoPath(`${PREFIX}013`, 'avatar'));
  });

  await test('Scenario 8: a location change moves the employee in location-scoped dashboards and lists', async () => {
    const shi = await q1<any>(`SELECT id FROM location WHERE code = 'SHI'`);
    const bel = await q1<any>(`SELECT id FROM location WHERE code = 'BEL'`);
    const beforeShi = (await dashboard(shi.id)).cards.totalEmployees;
    const moved = current.map((e) => (e.code === `${PREFIX}003` ? { ...e, branch: 'Shivamogga' } : e)); // 003 was BEL (3 % 3 = 0)
    const { job } = await runFile(await xlsx(moved), 'xs-test-location.xlsx');
    assert.equal(Number(job.updated_rows), 1);
    const e = await q1<any>(`SELECT locationId FROM employee WHERE employeeCode = ?`, [`${PREFIX}003`]);
    assert.equal(e.locationId, shi.id);
    assert.equal((await dashboard(shi.id)).cards.totalEmployees, beforeShi + 1);
    const belList = await listMasterData({ locationId: bel.id, search: `${PREFIX}003` }, false);
    assert.equal(belList.total, 0);
    const shiList = await listMasterData({ locationId: shi.id, search: `${PREFIX}003` }, false);
    assert.equal(shiList.total, 1);
    current = moved;
  });

  await test('Scenario 9: a job interrupted mid-way resumes without duplicating employees', async () => {
    const big = [...current, ...makeEmployees(200, 500)].map((e) => ({ ...e, email: e.email }));
    const res = await enqueueJob({ buffer: await xlsx(big), fileName: 'xs-test-interrupt.xlsx', trigger: 'UPLOAD', actor: ADMIN });
    // Run the worker in a separate process and kill it once the first chunk is committed.
    const child = spawn(process.execPath, ['--import', 'tsx', childScript], {
      cwd: repoRoot, env: { ...process.env }, stdio: 'ignore',
    });
    let progressed = false;
    for (let i = 0; i < 2000 && !progressed; i++) {
      await new Promise((r) => setTimeout(r, 15));
      const j = await lastJob(res.job.job_ref);
      progressed = Number(j?.progress_chunk || 0) >= 1 && j.status === 'RUNNING';
      if (j && j.status === 'COMPLETED') break;
    }
    child.kill('SIGKILL');
    assert.ok(progressed, 'the child worker committed at least one chunk');
    await new Promise((r) => setTimeout(r, 300));
    const mid = await lastJob(res.job.job_ref);
    assert.equal(mid.status, 'RUNNING', 'the killed job is left RUNNING');
    const createdBefore = await countTestEmployees();
    assert.ok(createdBefore < 611, `interrupted part-way (${createdBefore})`);
    assert.equal(await recoverStaleJobs(true), 1);
    await drainQueue();
    const done = await lastJob(res.job.job_ref);
    assert.equal(done.status, 'COMPLETED', done.error_message || '');
    assert.equal(Number(done.attempts), 2);
    assert.equal(await countTestEmployees(), 611);
    const dupes = await q1<any>(`SELECT COUNT(*) AS c FROM (SELECT employeeCode FROM employee GROUP BY employeeCode HAVING COUNT(*) > 1) d`);
    assert.equal(Number(dupes.c), 0);
    assert.equal(Number(done.created_rows), 500, `created=${done.created_rows}`);
  });

  const sourceDir = path.join(tmp, 'source');
  const ageFile = (file: string, secondsAgo: number) => {
    const t = new Date(Date.now() - secondsAgo * 1000);
    fs.utimesSync(file, t, t);
  };
  async function waitForJob(where: string, params: any[], ms = 120_000): Promise<any> {
    const until = Date.now() + ms;
    for (;;) {
      const j = await q1<any>(`SELECT * FROM excel_sync_job WHERE ${where} ORDER BY created_at DESC LIMIT 1`, params);
      if (j && !['QUEUED', 'RUNNING'].includes(j.status)) return j;
      if (Date.now() > until) throw new Error(`job did not finish (${j?.status ?? 'not queued'})`);
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  await test('Folder watch: a new file is picked up once it is completely written, and only once', async () => {
    fs.mkdirSync(sourceDir, { recursive: true });
    const cfg = await loadConfig();
    const st = structuredClone(cfg.settings);
    st.source = { type: 'FOLDER', folderPath: sourceDir, filePattern: '*.xlsx' };
    st.schedule = { ...st.schedule, mode: 'MANUAL', watchFolder: true };
    const saved = await saveSettings(st, { id: ADMIN.userId, name: ADMIN.userName }, { allowMaterial: true });
    assert.equal(saved.record.status, 'DRAFT', 'changing the source needs re-confirmation');
    await confirmConfig({ id: ADMIN.userId, name: ADMIN.userName });

    const before = await countTestEmployees();
    const file = path.join(sourceDir, 'master.xlsx');
    fs.writeFileSync(file, await xlsx([...current, ...makeEmployees(700, 5)]));
    ageFile(file, 30);
    assert.deepEqual(await scanSourceFolder('WATCH'), [], 'first sighting only records the file size');
    const queued = await scanSourceFolder('WATCH');
    assert.equal(queued.length, 1, 'unchanged on the second look → queued');
    await drainQueue();
    const job = await lastJob(queued[0]);
    assert.equal(job.trigger_type, 'WATCH');
    assert.equal(job.status, 'COMPLETED', job.error_message || '');
    assert.equal(await countTestEmployees(), before + 5);
    assert.deepEqual(await scanSourceFolder('WATCH'), [], 'the same file is never queued twice');
  });

  await test('Folder watch: an unreadable file is not re-queued on every scan', async () => {
    const bad = path.join(sourceDir, 'broken.xlsx');
    fs.writeFileSync(bad, Buffer.from('this is not a spreadsheet'.repeat(20)));
    ageFile(bad, 30);
    await scanSourceFolder('WATCH');
    const first = await scanSourceFolder('WATCH');
    assert.equal(first.length, 1);
    await drainQueue();
    assert.equal((await lastJob(first[0])).status, 'FAILED');
    assert.deepEqual(await scanSourceFolder('WATCH'), [], 'a recently failed file is not retried automatically');
    assert.deepEqual(await scanSourceFolder('WATCH'), []);
    // Sync Now (retryFailed) does retry it at once — the newest file in the folder is the broken one.
    const manual = await scanSourceFolder('SCHEDULE', { requireStable: false, retryFailed: true });
    assert.equal(manual.length, 1);
    await drainQueue();
    const retried = await lastJob(manual[0]);
    assert.equal(retried.status, 'FAILED');
    assert.match(String(retried.error_message), /not a valid Excel workbook/);
    fs.unlinkSync(bad);
  });

  await test('Scheduled synchronisation runs when due and schedules the next run', async () => {
    const cfg = await loadConfig();
    const st = structuredClone(cfg.settings);
    st.schedule = { ...st.schedule, mode: 'INTERVAL', intervalMinutes: 15, watchFolder: false };
    const saved = await saveSettings(st, { id: 'admin', name: 'Admin' }, { allowMaterial: false });
    assert.equal(saved.record.status, 'ACTIVE', 'a schedule change does not need re-confirmation');
    for (const f of fs.readdirSync(sourceDir)) ageFile(path.join(sourceDir, f), 120);
    const file = path.join(sourceDir, 'master-new.xlsx');
    fs.writeFileSync(file, await xlsx([...current, ...makeEmployees(700, 5), ...makeEmployees(710, 3)]));
    ageFile(file, 20);
    const before = await countTestEmployees();
    await markChecked({ nextRunAt: new Date(Date.now() - 1000) });
    const now = new Date();
    await schedulerTick(now);
    await drainQueue(); // the server's worker polls every few seconds; the test drains directly
    const job = await waitForJob(`trigger_type = 'SCHEDULE' AND source_name = ?`, ['master-new.xlsx']);
    assert.equal(job.status, 'COMPLETED', job.error_message || '');
    assert.equal(Number(job.created_rows), 3);
    assert.equal(await countTestEmployees(), before + 3);
    const after = await loadConfig();
    assert.ok(after.nextRunAt && after.nextRunAt.getTime() > now.getTime(), 'next run moved forward');
    const countScheduled = async () => Number((await q1<any>(`SELECT COUNT(*) AS c FROM excel_sync_job WHERE trigger_type = 'SCHEDULE'`)).c);
    const scheduledBefore = await countScheduled();
    await schedulerTick(new Date());
    assert.equal(await countScheduled(), scheduledBefore, 'not due again yet');
  });

  await test('Exports: XLSX/CSV/PDF with masking for non-privileged roles', async () => {
    const common = { report: 'master' as const, scope: 'active' as const, generatedBy: 'Test', search: undefined };
    const csv = await buildExport({ ...common, format: 'csv', showSensitive: false });
    const text = csv.buffer.toString('utf8');
    assert.ok(text.includes('Employee ID') && text.includes('Employee Name'));
    assert.ok(!text.includes('KN/BGM/NEW-0001'), 'PF numbers masked');
    const csvFull = await buildExport({ ...common, format: 'csv', showSensitive: true });
    assert.ok(csvFull.buffer.toString('utf8').includes('KN/BGM/NEW-0001'));
    const x = await buildExport({ ...common, format: 'xlsx', showSensitive: false, includePhotos: true, locationId: (await q1<any>(`SELECT id FROM location WHERE code='BEL'`)).id });
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(x.buffer as any);
    assert.equal(wb.getWorksheet('Employees')!.getRow(1).getCell(2).value, 'Employee ID');
    const pdf = await buildExport({ ...common, format: 'pdf', showSensitive: false, includePhotos: true });
    assert.equal(pdf.buffer.subarray(0, 4).toString(), '%PDF');
    const missing = await buildExport({ ...common, report: 'missing', format: 'csv', showSensitive: false });
    assert.ok(missing.buffer.toString('utf8').includes('Missing Information'));
    // Two attendance days for one employee must show up as 2 days present.
    const emp = await q1<any>(`SELECT id, locationId FROM employee WHERE employeeCode = ?`, [`${PREFIX}020`]);
    const attCols = await getTableColumns('attendance', pool);
    for (const day of ['2026-01-05', '2026-01-31']) {
      const row: Record<string, any> = {
        id: `xs-test-att-${day}`, employeeId: emp.id, locationId: emp.locationId, attendanceDate: day,
        actualLogin: new Date(`${day}T04:30:00Z`), punchIn: `${day}T10:00:00`, status: 'PRESENT', lateLoginSeconds: day.endsWith('31') ? 120 : 0,
        effectiveWorkingSeconds: 8 * 3600, createdAt: new Date(), updatedAt: new Date(),
      };
      const keys = Object.keys(row).filter((k) => attCols.has(k));
      await exec(`INSERT INTO attendance (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`, keys.map((k) => row[k]));
    }
    const att = await buildExport({ ...common, report: 'attendance', format: 'csv', showSensitive: false, month: '2026-01', search: `${PREFIX}020` });
    const attLines = att.buffer.toString('utf8').trim().split(/\r?\n/);
    const headers = attLines[0].replace(/^\uFEFF/, '').split(',').map((h) => h.replace(/"/g, ''));
    const values = attLines.find((l) => l.includes(`${PREFIX}020`))!.split(',').map((v) => v.replace(/"/g, ''));
    assert.equal(values[headers.indexOf('Days Present')], '2', attLines.join('\n'));
    if (attCols.has('lateLoginSeconds')) assert.equal(values[headers.indexOf('Late Days')], '1');
  });

  await test('Dashboard figures come from the database', async () => {
    const d = await dashboard(null);
    const total = await q1<any>(`SELECT COUNT(*) AS c FROM employee`);
    assert.equal(d.cards.totalEmployees, Number(total.c));
    assert.ok(d.cards.updatedEmployees >= 20);
    assert.ok(d.cards.failedRecords >= 1);
    assert.ok(d.recentJobs.length > 0);
    assert.equal((await loadConfig()).status, 'ACTIVE');
    assert.ok(d.sync.lastSuccessAt);
  });

  if (process.env.EXCEL_SYNC_TEST_KEEP !== '1') await cleanup();
  process.chdir(os.tmpdir());
  fs.rmSync(tmp, { recursive: true, force: true });

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  await (pool as any).end?.().catch?.(() => {});
  process.exit(failed.length ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
