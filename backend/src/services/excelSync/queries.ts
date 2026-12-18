/**
 * Read-side queries for the Excel Management screens. Everything is paginated
 * in SQL and limited to the caller's location when the role is location-bound.
 */
import { getTableColumns, pool } from '../../nativeDb.js';
import { clampInt, iso, maskSensitive, q, q1 } from './db.js';
import { loadConfig } from './settings.js';
import { SENSITIVE_FIELDS } from '../employeeImportService.js';

let employeeCols: Set<string> | null = null;
async function empCols(): Promise<Set<string>> {
  if (!employeeCols || employeeCols.size === 0) employeeCols = await getTableColumns('employee', pool);
  return employeeCols;
}
/** `e.col AS alias`, or `NULL AS alias` when a dev database lacks the column. */
async function col(name: string, alias = name): Promise<string> {
  return (await empCols()).has(name) ? `e.\`${name}\` AS \`${alias}\`` : `NULL AS \`${alias}\``;
}
async function has(name: string): Promise<boolean> {
  return (await empCols()).has(name);
}

/** Fields reported by the missing-information checks. */
export const MISSING_CHECKS: Array<{ key: string; label: string; columns: string[]; isDate?: boolean }> = [
  { key: 'mobile', label: 'Mobile Number', columns: ['phone'] },
  // Date columns are only ever NULL when empty; comparing them with '' is an error in strict MySQL.
  { key: 'dob', label: 'Date of Birth', columns: ['dateOfBirth'], isDate: true },
  { key: 'father', label: 'Father/Husband Name', columns: ['fatherName'] },
  { key: 'address', label: 'Address', columns: ['currentAddress', 'permanentAddress'] },
  { key: 'pincode', label: 'PIN Code', columns: ['pincode'] },
  { key: 'department', label: 'Department', columns: ['departmentId'] },
  { key: 'designation', label: 'Designation', columns: ['designation'] },
  { key: 'photo', label: 'Photograph', columns: ['photoUrl'] },
  { key: 'bank', label: 'Bank Account', columns: ['bankAccount'] },
];

async function missingCondition(check: (typeof MISSING_CHECKS)[number]): Promise<string | null> {
  const cols: string[] = [];
  for (const c of check.columns) if (await has(c)) cols.push(c);
  if (!cols.length) return null;
  // Missing = every alternative column is empty.
  return '(' + cols.map((c) => (check.isDate ? `e.\`${c}\` IS NULL` : `(e.\`${c}\` IS NULL OR e.\`${c}\` = '')`)).join(' AND ') + ')';
}

export async function missingFieldsOf(row: any): Promise<string[]> {
  const out: string[] = [];
  for (const chk of MISSING_CHECKS) {
    const cols: string[] = [];
    for (const c of chk.columns) if (await has(c)) cols.push(c);
    if (!cols.length) continue;
    if (cols.every((c) => row[c] === null || row[c] === undefined || row[c] === '')) out.push(chk.label);
  }
  return out;
}

export interface EmployeeFilter {
  locationId?: string | null;
  departmentId?: string;
  designation?: string;
  status?: string;
  scope?: 'all' | 'active' | 'inactive' | 'new' | 'updated' | 'missing';
  since?: Date;
  search?: string;
  missing?: string;
}

/** WHERE clause shared by the master-data list and the exports. */
export async function employeeWhere(f: EmployeeFilter): Promise<{ sql: string; params: any[] }> {
  const where: string[] = ['1=1'];
  const params: any[] = [];
  if (f.locationId) { where.push('e.locationId = ?'); params.push(f.locationId); }
  if (f.departmentId) { where.push('e.departmentId = ?'); params.push(f.departmentId); }
  if (f.designation) { where.push('LOWER(e.designation) = LOWER(?)'); params.push(f.designation); }
  if (f.status) { where.push('e.status = ?'); params.push(f.status); }
  const since = f.since || new Date(Date.now() - 30 * 86_400_000);
  switch (f.scope) {
    case 'active': where.push(`e.status = 'ACTIVE'`); break;
    case 'inactive': where.push(`e.status <> 'ACTIVE'`); break;
    case 'new': where.push('e.createdAt >= ?'); params.push(since); break;
    case 'updated':
      where.push(`e.employeeCode IN (SELECT employee_code FROM employee_field_change WHERE changed_at >= ? AND field_name <> '*')`);
      params.push(since);
      break;
    case 'missing': {
      const conds: string[] = [];
      for (const chk of MISSING_CHECKS) {
        const c = await missingCondition(chk);
        if (c) conds.push(c);
      }
      if (conds.length) where.push('(' + conds.join(' OR ') + ')');
      break;
    }
  }
  if (f.missing) {
    const chk = MISSING_CHECKS.find((m) => m.key === f.missing);
    const c = chk ? await missingCondition(chk) : null;
    if (c) where.push(c);
  }
  if (f.search) {
    const s = `%${f.search.trim().toLowerCase()}%`;
    where.push('(LOWER(e.employeeCode) LIKE ? OR LOWER(e.fullName) LIKE ? OR LOWER(COALESCE(e.phone, \'\')) LIKE ? OR LOWER(COALESCE(e.email, \'\')) LIKE ?)');
    params.push(s, s, s, s);
  }
  return { sql: where.join(' AND '), params };
}

