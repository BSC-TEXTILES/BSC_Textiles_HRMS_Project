/**
 * Excel synchronisation engine — turns a queued job into database changes.
 *
 *   source file ─► workbook reader ─► saved mapping ─► canonical records
 *        ─► whole-file identity checks (missing / malformed / duplicate IDs)
 *        ─► incremental filter (rows unchanged since the last sync are skipped)
 *        ─► chunks of CHUNK_SIZE rows, each:
 *              validateAndPreview  (the same validator as manual imports)
 *              sync policies       (uncertain match, identity conflict,
 *                                   sensitive fields, status/reactivation)
 *              executeImport       (one transaction per chunk; on a database
 *                                   failure the chunk is retried row by row so
 *                                   one bad row cannot block the others)
 *              field-level audit, row-state hashes, photos, live events
 *
 * Guarantees
 *  - Employee ID is the only automatic matching key; no record is overwritten
 *    on an uncertain match, and nothing is ever deleted or deactivated because
 *    it is absent from the source file.
 *  - Re-running a job (crash, restart, retry) cannot create duplicates: the
 *    validator re-reads the live database and turns already-created rows into
 *    no-op updates; row-state hashes skip rows this job already applied.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  IMPORT_COLUMN_KEYS,
  SENSITIVE_FIELDS,
  executeImport,
  validateAndPreview,
  type ImportActor,
  type PreviewResult,
  type PreviewRow,
} from '../employeeImportService.js';
import { toCsv } from '../employeeCsvService.js';
import { exec, iso, maskSensitive, newId, placeholders, q, q1, sha256, upsert } from './db.js';
import { emitEmployeesChanged, emitJob, emitStatsChanged, notifyRoles } from './events.js';
import { buildRecords, flagIdentityProblems, type CanonicalRecord, type SheetSummary } from './mapping.js';
import { resolveReferencedPhoto, syncEmployeePhoto } from './photoSync.js';
import { loadConfig, markChecked, type ExcelSyncSettings } from './settings.js';
import { extractEmbeddedImages, readWorkbook } from './workbookReader.js';

export const CHUNK_SIZE = 250;
export type Trigger = 'UPLOAD' | 'MANUAL' | 'SCHEDULE' | 'WATCH' | 'API' | 'RETRY';
export type JobStatus = 'QUEUED' | 'RUNNING' | 'COMPLETED' | 'COMPLETED_WITH_ERRORS' | 'FAILED' | 'DUPLICATE' | 'CANCELLED';

export interface JobActor {
  userId: string;
  userName: string;
  role: string;
  locationId: string | null;
}

const CLOSED_STATUSES = new Set(['INACTIVE', 'TERMINATED']);
const NAME_FIELDS = new Set(['firstName', 'middleName', 'lastName', 'fullName']);
/** Employee columns an approved pending change may write. */
const APPROVABLE_FIELDS = new Set([
  ...SENSITIVE_FIELDS, 'status', 'firstName', 'middleName', 'lastName', 'fullName', 'designation', 'phone', 'email',
  'alternatePhone', 'locationId', 'departmentId', 'sectionId', 'floorId', 'shiftId', 'dateOfBirth', 'joiningDate',
  'confirmationDate', 'resignationDate', 'exitDate', 'gender', 'fatherName', 'district', 'company', 'team', 'city', 'state',
  'pincode', 'currentAddress', 'permanentAddress', 'employmentType', 'employeeCategory', 'remarks', 'documentStatus',
  'photoReference', 'emergencyContactName', 'emergencyContactNumber', 'attendanceEligible',
]);
const DATE_FIELDS = new Set(['dateOfBirth', 'joiningDate', 'confirmationDate', 'resignationDate', 'exitDate']);
const BOOL_FIELDS = new Set(['pfApplicable', 'esiApplicable', 'attendanceEligible']);

export function storageRoot(): string {
  return path.resolve(process.env.EXCEL_SYNC_STORAGE_DIR || path.join(process.cwd(), 'storage', 'excel-sync'));
}

function newJobRef(): string {
  const d = new Date();
  const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  return `XS-${stamp}-${newId().replace(/-/g, '').slice(0, 8).toUpperCase()}`;
}

// ─────────────────────────────────────────────────────────────────────────────
// Queueing
// ─────────────────────────────────────────────────────────────────────────────

export interface EnqueueInput {
  buffer?: Buffer;
  fileName: string;
  trigger: Trigger;
  actor: JobActor;
  fullResync?: boolean;
  /** RETRY jobs carry corrected records instead of a file. */
  records?: CanonicalRecord[];
}

export interface EnqueueResult {
  job: any;
  duplicate: boolean;
  message: string;
}