export async function employeeSelect(): Promise<string> {
  const cols = await Promise.all([
    col('id'), col('employeeCode'), col('fullName'), col('fatherName'), col('gender'), col('dateOfBirth'), col('phone'), col('email'),
    col('company'), col('locationId'), col('departmentId'), col('team'), col('designation'), col('employmentType'), col('status'),
    col('joiningDate'), col('confirmationDate'), col('resignationDate'), col('exitDate'), col('currentAddress'), col('permanentAddress'),
    col('district'), col('state'), col('pincode'), col('pfNo'), col('uanNo'), col('esiNo'), col('bankName'), col('bankAccount'),
    col('bankIfsc'), col('panNumber'), col('photoUrl'), col('createdAt'), col('updatedAt'),
  ]);
  return `${cols.join(', ')}, l.code AS locationCode, l.name AS locationName, d.name AS departmentName,
    (SELECT s.name FROM section s WHERE s.id = ${(await has('sectionId')) ? 'e.sectionId' : 'NULL'}) AS sectionName,
    rs.synced_at AS lastSyncedAt`;
}

const FROM = `FROM employee e
  LEFT JOIN location l ON l.id = e.locationId
  LEFT JOIN department d ON d.id = e.departmentId
  LEFT JOIN excel_sync_row_state rs ON rs.employee_code = e.employeeCode`;

const SORTS: Record<string, string> = {
  code: 'e.employeeCode', name: 'e.fullName', location: 'l.code', joining: 'e.joiningDate', updated: 'e.updatedAt', status: 'e.status',
};

export async function listMasterData(f: EmployeeFilter & { page?: number; limit?: number; sort?: string; dir?: string }, showSensitive: boolean) {
  const page = clampInt(f.page, 1, 100_000, 1);
  const limit = clampInt(f.limit, 5, 200, 25);
  const { sql, params } = await employeeWhere(f);
  const order = `${SORTS[f.sort || 'code'] || SORTS.code} ${f.dir === 'desc' ? 'DESC' : 'ASC'}`;
  const [count]: any[] = await q(`SELECT COUNT(*) AS c ${FROM} WHERE ${sql}`, params);
  const rows = await q<any>(`SELECT ${await employeeSelect()} ${FROM} WHERE ${sql} ORDER BY ${order} LIMIT ? OFFSET ?`, [...params, limit, (page - 1) * limit]);
  const out: any[] = [];
  for (const r of rows) {
    const missing = await missingFieldsOf(r);
    out.push({
      ...r,
      dateOfBirth: iso(r.dateOfBirth)?.slice(0, 10) || null,
      joiningDate: iso(r.joiningDate)?.slice(0, 10) || null,
      exitDate: iso(r.exitDate)?.slice(0, 10) || null,
      resignationDate: iso(r.resignationDate)?.slice(0, 10) || null,
      confirmationDate: iso(r.confirmationDate)?.slice(0, 10) || null,
      bankAccount: showSensitive ? r.bankAccount : maskSensitive(r.bankAccount),
      panNumber: showSensitive ? r.panNumber : maskSensitive(r.panNumber),
      uanNo: showSensitive ? r.uanNo : maskSensitive(r.uanNo),
      pfNo: showSensitive ? r.pfNo : maskSensitive(r.pfNo),
      esiNo: showSensitive ? r.esiNo : maskSensitive(r.esiNo),
      hasPhoto: Boolean(r.photoUrl),
      missing,
      lastSyncedAt: iso(r.lastSyncedAt),
      updatedAt: iso(r.updatedAt),
      createdAt: iso(r.createdAt),
    });
  }
  return { employees: out, total: Number(count?.c || 0), page, limit };
}

export async function dashboard(locationId: string | null) {
  const since = new Date(Date.now() - 30 * 86_400_000);
  const locSql = locationId ? ' AND e.locationId = ?' : '';
  const locParams = locationId ? [locationId] : [];

  const [totals]: any[] = await q(
    `SELECT COUNT(*) AS total, SUM(CASE WHEN e.status = 'ACTIVE' THEN 1 ELSE 0 END) AS active,
            SUM(CASE WHEN e.createdAt >= ? THEN 1 ELSE 0 END) AS newEmployees
     FROM employee e WHERE 1=1${locSql}`,
    [since, ...locParams]
  );
  const [updated]: any[] = await q(
    `SELECT COUNT(DISTINCT c.employee_code) AS n FROM employee_field_change c
     ${locationId ? 'JOIN employee e ON e.employeeCode = c.employee_code' : ''}
     WHERE c.changed_at >= ? AND c.field_name <> '*'${locSql}`,
    [since, ...locParams]
  );
  const [pending]: any[] = await q(`SELECT COUNT(*) AS n FROM excel_sync_pending_change WHERE status = 'PENDING'`);
  const [queued]: any[] = await q(`SELECT COUNT(*) AS n FROM excel_sync_job WHERE status IN ('QUEUED','RUNNING')`);
  const [failed]: any[] = await q(`SELECT COUNT(*) AS n FROM excel_sync_row_error WHERE status IN ('OPEN','CORRECTED','RETRYING')`);

  const config = await loadConfig();
  const running = await q1<any>(`SELECT * FROM excel_sync_job WHERE status IN ('RUNNING','QUEUED') ORDER BY created_at DESC LIMIT 1`);
  const recentJobs = await q<any>(`SELECT * FROM excel_sync_job ORDER BY created_at DESC LIMIT 8`);
  const activity = await q<any>(
    `SELECT c.* FROM employee_field_change c ${locationId ? 'JOIN employee e ON e.employeeCode = c.employee_code WHERE e.locationId = ?' : ''}
     ORDER BY c.changed_at DESC LIMIT 12`,
    locParams
  );
  const errors = await q<any>(`SELECT id, job_ref, sheet_name, row_no, employee_code, employee_name, field_name, error_code, message, created_at
                               FROM excel_sync_row_error WHERE status IN ('OPEN','CORRECTED') ORDER BY created_at DESC LIMIT 6`);
  const locations = await q<any>(
    `SELECT l.id, l.code, l.name,
       (SELECT COUNT(*) FROM employee e WHERE e.locationId = l.id) AS total,
       (SELECT COUNT(*) FROM employee e WHERE e.locationId = l.id AND e.status = 'ACTIVE') AS active,
       (SELECT COUNT(*) FROM employee e WHERE e.locationId = l.id AND e.createdAt >= ?) AS created30,
       (SELECT COUNT(DISTINCT c.employee_code) FROM employee_field_change c JOIN employee e ON e.employeeCode = c.employee_code
          WHERE e.locationId = l.id AND c.changed_at >= ? AND c.field_name <> '*') AS updated30,
       (SELECT COUNT(*) FROM excel_sync_row_error x WHERE x.location_code = l.code AND x.status IN ('OPEN','CORRECTED')) AS openErrors
     FROM location l WHERE l.status <> 'ARCHIVED' ${locationId ? 'AND l.id = ?' : ''} ORDER BY l.code`,
    [since, since, ...locParams]
  );

  return {
    cards: {
      totalEmployees: Number(totals?.total || 0),
      activeEmployees: Number(totals?.active || 0),
      newEmployees: Number(totals?.newEmployees || 0),
      updatedEmployees: Number(updated?.n || 0),
      pendingRecords: Number(pending?.n || 0),
      queuedJobs: Number(queued?.n || 0),
      failedRecords: Number(failed?.n || 0),
    },
    sync: {
      status: config.status,
      scheduleMode: config.settings.schedule.mode,
      watchFolder: config.settings.schedule.watchFolder,
      sourceType: config.settings.source.type,
      lastSuccessAt: config.lastSuccessAt?.toISOString() ?? null,
      lastCheckedAt: config.lastCheckedAt?.toISOString() ?? null,
      nextRunAt: config.nextRunAt?.toISOString() ?? null,
      confirmedAt: config.confirmedAt,
      confirmedByName: config.confirmedByName,
      runningJob: running ? jobView(running) : null,
    },
    recentJobs: recentJobs.map(jobView),
    activity: activity.map(changeView),
    errors: errors.map((e) => ({ ...e, created_at: iso(e.created_at) })),
    locations: locations.map((l) => ({
      ...l, total: Number(l.total), active: Number(l.active), created30: Number(l.created30), updated30: Number(l.updated30), openErrors: Number(l.openErrors),
    })),
    windowDays: 30,
  };
}