export async function enqueueJob(input: EnqueueInput): Promise<EnqueueResult> {
  const now = new Date();
  const jobRef = newJobRef();
  let fingerprint: string;
  let storedPath: string | null = null;
  let payloadJson: string | null = null;
  let size = 0;

  if (input.records) {
    payloadJson = JSON.stringify(
      input.records.map((r) => ({ sheet: r.sheet, rowNo: r.rowNo, values: r.values, sourceErrorIds: r.sourceErrorIds || [] }))
    );
    fingerprint = sha256(`${jobRef}:${payloadJson}`);
  } else {
    if (!input.buffer?.length) throw Object.assign(new Error('The file is empty.'), { status: 400 });
    fingerprint = sha256(input.buffer);
    size = input.buffer.length;

    // Same bytes already waiting or running → hand back that job.
    const active: any = await q1(
      `SELECT * FROM excel_sync_job WHERE file_fingerprint = ? AND status IN ('QUEUED','RUNNING') ORDER BY created_at DESC LIMIT 1`,
      [fingerprint]
    );
    if (active) return { job: active, duplicate: true, message: `This file is already being processed as ${active.job_ref}.` };

    // Same bytes already imported → record the attempt, process nothing.
    if (!input.fullResync) {
      const done: any = await q1(
        `SELECT job_ref, finished_at FROM excel_sync_job WHERE file_fingerprint = ? AND status IN ('COMPLETED','COMPLETED_WITH_ERRORS')
         ORDER BY created_at DESC LIMIT 1`,
        [fingerprint]
      );
      if (done) {
        const message = `This exact file was already synchronised in ${done.job_ref}${done.finished_at ? ` on ${new Date(iso(done.finished_at) || now).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })}` : ''}. Nothing was imported again.`;
        await exec(
          `INSERT INTO excel_sync_job (id, job_ref, trigger_type, source_name, file_size, file_fingerprint, status, duplicate_of, error_message,
             requested_by, requested_by_name, actor_role, actor_location, started_at, finished_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'DUPLICATE', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [newId(), jobRef, input.trigger, input.fileName.slice(0, 500), size, fingerprint, done.job_ref, message,
            input.actor.userId, input.actor.userName, input.actor.role, input.actor.locationId, now, now, now, now]
        );
        const job = await q1('SELECT * FROM excel_sync_job WHERE job_ref = ?', [jobRef]);
        emitStatsChanged('duplicate');
        return { job, duplicate: true, message };
      }
    }

    const dir = storageRoot();
    await fs.promises.mkdir(dir, { recursive: true });
    const safeName = path.basename(input.fileName).replace(/[^A-Za-z0-9._-]+/g, '_').slice(-120) || 'source.xlsx';
    storedPath = path.join(dir, `${jobRef}__${safeName}`);
    await fs.promises.writeFile(storedPath, input.buffer);
  }

  await exec(
    `INSERT INTO excel_sync_job (id, job_ref, trigger_type, source_name, stored_path, file_size, file_fingerprint, status, full_resync,
       payload_json, requested_by, requested_by_name, actor_role, actor_location, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'QUEUED', ?, ?, ?, ?, ?, ?, ?, ?)`,
    [newId(), jobRef, input.trigger, input.fileName.slice(0, 500), storedPath, size, fingerprint, input.fullResync ? 1 : 0,
      payloadJson, input.actor.userId, input.actor.userName, input.actor.role, input.actor.locationId, now, now]
  );
  const job = await q1('SELECT * FROM excel_sync_job WHERE job_ref = ?', [jobRef]);
  emitJob(toJobEvent(job));
  emitStatsChanged('queued');
  return { job, duplicate: false, message: `Queued as ${jobRef}. Processing starts automatically.` };
}

export function toJobEvent(job: any) {
  return {
    jobRef: job.job_ref,
    status: job.status,
    trigger: job.trigger_type,
    sourceName: job.source_name,
    progressChunk: Number(job.progress_chunk || 0),
    totalChunks: Number(job.total_chunks || 0),
    totalRows: Number(job.total_rows || 0),
    created: Number(job.created_rows || 0),
    updated: Number(job.updated_rows || 0),
    unchanged: Number(job.unchanged_rows || 0),
    failed: Number(job.failed_rows || 0),
    pending: Number(job.pending_rows || 0),
    conflicts: Number(job.conflict_rows || 0),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Error messages → field + suggestion
// ─────────────────────────────────────────────────────────────────────────────

const FIELD_RE = new RegExp(`\\b(${[...IMPORT_COLUMN_KEYS].sort((a, b) => b.length - a.length).join('|')})\\b`);

export function classifyError(message: string): { code: string; field: string; suggestion: string } {
  const m = message.toLowerCase();
  const field = message.match(FIELD_RE)?.[1] || (m.includes('department') ? 'department' : m.includes('location') ? 'location_code' : '');
  const rules: Array<[RegExp, string, string]> = [
    [/immutable|belongs to a different employee/, 'IDENTITY_CONFLICT', 'The row matches an existing employee with a different Employee ID. Check which ID is correct; IDs are never changed automatically.'],
    [/several employees share/, 'AMBIGUOUS_MATCH', 'Supply the Employee ID so the row identifies exactly one employee.'],
    [/duplicate/, 'DUPLICATE', 'Keep exactly one row per employee (Employee ID, email and mobile must be unique).'],
    [/unknown location|location_code is required/, 'INVALID_LOCATION', 'Use a valid store code (e.g. BEL, DAV, SHI) or add a location value mapping in Synchronisation Settings.'],
    [/not authorised to import employees for location/, 'LOCATION_NOT_PERMITTED', 'Ask an Admin to import employees of other locations, or remove the row.'],
    [/unknown department|department .* does not exist/, 'INVALID_DEPARTMENT', 'Add a department value mapping or create the department at this location.'],
    [/unknown (floor|section|shift)/, 'INVALID_REFERENCE', 'Use a floor/section/shift that exists at the employee\'s location, or leave the cell blank.'],
    [/mobile_number/, 'INVALID_MOBILE', 'Enter a 10-digit mobile number (e.g. 9845012345); +91 and spaces are accepted.'],
    [/email/, 'INVALID_EMAIL', 'Correct the email address or leave the cell blank.'],
    [/not a valid date|cannot be earlier/, 'INVALID_DATE', 'Use YYYY-MM-DD or DD/MM/YYYY, or format the column as Date in Excel.'],
    [/first_name is required|last_name is required/, 'MISSING_NAME', 'Fill in the employee name.'],
    [/joining_date is required/, 'MISSING_JOINING_DATE', 'Add the Date of Joining — it is required for new employees.'],
    [/pincode/, 'INVALID_PINCODE', 'PIN code must be exactly 6 digits.'],
    [/aadhaar/, 'AADHAAR_NUMBER', 'Remove the Aadhaar number; only a verification status (VERIFIED/PENDING) may be imported.'],
    [/unknown employment_status/, 'INVALID_STATUS', 'Use Active, Inactive, On Leave or Terminated, or add a status value mapping.'],
    [/reactivat/, 'REACTIVATION', 'Reactivating a closed employee needs approval.'],
    [/no existing employee matches/, 'NOT_FOUND', 'Check the Employee ID.'],
  ];
  for (const [re, code, suggestion] of rules) if (re.test(m)) return { code, field, suggestion };
  return { code: 'VALIDATION', field, suggestion: 'Correct the value in the source file (or here) and retry the row.' };
}

// ─────────────────────────────────────────────────────────────────────────────
// Job execution
// ─────────────────────────────────────────────────────────────────────────────

interface Counters {
  created: number;
  updated: number;
  unchanged: number;
  failed: number;
  pending: number;
  conflicts: number;
  skipped: number;
  photos: number;
}

interface JobContext {
  job: any;
  jobRef: string;
  settings: ExcelSyncSettings;
  actor: ImportActor;
  counters: Counters;
  batchRefs: string[];
  warnings: string[];
  changedEmployeeIds: Set<string>;
}

function nameTokens(s: string): string[] {
  return String(s || '').toLowerCase().replace(/[^a-z\s]/g, ' ').split(/\s+/).filter(Boolean);
}

/** Overlap of name words (initials count). 1 = clearly the same person, 0 = no shared word. */
export function nameSimilarity(a: string, b: string): number {
  const A = nameTokens(a);
  const B = nameTokens(b);
  if (!A.length || !B.length) return 1;
  const matches = (x: string, ys: string[]) => ys.some((y) => y === x || (x.length === 1 && y.startsWith(x)) || (y.length === 1 && x.startsWith(y)));
  const shared = A.filter((x) => matches(x, B)).length;
  return shared / Math.min(A.length, B.length);
}

function normName(s: string): string {
  return String(s || '').replace(/\s+/g, ' ').trim();
}

export function recordHash(rec: CanonicalRecord): string {
  const sorted = Object.keys(rec.values).sort().map((k) => [k, rec.values[k]]);
  return sha256(JSON.stringify(sorted) + (rec.photo ? sha256(rec.photo.buffer) : ''));
}

async function recordError(ctx: JobContext, rec: CanonicalRecord, info: { code: string; field: string; message: string; suggestion: string }) {
  await exec(
    `INSERT INTO excel_sync_row_error (id, job_ref, sheet_name, row_no, employee_code, employee_name, location_code, field_name, error_code,
       message, suggestion, status, record_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'OPEN', ?, ?, ?)`,
    [
      newId(), ctx.jobRef, rec.sheet.slice(0, 191), rec.rowNo, (rec.values.employee_id || '').slice(0, 64) || null,
      (rec.values.full_name || [rec.values.first_name, rec.values.last_name].filter(Boolean).join(' ')).slice(0, 191) || null,
      (rec.values.location_code || '').slice(0, 64) || null, info.field || null, info.code, info.message, info.suggestion,
      JSON.stringify({ sheet: rec.sheet, rowNo: rec.rowNo, values: rec.values }), new Date(), new Date(),
    ]
  );
}

async function recordPending(ctx: JobContext, row: PreviewRow, field: string, from: string, to: string, reason: string) {
  const match = (row as any)._payload?.match;
  const sensitive = SENSITIVE_FIELDS.has(field);
  await exec(
    `INSERT INTO excel_sync_pending_change (id, job_ref, employee_id, employee_code, employee_name, field_name, old_value_masked, new_value,
       new_value_masked, reason, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?)`,
    [
      newId(), ctx.jobRef, match?.id || null, match?.employeeCode || row.employeeId || null, match?.fullName || row.employeeName || null,
      field, sensitive ? maskSensitive(from) : from, to, sensitive ? maskSensitive(to) : to, reason, new Date(),
    ]
  );
}

async function resolveSourceErrors(rec: CanonicalRecord, status: 'RESOLVED' | 'SUPERSEDED', actorName: string) {
  if (!rec.sourceErrorIds?.length) return;
  await exec(
    `UPDATE excel_sync_row_error SET status = ?, resolved_by = ?, resolved_at = ?, updated_at = ? WHERE id IN (${placeholders(rec.sourceErrorIds.length)})`,
    [status, actorName, new Date(), new Date(), ...rec.sourceErrorIds]
  );
}

type Outcome = 'CREATED' | 'UPDATED' | 'UNCHANGED' | 'FAILED' | 'CONFLICT' | 'PENDING' | 'SKIPPED';

/**
 * Apply sync policies to an UPDATE row in place. Returns the outcome when the
 * row must not be written, or null when it should go to executeImport.
 */
async function applyUpdatePolicies(ctx: JobContext, row: PreviewRow, rec: CanonicalRecord): Promise<Outcome | null> {
  const payload = (row as any)._payload;
  const match = payload?.match;
  const p = ctx.settings.policies;

  if (p.requireIdMatchForUpdate && payload?.matchReason !== 'employee_id') {
    await recordError(ctx, rec, {
      code: 'UNCERTAIN_MATCH',
      field: 'employee_id',
      message: `Matched ${match?.employeeCode} (${match?.fullName}) only by ${String(payload?.matchReason || 'a secondary key').replace(/_/g, ' ')}, not by Employee ID — not updated automatically`,
      suggestion: 'Put the correct Employee ID in the source row and retry. Records are never overwritten on an uncertain match.',
    });
    return 'CONFLICT';
  }

  // A full name arriving in one column: compare it as a whole instead of letting a
  // first/last split rewrite middle names that are already correct.
  const hasSplitNames = rec.values.first_name !== undefined || rec.values.last_name !== undefined;
  if (!hasSplitNames && rec.values.full_name !== undefined && match?.row) {
    row.changes = row.changes.filter((c) => !NAME_FIELDS.has(c.field));
    const desired = normName(rec.values.full_name);
    const current = normName(match.row.fullName);
    if (desired && desired.toLowerCase() !== current.toLowerCase()) {
      const parts = desired.split(' ');
      const push = (field: string, to: string) => {
        const from = normName(match.row[field] ?? '');
        if (from !== to) row.changes.push({ field, from, to, significant: false, restricted: false });
      };
      push('firstName', parts[0]);
      push('lastName', parts.slice(1).join(' '));
      if (normName(match.row.middleName ?? '')) push('middleName', '');
      push('fullName', desired);
    }
  }

  const nameChange = row.changes.find((c) => c.field === 'fullName');
  if (nameChange && nameSimilarity(nameChange.from, nameChange.to) < 0.5) {
    for (const c of row.changes) await recordPending(ctx, row, c.field, c.from, c.to, 'IDENTITY_CONFLICT');
    await recordError(ctx, rec, {
      code: 'IDENTITY_CONFLICT',
      field: 'full_name',
      message: `Employee ID ${match?.employeeCode} belongs to "${nameChange.from}" but the source row names "${nameChange.to}" — held for review, nothing was changed`,
      suggestion: 'Check that the Employee ID is correct. Approve the held changes in Automatic Synchronisation → Pending approvals if this is a genuine name correction.',
    });
    row.changes = [];
    return 'CONFLICT';
  }

  const kept: typeof row.changes = [];
  let heldForApproval = 0;
  for (const c of row.changes) {
    if (SENSITIVE_FIELDS.has(c.field)) {
      if (p.sensitiveChanges === 'IGNORE') continue;
      if (p.sensitiveChanges === 'APPROVAL') {
        await recordPending(ctx, row, c.field, c.from, c.to, 'SENSITIVE_FIELD');
        heldForApproval++;
        continue;
      }
    }
    if (c.field === 'status') {
      if (CLOSED_STATUSES.has(c.from) && c.to === 'ACTIVE') {
        await recordPending(ctx, row, c.field, c.from, c.to, 'REACTIVATION');
        heldForApproval++;
        continue;
      }
      if (p.statusChanges === 'APPROVAL') {
        await recordPending(ctx, row, c.field, c.from, c.to, 'STATUS_CHANGE');
        heldForApproval++;
        continue;
      }
    }
    kept.push(c);
  }
  row.changes = kept;
  if (heldForApproval) {
    ctx.counters.pending += 1;
    (row as any)._held = true;
  }
  if (!kept.length) return heldForApproval ? 'PENDING' : 'UNCHANGED';
  return null;
}

async function writeFieldChanges(ctx: JobContext, rows: Array<{ row: PreviewRow; employeeId: string | null; outcome: Outcome }>) {
  const now = new Date();
  for (const { row, employeeId, outcome } of rows) {
    const code = row.employeeId || (row as any)._payload?.match?.employeeCode || null;
    const name = row.employeeName || (row as any)._payload?.match?.fullName || null;
    if (outcome === 'CREATED') {
      await exec(
        `INSERT INTO employee_field_change (id, employee_id, employee_code, employee_name, field_name, old_value, new_value, source, source_ref, changed_by, changed_by_name, changed_at)
         VALUES (?, ?, ?, ?, '*', NULL, 'Employee profile created', 'EXCEL_SYNC', ?, ?, ?, ?)`,
        [newId(), employeeId, code, name, ctx.jobRef, ctx.actor.userId, ctx.actor.userName, now]
      );
      continue;
    }
    for (const c of row.changes) {
      const sensitive = SENSITIVE_FIELDS.has(c.field);
      await exec(
        `INSERT INTO employee_field_change (id, employee_id, employee_code, employee_name, field_name, old_value, new_value, source, source_ref, changed_by, changed_by_name, changed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'EXCEL_SYNC', ?, ?, ?, ?)`,
        [newId(), employeeId, code, name, c.field, sensitive ? maskSensitive(c.from) : c.from, sensitive ? maskSensitive(c.to) : c.to,
          ctx.jobRef, ctx.actor.userId, ctx.actor.userName, now]
      );
    }
  }
}

async function saveRowState(ctx: JobContext, recs: CanonicalRecord[]) {
  const now = new Date();
  for (const rec of recs) {
    const code = rec.values.employee_id;
    if (!code) continue;
    await upsert('excel_sync_row_state', 'employee_code', { employee_code: code, row_hash: recordHash(rec), job_ref: ctx.jobRef, synced_at: now });
  }
}

async function syncRecordPhotos(ctx: JobContext, recs: CanonicalRecord[]) {
  const ph = ctx.settings.photo;
  if (!ph.enabled) return;
  const actor = { userId: ctx.actor.userId, userName: ctx.actor.userName };
  for (const rec of recs) {
    const code = rec.values.employee_id;
    if (!code) continue;
    try {
      if (rec.photo && ph.useEmbeddedImages) {
        const res = await syncEmployeePhoto({
          buffer: rec.photo.buffer, sourceName: `${rec.sheet} row ${rec.rowNo}.${rec.photo.extension}`, source: 'EXCEL_EMBEDDED',
          actor, employeeCode: code, replacePolicy: ph.replaceExisting, silent: true, jobRef: ctx.jobRef,
        });
        if (res.status === 'UPDATED') ctx.counters.photos++;
        continue;
      }
      const ref = rec.values.employee_photo_reference;
      if (ref && ph.folderPath) {
        const file = resolveReferencedPhoto(ref, ph.folderPath);
        if (!file) {
          ctx.warnings.push(`${rec.sheet} row ${rec.rowNo}: photo "${ref}" was not found in the photo folder`);
          continue;
        }
        const res = await syncEmployeePhoto({
          buffer: await fs.promises.readFile(file), sourceName: path.basename(file), source: 'EXCEL_REFERENCE',
          actor, employeeCode: code, replacePolicy: ph.replaceExisting, silent: true, jobRef: ctx.jobRef,
        });
        if (res.status === 'UPDATED') ctx.counters.photos++;
        else if (res.status === 'REJECTED') ctx.warnings.push(`${rec.sheet} row ${rec.rowNo}: photo rejected — ${res.message}`);
      }
    } catch (err: any) {
      ctx.warnings.push(`${rec.sheet} row ${rec.rowNo}: photo could not be processed (${err?.message || 'error'})`);
    }
  }
}

function chunkCsv(recs: CanonicalRecord[]): string {
  const present = new Set<string>();
  for (const r of recs) for (const k of Object.keys(r.values)) present.add(k);
  const keys = ['employee_id', ...IMPORT_COLUMN_KEYS.filter((k) => k !== 'employee_id' && present.has(k))];
  return toCsv([keys, ...recs.map((r) => keys.map((k) => r.values[k] ?? ''))], { guardFormulas: false });
}

/**
 * Validate, apply policies to and write one chunk. When the transactional
 * write fails, the chunk is split into single rows so only the faulty row fails.
 */
async function processChunk(ctx: JobContext, recs: CanonicalRecord[], singleRowMode = false): Promise<void> {
  let preview: PreviewResult;
  try {
    preview = await validateAndPreview(chunkCsv(recs), {
      mode: 'upsert',
      fileName: ctx.job.source_name || 'excel-sync',
      actor: ctx.actor,
      allowSingleName: ctx.settings.policies.allowSingleName,
    });
  } catch (err: any) {
    for (const rec of recs) {
      await recordError(ctx, rec, { code: 'VALIDATION_FAILURE', field: '', message: `Validation could not run: ${err?.message}`, suggestion: 'Retry the row; if it keeps failing contact the administrator.' });
      ctx.counters.failed++;
    }
    return;
  }

  if (preview.fileErrors.length) {
    for (const rec of recs) {
      await recordError(ctx, rec, { code: 'FILE_ERROR', field: '', message: preview.fileErrors.join(' '), suggestion: 'Review the column mapping in Synchronisation Settings.' });
      ctx.counters.failed++;
    }
    return;
  }

  const outcomes = new Map<PreviewRow, Outcome>();
  const recOf = new Map<PreviewRow, CanonicalRecord>();
  for (const row of preview.rows) {
    const rec = recs[row.rowNumber - 2];
    if (!rec) continue;
    recOf.set(row, rec);

    if (row.action === 'ERROR') {
      for (const msg of row.errors) await recordError(ctx, rec, { ...classifyError(msg), message: msg });
      outcomes.set(row, row.errors.some((e) => /immutable|belongs to a different employee|several employees share/i.test(e)) ? 'CONFLICT' : 'FAILED');
      row.action = 'SKIP';
      continue;
    }
    if (row.action === 'SKIP') {
      outcomes.set(row, 'UNCHANGED');
      continue;
    }
    if (row.action === 'UPDATE') {
      const held = await applyUpdatePolicies(ctx, row, rec);
      if (held) {
        outcomes.set(row, held);
        row.action = 'SKIP';
        continue;
      }
      outcomes.set(row, 'UPDATED');
      continue;
    }
    outcomes.set(row, 'CREATED');
  }

  const writable = preview.rows.filter((r) => r.action === 'CREATE' || r.action === 'UPDATE');
  if (writable.length) {
    try {
      const result = await executeImport(preview, ctx.actor);
      ctx.batchRefs.push(result.batchRef);
      // executeImport skips a CREATE whose ID appeared meanwhile (retry safety).
      for (const row of writable) if (row.action === 'SKIP') outcomes.set(row, 'UNCHANGED');
    } catch (err: any) {
      if (!singleRowMode && writable.length > 1) {
        ctx.warnings.push(`A database error interrupted a chunk (${String(err?.message || '').slice(0, 160)}); its rows were retried one by one.`);
        // The single-row pass re-applies the policies, so drop what this pass held back.
        const heldCodes = writable.filter((r) => (r as any)._held).map((r) => r.employeeId).filter(Boolean);
        if (heldCodes.length) {
          await exec(
            `DELETE FROM excel_sync_pending_change WHERE job_ref = ? AND status = 'PENDING' AND employee_code IN (${placeholders(heldCodes.length)})`,
            [ctx.jobRef, ...heldCodes]
          );
          ctx.counters.pending -= heldCodes.length;
        }
        for (const row of writable) await processChunk(ctx, [recOf.get(row)!], true);
        // Rows that were not writable in this chunk still need their bookkeeping below.
        for (const row of writable) outcomes.delete(row);
      } else {
        for (const row of writable) {
          await recordError(ctx, recOf.get(row)!, {
            code: 'DATABASE_WRITE_FAILED', field: '',
            message: `The database rejected this row: ${String(err?.message || 'unknown error').replace(/^The import was rolled back and no employee records were changed\.\s*/, '').slice(0, 400)}`,
            suggestion: 'Check for values longer than the field allows or IDs/emails already used by another employee, then retry.',
          });
          outcomes.set(row, 'FAILED');
        }
      }
    }
  }

  // Bookkeeping for rows decided in this call.
  const created = [...outcomes].filter(([, o]) => o === 'CREATED').map(([r]) => r);
  const codes = created.map((r) => r.employeeId).filter(Boolean);
  const idByCode = new Map<string, string>();
  if (codes.length) {
    const found = await q<{ id: string; employeeCode: string }>(`SELECT id, employeeCode FROM employee WHERE employeeCode IN (${placeholders(codes.length)})`, codes);
    for (const f of found) idByCode.set(String(f.employeeCode), f.id);
  }

  const audit: Array<{ row: PreviewRow; employeeId: string | null; outcome: Outcome }> = [];
  const applied: CanonicalRecord[] = [];
  const stateRecs: CanonicalRecord[] = [];
  for (const [row, outcome] of outcomes) {
    const rec = recOf.get(row)!;
    const employeeId = outcome === 'CREATED' ? idByCode.get(row.employeeId) || null : (row as any)._payload?.match?.id || null;
    switch (outcome) {
      case 'CREATED': ctx.counters.created++; break;
      case 'UPDATED': ctx.counters.updated++; break;
      case 'UNCHANGED': ctx.counters.unchanged++; break;
      case 'PENDING': ctx.counters.unchanged++; break;
      case 'FAILED': ctx.counters.failed++; break;
      case 'CONFLICT': ctx.counters.conflicts++; break;
      default: ctx.counters.skipped++;
    }
    if (outcome === 'CREATED' || outcome === 'UPDATED') {
      audit.push({ row, employeeId, outcome });
      if (employeeId) ctx.changedEmployeeIds.add(employeeId);
    }
    if (['CREATED', 'UPDATED', 'UNCHANGED', 'PENDING'].includes(outcome)) {
      applied.push(rec);
      stateRecs.push(rec);
      await resolveSourceErrors(rec, 'RESOLVED', ctx.actor.userName);
    } else if (outcome === 'FAILED' || outcome === 'CONFLICT') {
      await resolveSourceErrors(rec, 'SUPERSEDED', ctx.actor.userName);
    }
  }
  await writeFieldChanges(ctx, audit);
  await saveRowState(ctx, stateRecs);
  await syncRecordPhotos(ctx, applied);
}

async function updateJob(jobRef: string, fields: Record<string, any>): Promise<void> {
  const keys = Object.keys(fields);
  await exec(`UPDATE excel_sync_job SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE job_ref = ?`, [
    ...keys.map((k) => fields[k]), new Date(), jobRef,
  ]);
}

function counterColumns(c: Counters) {
  return {
    created_rows: c.created, updated_rows: c.updated, unchanged_rows: c.unchanged, failed_rows: c.failed,
    pending_rows: c.pending, conflict_rows: c.conflicts, skipped_rows: c.skipped, photos_synced: c.photos,
  };
}

async function loadRecords(job: any, settings: ExcelSyncSettings): Promise<{ records: CanonicalRecord[]; sheets: SheetSummary[] }> {
  if (job.payload_json) {
    const items = JSON.parse(job.payload_json) as Array<{ sheet: string; rowNo: number; values: Record<string, string>; sourceErrorIds?: string[] }>;
    const records: CanonicalRecord[] = items.map((i) => ({ sheet: i.sheet, rowNo: i.rowNo, values: i.values, issues: [], sourceErrorIds: i.sourceErrorIds }));
    flagIdentityProblems(records, settings);
    return { records, sheets: [] };
  }
  if (!job.stored_path || !fs.existsSync(job.stored_path)) throw new Error('The stored source file is missing; upload it again.');
  const buffer = await fs.promises.readFile(job.stored_path);
  const workbook = readWorkbook(buffer, job.source_name || job.stored_path);
  const embedded = settings.photo.enabled && settings.photo.useEmbeddedImages && workbook.format === 'xlsx' ? await extractEmbeddedImages(buffer) : undefined;
  return buildRecords(workbook, settings, embedded);
}

/** Process a claimed (RUNNING) job to completion. Never throws. */
export async function runJob(job: any): Promise<void> {
  const started = Date.now();
  const jobRef: string = job.job_ref;
  const config = await loadConfig();
  const settings = config.settings;
  const automatic = ['SCHEDULE', 'WATCH', 'API'].includes(job.trigger_type);
  const actor: ImportActor = automatic
    ? { userId: config.confirmedBy || 'excel-sync', userName: `Automatic sync (approved by ${config.confirmedByName || 'Super Admin'})`, role: 'SUPER_ADMIN', locationId: null, permissions: ['VIEW', 'ADD', 'EDIT'] }
    : { userId: job.requested_by, userName: job.requested_by_name || 'HR user', role: job.actor_role, locationId: job.actor_location || null, permissions: ['VIEW', 'ADD', 'EDIT'] };

  // A resumed job: undecided errors/pending items of the interrupted attempt are
  // recomputed, rows it already applied are skipped through their row-state hash.
  const resumed = Number(job.attempts || 1) > 1;
  if (resumed) {
    await exec(`DELETE FROM excel_sync_row_error WHERE job_ref = ? AND status = 'OPEN'`, [jobRef]);
    await exec(`DELETE FROM excel_sync_pending_change WHERE job_ref = ? AND status = 'PENDING'`, [jobRef]);
  }
  const ctx: JobContext = {
    job, jobRef, settings, actor,
    counters: {
      created: resumed ? Number(job.created_rows || 0) : 0, updated: resumed ? Number(job.updated_rows || 0) : 0,
      unchanged: resumed ? Number(job.unchanged_rows || 0) : 0, failed: 0, pending: 0, conflicts: 0, skipped: 0, photos: resumed ? Number(job.photos_synced || 0) : 0,
    },
    batchRefs: job.batch_refs ? String(job.batch_refs).split(',').filter(Boolean) : [],
    warnings: [],
    changedEmployeeIds: new Set(),
  };

  let fatal: string | null = null;
  let absent = 0;
  try {
    const { records, sheets } = await loadRecords(job, settings);
    await updateJob(jobRef, { total_rows: records.length, sheets_json: JSON.stringify(sheets) });
    if (!records.length && job.trigger_type !== 'RETRY') {
      // A file with no usable sheet is a failed sync, not a successful one with 0 rows.
      const why = (sheets as any[]).map((sh) => `${sh.name}: ${sh.reason || 'no data rows'}`).join('; ');
      throw new Error(`No employee rows were found in this file${why ? ` (${why})` : ''}. Check that it has an Employee ID column matching the saved mapping.`);
    }

    // 1. Rows rejected before validation.
    const valid: CanonicalRecord[] = [];
    for (const rec of records) {
      if (rec.issues.length) {
        for (const issue of rec.issues) await recordError(ctx, rec, issue);
        await resolveSourceErrors(rec, 'SUPERSEDED', actor.userName);
        if (rec.issues.some((i) => i.code === 'DUPLICATE_ID')) ctx.counters.conflicts++;
        else ctx.counters.failed++;
      } else valid.push(rec);
    }

    // 2. Incremental filter.
    const codes = valid.map((r) => r.values.employee_id).filter(Boolean);
    const state = new Map<string, { row_hash: string; job_ref: string }>();
    for (let i = 0; i < codes.length; i += 500) {
      const slice = codes.slice(i, i + 500);
      const rows = await q<any>(`SELECT employee_code, row_hash, job_ref FROM excel_sync_row_state WHERE employee_code IN (${placeholders(slice.length)})`, slice);
      for (const r of rows) state.set(String(r.employee_code), r);
    }
    const toProcess: CanonicalRecord[] = [];
    for (const rec of valid) {
      const s = rec.values.employee_id ? state.get(rec.values.employee_id) : undefined;
      if (s && s.job_ref === jobRef) continue; // already applied by this job before an interruption
      if (s && !Number(job.full_resync) && !rec.sourceErrorIds?.length && s.row_hash === recordHash(rec)) {
        ctx.counters.unchanged++;
        continue;
      }
      toProcess.push(rec);
    }

    // 3. Informational only: active employees missing from a full source file are never deactivated.
    if (!job.payload_json && codes.length) {
      const fileCodes = new Set(codes.map((c) => c.toLowerCase()));
      const active = await q<{ employeeCode: string }>(`SELECT employeeCode FROM employee WHERE status = 'ACTIVE'`);
      absent = active.filter((a) => !fileCodes.has(String(a.employeeCode).toLowerCase())).length;
    }

    const chunks = Math.ceil(toProcess.length / CHUNK_SIZE);
    const doneChunks = Number(job.progress_chunk || 0);
    await updateJob(jobRef, { total_chunks: doneChunks + chunks, absent_rows: absent });

    for (let i = 0; i < chunks; i++) {
      const slice = toProcess.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE);
      const before = { ...ctx.counters };
      await processChunk(ctx, slice);
      await updateJob(jobRef, {
        ...counterColumns(ctx.counters), progress_chunk: doneChunks + i + 1, heartbeat_at: new Date(), batch_refs: ctx.batchRefs.join(','),
      });
      const created = ctx.counters.created - before.created;
      const updated = ctx.counters.updated - before.updated;
      if (created || updated || ctx.counters.photos !== before.photos) {
        emitEmployeesChanged({ jobRef, created, updated: updated || (ctx.counters.photos - before.photos), employeeIds: [...ctx.changedEmployeeIds] });
        ctx.changedEmployeeIds.clear();
      }
      emitJob(toJobEvent(await q1('SELECT * FROM excel_sync_job WHERE job_ref = ?', [jobRef])));
    }
  } catch (err: any) {
    fatal = err?.message || 'Unexpected error';
    console.error(`[ExcelSync] job ${jobRef} failed:`, err);
  }

  const c = ctx.counters;
  const status: JobStatus = fatal ? 'FAILED' : c.failed + c.conflicts > 0 ? 'COMPLETED_WITH_ERRORS' : 'COMPLETED';
  const finished = new Date();
  await updateJob(jobRef, {
    ...counterColumns(c),
    status,
    error_message: fatal,
    finished_at: finished,
    duration_ms: Date.now() - started + Number(job.duration_ms || 0),
    batch_refs: ctx.batchRefs.join(','),
    summary_json: JSON.stringify({ warnings: ctx.warnings.slice(0, 200), warningCount: ctx.warnings.length, absentFromSource: absent }),
    locked_by: null,
  });
  if (!fatal) await markChecked({ lastSuccessAt: finished });

  const final = await q1('SELECT * FROM excel_sync_job WHERE job_ref = ?', [jobRef]);
  emitJob(toJobEvent(final));
  emitStatsChanged('job-finished');
  await notifyOutcome(settings, jobRef, status, c, fatal);
}

async function notifyOutcome(settings: ExcelSyncSettings, jobRef: string, status: JobStatus, c: Counters, fatal: string | null) {
  const admins = Array.from(new Set(['SUPER_ADMIN', 'ADMIN', ...settings.roles.approve]));
  const n = settings.notifications;
  if (fatal) {
    await notifyRoles(admins, { title: 'Excel sync failed', message: `${jobRef}: ${fatal}`, type: 'DANGER', entityId: jobRef });
    return;
  }
  if (n.onErrors && c.failed + c.conflicts > 0) {
    await notifyRoles(admins, {
      title: 'Excel sync needs attention',
      message: `${jobRef}: ${c.failed} row(s) failed validation, ${c.conflicts} conflict(s). Open Excel Management → Error Management.`,
      type: 'WARNING', entityId: jobRef,
    });
  }
  if (n.onPendingApprovals && c.pending > 0) {
    await notifyRoles(settings.roles.approve, {
      title: 'Employee changes awaiting approval',
      message: `${jobRef}: ${c.pending} employee(s) have sensitive or status changes held for approval.`,
      type: 'INFO', entityId: jobRef,
    });
  }
  if (n.onNewEmployees && c.created > 0) {
    await notifyRoles(admins, {
      title: 'New employees synchronised',
      message: `${jobRef}: ${c.created} new employee profile(s) created from the master file. No login accounts were issued.`,
      type: 'INFO', entityId: jobRef,
    });
  }
  void status;
}

// ─────────────────────────────────────────────────────────────────────────────
// Approvals and error correction
// ─────────────────────────────────────────────────────────────────────────────

function coerce(field: string, value: string): any {
  if (BOOL_FIELDS.has(field)) return value === '1' || value.toLowerCase() === 'true';
  if (DATE_FIELDS.has(field)) {
    const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00.000Z` : value);
    if (Number.isNaN(d.getTime())) throw Object.assign(new Error(`"${value}" is not a valid date`), { status: 400 });
    return d;
  }
  return value === '' ? null : value;
}

export async function decidePending(
  ids: string[],
  decision: 'APPROVED' | 'REJECTED',
  actor: { id: string; name: string },
  note?: string
): Promise<{ applied: number; rejected: number; skipped: number }> {
  const out = { applied: 0, rejected: 0, skipped: 0 };
  const touched: string[] = [];
  for (const id of ids.slice(0, 500)) {
    const p: any = await q1(`SELECT * FROM excel_sync_pending_change WHERE id = ? AND status = 'PENDING'`, [id]);
    if (!p) { out.skipped++; continue; }
    if (decision === 'REJECTED') {
      await exec(`UPDATE excel_sync_pending_change SET status = 'REJECTED', decided_by = ?, decided_by_name = ?, decided_at = ?, decision_note = ? WHERE id = ?`, [actor.id, actor.name, new Date(), note || null, id]);
      out.rejected++;
      continue;
    }
    if (!APPROVABLE_FIELDS.has(p.field_name)) { out.skipped++; continue; }
    const emp: any = await q1('SELECT id, employeeCode, fullName FROM employee WHERE id = ?', [p.employee_id]);
    if (!emp) {
      await exec(`UPDATE excel_sync_pending_change SET status = 'REJECTED', decided_by = ?, decided_by_name = ?, decided_at = ?, decision_note = ? WHERE id = ?`, [actor.id, actor.name, new Date(), 'Employee no longer exists', id]);
      out.skipped++;
      continue;
    }
    const [cur]: any[] = await q(`SELECT \`${p.field_name}\` AS v FROM employee WHERE id = ?`, [emp.id]);
    await exec(`UPDATE employee SET \`${p.field_name}\` = ?, updatedAt = ? WHERE id = ?`, [coerce(p.field_name, String(p.new_value ?? '')), new Date(), emp.id]);
    const sensitive = SENSITIVE_FIELDS.has(p.field_name);
    const prev = cur?.v instanceof Date ? cur.v.toISOString().slice(0, 10) : String(cur?.v ?? '');
    await exec(
      `INSERT INTO employee_field_change (id, employee_id, employee_code, employee_name, field_name, old_value, new_value, source, source_ref, changed_by, changed_by_name, changed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'APPROVAL', ?, ?, ?, ?)`,
      [newId(), emp.id, emp.employeeCode, emp.fullName, p.field_name, sensitive ? maskSensitive(prev) : prev, p.new_value_masked ?? p.new_value, p.job_ref, actor.id, actor.name, new Date()]
    );
    await exec(`UPDATE excel_sync_pending_change SET status = 'APPROVED', decided_by = ?, decided_by_name = ?, decided_at = ?, decision_note = ? WHERE id = ?`, [actor.id, actor.name, new Date(), note || null, id]);
    out.applied++;
    touched.push(emp.id);
  }
  if (touched.length) emitEmployeesChanged({ jobRef: 'APPROVAL', created: 0, updated: touched.length, employeeIds: touched });
  emitStatsChanged('approval');
  return out;
}