export function jobView(j: any) {
  let summary: any = null;
  try { summary = j.summary_json ? JSON.parse(j.summary_json) : null; } catch { /* ignore */ }
  let sheets: any = null;
  try { sheets = j.sheets_json ? JSON.parse(j.sheets_json) : null; } catch { /* ignore */ }
  return {
    jobRef: j.job_ref, trigger: j.trigger_type, sourceName: j.source_name, fileSize: Number(j.file_size || 0),
    fingerprint: j.file_fingerprint, status: j.status, fullResync: Boolean(Number(j.full_resync)), attempts: Number(j.attempts || 0),
    progressChunk: Number(j.progress_chunk || 0), totalChunks: Number(j.total_chunks || 0), totalRows: Number(j.total_rows || 0),
    created: Number(j.created_rows || 0), updated: Number(j.updated_rows || 0), unchanged: Number(j.unchanged_rows || 0),
    failed: Number(j.failed_rows || 0), pending: Number(j.pending_rows || 0), conflicts: Number(j.conflict_rows || 0),
    skipped: Number(j.skipped_rows || 0), absent: Number(j.absent_rows || 0), photos: Number(j.photos_synced || 0),
    duplicateOf: j.duplicate_of || null, errorMessage: j.error_message || null, requestedByName: j.requested_by_name,
    startedAt: iso(j.started_at), finishedAt: iso(j.finished_at), durationMs: Number(j.duration_ms || 0), createdAt: iso(j.created_at),
    summary, sheets,
  };
}

function changeView(c: any) {
  return {
    id: c.id, employeeId: c.employee_id, employeeCode: c.employee_code, employeeName: c.employee_name, field: c.field_name,
    oldValue: c.old_value, newValue: c.new_value, source: c.source, sourceRef: c.source_ref, changedByName: c.changed_by_name,
    changedAt: iso(c.changed_at),
  };
}

export async function listJobs(f: { status?: string; trigger?: string; search?: string; page?: number; limit?: number }) {
  const page = clampInt(f.page, 1, 100_000, 1);
  const limit = clampInt(f.limit, 5, 100, 20);
  const where = ['1=1'];
  const params: any[] = [];
  if (f.status) { where.push('status = ?'); params.push(f.status); }
  if (f.trigger) { where.push('trigger_type = ?'); params.push(f.trigger); }
  if (f.search) {
    where.push('(LOWER(job_ref) LIKE ? OR LOWER(source_name) LIKE ? OR LOWER(COALESCE(requested_by_name, \'\')) LIKE ? OR file_fingerprint LIKE ?)');
    const s = `%${f.search.toLowerCase()}%`;
    params.push(s, s, s, s);
  }
  const [count]: any[] = await q(`SELECT COUNT(*) AS c FROM excel_sync_job WHERE ${where.join(' AND ')}`, params);
  const rows = await q(`SELECT * FROM excel_sync_job WHERE ${where.join(' AND ')} ORDER BY created_at DESC LIMIT ? OFFSET ?`, [...params, limit, (page - 1) * limit]);
  return { jobs: rows.map(jobView), total: Number(count?.c || 0), page, limit };
}

export async function listErrors(f: { status?: string; jobRef?: string; code?: string; search?: string; page?: number; limit?: number }) {
  const page = clampInt(f.page, 1, 100_000, 1);
  const limit = clampInt(f.limit, 5, 200, 25);
  const where = ['1=1'];
  const params: any[] = [];
  if (f.status === 'OPEN') where.push(`status IN ('OPEN','CORRECTED')`);
  else if (f.status) { where.push('status = ?'); params.push(f.status); }
  if (f.jobRef) { where.push('job_ref = ?'); params.push(f.jobRef); }
  if (f.code) { where.push('error_code = ?'); params.push(f.code); }
  if (f.search) {
    const s = `%${f.search.toLowerCase()}%`;
    where.push('(LOWER(COALESCE(employee_code, \'\')) LIKE ? OR LOWER(COALESCE(employee_name, \'\')) LIKE ? OR LOWER(COALESCE(message, \'\')) LIKE ?)');
    params.push(s, s, s);
  }
  const [count]: any[] = await q(`SELECT COUNT(*) AS c FROM excel_sync_row_error WHERE ${where.join(' AND ')}`, params);
  const rows = await q<any>(`SELECT * FROM excel_sync_row_error WHERE ${where.join(' AND ')} ORDER BY created_at DESC, row_no ASC LIMIT ? OFFSET ?`, [...params, limit, (page - 1) * limit]);
  const codes = await q<any>(`SELECT error_code, COUNT(*) AS n FROM excel_sync_row_error WHERE status IN ('OPEN','CORRECTED') GROUP BY error_code ORDER BY n DESC`);
  return {
    errors: rows.map((r) => {
      let record: any = null;
      try { record = JSON.parse(r.record_json || 'null'); } catch { /* ignore */ }
      // Never send raw statutory values back to the browser.
      if (record?.values) for (const k of ['bank_account_reference', 'pan_number']) if (record.values[k]) record.values[k] = maskSensitive(record.values[k]);
      return {
        id: r.id, jobRef: r.job_ref, sheet: r.sheet_name, rowNo: Number(r.row_no), employeeCode: r.employee_code, employeeName: r.employee_name,
        locationCode: r.location_code, field: r.field_name, code: r.error_code, message: r.message, suggestion: r.suggestion, status: r.status,
        retryJobRef: r.retry_job_ref, resolvedBy: r.resolved_by, resolvedAt: iso(r.resolved_at), createdAt: iso(r.created_at), values: record?.values || {},
      };
    }),
    total: Number(count?.c || 0),
    page,
    limit,
    byCode: codes.map((c) => ({ code: c.error_code, count: Number(c.n) })),
  };
}

export async function listPending(f: { status?: string; page?: number; limit?: number }) {
  const page = clampInt(f.page, 1, 100_000, 1);
  const limit = clampInt(f.limit, 5, 200, 25);
  const status = f.status || 'PENDING';
  const [count]: any[] = await q(`SELECT COUNT(*) AS c FROM excel_sync_pending_change WHERE status = ?`, [status]);
  const rows = await q<any>(`SELECT * FROM excel_sync_pending_change WHERE status = ? ORDER BY created_at DESC LIMIT ? OFFSET ?`, [status, limit, (page - 1) * limit]);
  return {
    items: rows.map((p) => ({
      id: p.id, jobRef: p.job_ref, employeeId: p.employee_id, employeeCode: p.employee_code, employeeName: p.employee_name, field: p.field_name,
      oldValue: p.old_value_masked, newValue: SENSITIVE_FIELDS.has(p.field_name) ? p.new_value_masked : p.new_value, reason: p.reason,
      status: p.status, decidedByName: p.decided_by_name, decidedAt: iso(p.decided_at), note: p.decision_note, createdAt: iso(p.created_at),
    })),
    total: Number(count?.c || 0),
    page,
    limit,
  };
}

export async function listAudit(f: { search?: string; field?: string; source?: string; from?: string; to?: string; jobRef?: string; page?: number; limit?: number }, locationId: string | null) {
  const page = clampInt(f.page, 1, 100_000, 1);
  const limit = clampInt(f.limit, 5, 200, 30);
  const where = ['1=1'];
  const params: any[] = [];
  if (locationId) { where.push('c.employee_code IN (SELECT employeeCode FROM employee WHERE locationId = ?)'); params.push(locationId); }
  if (f.search) {
    const s = `%${f.search.toLowerCase()}%`;
    where.push('(LOWER(COALESCE(c.employee_code, \'\')) LIKE ? OR LOWER(COALESCE(c.employee_name, \'\')) LIKE ? OR LOWER(COALESCE(c.changed_by_name, \'\')) LIKE ?)');
    params.push(s, s, s);
  }
  if (f.field) { where.push('c.field_name = ?'); params.push(f.field); }
  if (f.source) { where.push('c.source = ?'); params.push(f.source); }
  if (f.jobRef) { where.push('c.source_ref = ?'); params.push(f.jobRef); }
  if (f.from) { where.push('c.changed_at >= ?'); params.push(new Date(`${f.from}T00:00:00+05:30`)); }
  if (f.to) { where.push('c.changed_at <= ?'); params.push(new Date(`${f.to}T23:59:59.999+05:30`)); }
  const [count]: any[] = await q(`SELECT COUNT(*) AS c FROM employee_field_change c WHERE ${where.join(' AND ')}`, params);
  const rows = await q(`SELECT c.* FROM employee_field_change c WHERE ${where.join(' AND ')} ORDER BY c.changed_at DESC LIMIT ? OFFSET ?`, [...params, limit, (page - 1) * limit]);
  const fields = await q<any>(`SELECT DISTINCT field_name FROM employee_field_change ORDER BY field_name LIMIT 100`);
  return { changes: rows.map(changeView), total: Number(count?.c || 0), page, limit, fields: fields.map((x) => x.field_name) };
}