export async function correctError(id: string, values: Record<string, string>, actorName: string): Promise<any> {
  const err: any = await q1('SELECT * FROM excel_sync_row_error WHERE id = ?', [id]);
  if (!err) throw Object.assign(new Error('Error entry not found'), { status: 404 });
  if (!['OPEN', 'CORRECTED'].includes(err.status)) throw Object.assign(new Error(`This error is already ${String(err.status).toLowerCase()}`), { status: 409 });
  const rec = JSON.parse(err.record_json || '{}');
  for (const [k, v] of Object.entries(values || {})) {
    if (!IMPORT_COLUMN_KEYS.includes(k) || k === 'role') throw Object.assign(new Error(`"${k}" cannot be corrected here`), { status: 400 });
    rec.values[k] = String(v ?? '').trim().slice(0, 500);
  }
  const json = JSON.stringify(rec);
  // Every error of the same source row shares the corrected values.
  await exec(
    `UPDATE excel_sync_row_error SET record_json = ?, status = 'CORRECTED', resolved_by = ?, updated_at = ?
     WHERE job_ref = ? AND sheet_name = ? AND row_no = ? AND status IN ('OPEN','CORRECTED')`,
    [json, actorName, new Date(), err.job_ref, err.sheet_name, err.row_no]
  );
  return q1('SELECT * FROM excel_sync_row_error WHERE id = ?', [id]);
}

/** Re-run only the failed rows (as corrected), never the whole file. */
export async function retryErrors(ids: string[] | 'ALL_OPEN', actor: JobActor): Promise<EnqueueResult | null> {
  const rows: any[] =
    ids === 'ALL_OPEN'
      ? await q(`SELECT * FROM excel_sync_row_error WHERE status IN ('OPEN','CORRECTED') ORDER BY created_at LIMIT 5000`)
      : ids.length
        ? await q(`SELECT * FROM excel_sync_row_error WHERE id IN (${placeholders(ids.length)}) AND status IN ('OPEN','CORRECTED')`, ids)
        : [];
  if (!rows.length) return null;

  const groups = new Map<string, { rec: any; ids: string[] }>();
  for (const r of rows) {
    if (['UNCERTAIN_MATCH', 'IDENTITY_CONFLICT'].includes(r.error_code) && r.status !== 'CORRECTED') continue; // needs a human correction first
    const key = `${r.job_ref}|${r.sheet_name}|${r.row_no}`;
    if (!groups.has(key)) groups.set(key, { rec: JSON.parse(r.record_json || '{}'), ids: [] });
    groups.get(key)!.ids.push(r.id);
  }
  // Include sibling errors of the same row so they are resolved together.
  for (const [key, g] of groups) {
    const [jobRef, sheet, rowNo] = key.split('|');
    const siblings = await q<{ id: string }>(`SELECT id FROM excel_sync_row_error WHERE job_ref = ? AND sheet_name = ? AND row_no = ? AND status IN ('OPEN','CORRECTED')`, [jobRef, sheet, Number(rowNo)]);
    g.ids = Array.from(new Set([...g.ids, ...siblings.map((s) => s.id)]));
  }
  if (!groups.size) return null;

  const records: CanonicalRecord[] = [...groups.values()].map((g) => ({
    sheet: g.rec.sheet, rowNo: g.rec.rowNo, values: g.rec.values || {}, issues: [], sourceErrorIds: g.ids,
  }));
  const result = await enqueueJob({ fileName: `Retry of ${records.length} row(s)`, trigger: 'RETRY', actor, records });
  const allIds = records.flatMap((r) => r.sourceErrorIds || []);
  await exec(`UPDATE excel_sync_row_error SET status = 'RETRYING', retry_job_ref = ?, updated_at = ? WHERE id IN (${placeholders(allIds.length)})`, [result.job.job_ref, new Date(), ...allIds]);
  return result;
}
