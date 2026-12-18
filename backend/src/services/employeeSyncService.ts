/**
 * Central Employee Auto-Synchronisation, Saved Excel Mapping,
 * SHA-256 Deduplication, Bulk Photo Matching & Monitoring Service.
 */

import crypto from 'node:crypto';
import ExcelJS from 'exceljs';
import PDFDocument from 'pdfkit';
import { pool } from '../nativeDb.js';
import { socketIO } from '../socket.js';
import { FaceRecognitionService } from './faceRecognitionService.js';
import { parseCsv, toCsv } from './employeeCsvService.js';
import {
  ImportActor,
  ImportMode,
  canViewSensitive,
  excelToCsv,
  executeImport,
  runDataQualityAudit,
  validateAndPreview,
} from './employeeImportService.js';

export interface SavedColumnMapping {
  id: string;
  mappingName: string;
  sourceType: string;
  columnMap: Record<string, string>;
  defaultLocationCode: string | null;
  isDefault: boolean;
  updatedAt: string;
}

export async function ensureEmployeeSyncSchema(): Promise<void> {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS \`employee_excel_mappings\` (
        \`id\` VARCHAR(36) NOT NULL PRIMARY KEY,
        \`mappingName\` VARCHAR(120) NOT NULL,
        \`sourceType\` VARCHAR(32) NOT NULL DEFAULT 'EXCEL',
        \`columnMapJson\` JSON NOT NULL,
        \`defaultLocationCode\` VARCHAR(16) NULL,
        \`isDefault\` TINYINT(1) NOT NULL DEFAULT 1,
        \`createdBy\` VARCHAR(36) NULL,
        \`createdAt\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        \`updatedAt\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS \`employee_sync_runs\` (
        \`id\` VARCHAR(36) NOT NULL PRIMARY KEY,
        \`sourceType\` VARCHAR(32) NOT NULL,
        \`fileName\` VARCHAR(255) NULL,
        \`fileSha256\` VARCHAR(64) NULL,
        \`batchRef\` VARCHAR(64) NULL,
        \`totalScanned\` INT NOT NULL DEFAULT 0,
        \`createdCount\` INT NOT NULL DEFAULT 0,
        \`updatedCount\` INT NOT NULL DEFAULT 0,
        \`skippedCount\` INT NOT NULL DEFAULT 0,
        \`failedCount\` INT NOT NULL DEFAULT 0,
        \`missingFieldsCount\` INT NOT NULL DEFAULT 0,
        \`status\` VARCHAR(32) NOT NULL DEFAULT 'SUCCESS',
        \`errorMessage\` TEXT NULL,
        \`detailsJson\` JSON NULL,
        \`triggeredBy\` VARCHAR(36) NULL,
        \`startedAt\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        \`completedAt\` DATETIME(3) NULL
      )
    `);
  } catch (err: any) {
    console.warn('[employee-sync] Schema check warning:', err?.message || err);
  }
}

export function computeSha256(input: Buffer | string): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

export async function getSavedColumnMapping(): Promise<SavedColumnMapping | null> {
  await ensureEmployeeSyncSchema();
  const [rows]: any = await pool.query(
    `SELECT * FROM employee_excel_mappings WHERE isDefault = 1 ORDER BY updatedAt DESC LIMIT 1`
  );
  const row = rows?.[0];
  if (!row) return null;
  let parsed: Record<string, string> = {};
  try {
    parsed = typeof row.columnMapJson === 'string' ? JSON.parse(row.columnMapJson) : (row.columnMapJson || {});
  } catch {
    parsed = {};
  }
  return {
    id: row.id,
    mappingName: row.mappingName,
    sourceType: row.sourceType || 'EXCEL',
    columnMap: parsed,
    defaultLocationCode: row.defaultLocationCode || null,
    isDefault: Boolean(row.isDefault),
    updatedAt: row.updatedAt ? new Date(row.updatedAt).toISOString() : new Date().toISOString(),
  };
}

export async function saveColumnMapping(input: {
  mappingName?: string;
  columnMap: Record<string, string>;
  defaultLocationCode?: string | null;
  userId?: string;
}): Promise<SavedColumnMapping> {
  await ensureEmployeeSyncSchema();
  const id = 'emp_excel_default_mapping';
  const json = JSON.stringify(input.columnMap || {});
  const name = (input.mappingName || 'Default Excel Column Mapping').trim();
  const loc = input.defaultLocationCode ? input.defaultLocationCode.toUpperCase().trim() : null;

  const [existing]: any = await pool.query(`SELECT id FROM employee_excel_mappings WHERE id = ? LIMIT 1`, [id]);
  if (existing?.length > 0) {
    await pool.query(
      `UPDATE employee_excel_mappings
       SET mappingName = ?, columnMapJson = ?, defaultLocationCode = ?, isDefault = 1, updatedAt = NOW(3)
       WHERE id = ?`,
      [name, json, loc, id]
    );
  } else {
    await pool.query(
      `INSERT INTO employee_excel_mappings
       (id, mappingName, sourceType, columnMapJson, defaultLocationCode, isDefault, createdBy, createdAt, updatedAt)
       VALUES (?, ?, 'EXCEL', ?, ?, 1, ?, NOW(3), NOW(3))`,
      [id, name, json, loc, input.userId || null]
    );
  }
  const saved = await getSavedColumnMapping();
  if (!saved) throw new Error('Failed to retrieve saved column mapping');
  return saved;
}

/**
 * Apply a saved header -> canonical-field mapping to CSV text before validation.
 */
export function applySavedHeaderMapping(csvText: string, columnMap: Record<string, string>): string {
  const entries = Object.entries(columnMap || {}).filter(([k, v]) => k.trim() && v.trim());
  if (entries.length === 0) return csvText;

  const lookup = new Map<string, string>();
  for (const [src, target] of entries) {
    lookup.set(src.trim().toLowerCase(), target.trim());
  }

  const rows = parseCsv(csvText);
  if (rows.length === 0) return csvText;

  const remappedHeader = rows[0].map((col) => {
    const key = String(col || '').trim().toLowerCase();
    return lookup.get(key) || col;
  });
  return toCsv([remappedHeader, ...rows.slice(1)], { guardFormulas: false });
}

export async function autoSyncEmployeeFile(params: {
  fileName: string;
  fileBase64?: string;
  csv?: string;
  mode?: ImportMode;
  force?: boolean;
  actor: ImportActor;
}): Promise<{
  status: 'SUCCESS' | 'DUPLICATE_SKIPPED' | 'NO_CHANGES' | 'FAILED';
  duplicate?: boolean;
  fileSha256: string;
  message: string;
  batchRef?: string;
  created: number;
  updated: number;
  skipped: number;
  failed: number;
  missingFieldsCount: number;
}> {
  await ensureEmployeeSyncSchema();
  const isExcel = /\.(xlsx|xls)$/i.test(params.fileName);
  const rawBuffer = params.fileBase64
    ? Buffer.from(params.fileBase64, 'base64')
    : Buffer.from(params.csv || '', 'utf-8');
  const fileSha256 = computeSha256(rawBuffer);

  // Deduplicate identical re-uploads unless force=true
  if (!params.force) {
    const [dupRows]: any = await pool.query(
      `SELECT id, batchRef, completedAt FROM employee_sync_runs
       WHERE fileSha256 = ? AND status = 'SUCCESS'
       ORDER BY startedAt DESC LIMIT 1`,
      [fileSha256]
    );
    if (dupRows?.length > 0) {
      const runId = `emp_sync_${crypto.randomBytes(8).toString('hex')}`;
      await pool.query(
        `INSERT INTO employee_sync_runs
         (id, sourceType, fileName, fileSha256, batchRef, totalScanned, createdCount, updatedCount, skippedCount, failedCount, status, triggeredBy, startedAt, completedAt)
         VALUES (?, ?, ?, ?, ?, 0, 0, 0, 0, 0, 'DUPLICATE_SKIPPED', ?, NOW(3), NOW(3))`,
        [runId, isExcel ? 'EXCEL' : 'CSV', params.fileName, fileSha256, dupRows[0].batchRef || null, params.actor.userId]
      );
      return {
        status: 'DUPLICATE_SKIPPED',
        duplicate: true,
        fileSha256,
        batchRef: dupRows[0].batchRef || undefined,
        message: `File "${params.fileName}" was already synchronised (SHA-256 match). Skipped duplicate import.`,
        created: 0,
        updated: 0,
        skipped: 0,
        failed: 0,
        missingFieldsCount: 0,
      };
    }
  }

  let csvText = isExcel && params.fileBase64
    ? await excelToCsv(rawBuffer)
    : params.fileBase64 && !params.csv
      ? (rawBuffer[0] === 0x50 && rawBuffer[1] === 0x4b ? await excelToCsv(rawBuffer) : rawBuffer.toString('utf-8'))
      : (params.csv || '');

  const savedMapping = await getSavedColumnMapping();
  if (savedMapping?.columnMap) {
    csvText = applySavedHeaderMapping(csvText, savedMapping.columnMap);
  }

  const mode: ImportMode = params.mode || 'upsert';
  const preview = await validateAndPreview(csvText, {
    mode,
    fileName: params.fileName,
    actor: params.actor,
  });

  const missingFieldsCount = preview.rows.reduce((acc, r) => acc + (r.warnings?.length ? 1 : 0), 0);
  const runId = `emp_sync_${crypto.randomBytes(8).toString('hex')}`;

  if (preview.fileErrors.length > 0) {
    const errMsg = preview.fileErrors.join(' ');
    await pool.query(
      `INSERT INTO employee_sync_runs
       (id, sourceType, fileName, fileSha256, totalScanned, failedCount, missingFieldsCount, status, errorMessage, triggeredBy, startedAt, completedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'FAILED', ?, ?, NOW(3), NOW(3))`,
      [runId, isExcel ? 'EXCEL' : 'CSV', params.fileName, fileSha256, preview.rows.length, preview.rows.length, missingFieldsCount, errMsg, params.actor.userId]
    );
    return {
      status: 'FAILED',
      fileSha256,
      message: errMsg,
      created: 0,
      updated: 0,
      skipped: 0,
      failed: preview.rows.length,
      missingFieldsCount,
    };
  }

  const writable = preview.rows.filter((r) => r.action === 'CREATE' || r.action === 'UPDATE');
  if (writable.length === 0) {
    await pool.query(
      `INSERT INTO employee_sync_runs
       (id, sourceType, fileName, fileSha256, totalScanned, skippedCount, missingFieldsCount, status, triggeredBy, startedAt, completedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'SUCCESS', ?, NOW(3), NOW(3))`,
      [runId, isExcel ? 'EXCEL' : 'CSV', params.fileName, fileSha256, preview.rows.length, preview.rows.length, missingFieldsCount, params.actor.userId]
    );
    return {
      status: 'NO_CHANGES',
      fileSha256,
      message: `Scanned ${preview.rows.length} row(s): all records are already up to date or skipped.`,
      created: 0,
      updated: 0,
      skipped: preview.rows.length,
      failed: 0,
      missingFieldsCount,
    };
  }

  const execRes = await executeImport(preview, params.actor);
  await pool.query(
    `INSERT INTO employee_sync_runs
     (id, sourceType, fileName, fileSha256, batchRef, totalScanned, createdCount, updatedCount, skippedCount, failedCount, missingFieldsCount, status, triggeredBy, startedAt, completedAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'SUCCESS', ?, NOW(3), NOW(3))`,
    [
      runId,
      isExcel ? 'EXCEL' : 'CSV',
      params.fileName,
      fileSha256,
      execRes.batchRef,
      execRes.totalRows,
      execRes.created,
      execRes.updated,
      execRes.skipped,
      execRes.failed,
      missingFieldsCount,
      params.actor.userId,
    ]
  );

  return {
    status: 'SUCCESS',
    fileSha256,
    batchRef: execRes.batchRef,
    message: `Synchronised ${execRes.created} new and ${execRes.updated} updated employee(s) from "${params.fileName}".`,
    created: execRes.created,
    updated: execRes.updated,
    skipped: execRes.skipped,
    failed: execRes.failed,
    missingFieldsCount,
  };
}

/**
 * Bulk photo synchronisation: matches filenames like "1001.jpg", "BSC-EMP-1001.png",
 * or "1001_avatar.webp" strictly by Employee ID (never by name alone).
 */
export async function syncBulkEmployeePhotos(
  items: Array<{ fileName: string; photoBase64: string }>,
  actor: ImportActor
): Promise<{
  total: number;
  matched: number;
  unmatched: Array<{ fileName: string; reason: string }>;
  updatedEmployeeIds: string[];
}> {
  await ensureEmployeeSyncSchema();
  const [empRows]: any = await pool.query(`SELECT id, employeeCode, fullName FROM employee`);
  const byCode = new Map<string, { id: string; employeeCode: string; fullName: string }>();
  for (const e of empRows || []) {
    const code = String(e.employeeCode || '').trim().toUpperCase();
    if (!code) continue;
    byCode.set(code, e);
    const digits = code.replace(/\D+/g, '');
    if (digits && !byCode.has(digits)) {
      byCode.set(digits, e);
    }
  }

  let matched = 0;
  const unmatched: Array<{ fileName: string; reason: string }> = [];
  const updatedEmployeeIds: string[] = [];

  for (const item of items) {
    const base = String(item.fileName || '').replace(/\.[^.]+$/, '').trim();
    const cleaned = base.replace(/_(avatar|photo|profile)$/i, '').trim().toUpperCase();
    const digitsOnly = cleaned.replace(/\D+/g, '');

    const emp = byCode.get(cleaned) || (digitsOnly ? byCode.get(digitsOnly) : undefined);
    if (!emp) {
      unmatched.push({ fileName: item.fileName, reason: `No employee found matching ID "${base}"` });
      continue;
    }

    try {
      const res = await FaceRecognitionService.enrollPhotoAndDescriptor({
        employeeId: emp.id,
        photoBase64: item.photoBase64,
      });
      matched++;
      updatedEmployeeIds.push(emp.id);
      try {
        socketIO.emit('employee:updated', {
          id: emp.id,
          employeeCode: emp.employeeCode,
          photoUrl: res.photoUrl,
        });
      } catch {}
    } catch (err: any) {
      unmatched.push({ fileName: item.fileName, reason: err?.message || 'Photo save failed' });
    }
  }

  const runId = `emp_photo_${crypto.randomBytes(8).toString('hex')}`;
  await pool.query(
    `INSERT INTO employee_sync_runs
     (id, sourceType, fileName, totalScanned, updatedCount, failedCount, status, detailsJson, triggeredBy, startedAt, completedAt)
     VALUES (?, 'PHOTO_BULK', 'Bulk Photo Upload', ?, ?, ?, ?, ?, ?, NOW(3), NOW(3))`,
    [
      runId,
      items.length,
      matched,
      unmatched.length,
      unmatched.length > 0 && matched === 0 ? 'FAILED' : 'SUCCESS',
      JSON.stringify({ unmatched }),
      actor.userId,
    ]
  ).catch(() => {});

  if (matched > 0) {
    try {
      socketIO.emit('employees:synced', {
        source: 'PHOTO_BULK',
        updated: matched,
        updatedEmployeeIds,
        syncedAt: new Date().toISOString(),
      });
    } catch {}
  }

  return { total: items.length, matched, unmatched, updatedEmployeeIds };
}

export async function getEmployeeSyncMonitor(actor: ImportActor): Promise<{
  summary: {
    totalEmployees: number;
    activeEmployees: number;
    inactiveEmployees: number;
    missingInfoCount: number;
    lastSyncAt: string | null;
    failedRunsCount: number;
    dbStatus: 'CONNECTED' | 'ERROR';
  };
  recentRuns: any[];
  savedMapping: SavedColumnMapping | null;
}> {
  await ensureEmployeeSyncSchema();
  const [empCounts]: any = await pool.query(`
    SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN status = 'ACTIVE' THEN 1 ELSE 0 END) AS activeCount,
      SUM(CASE WHEN status <> 'ACTIVE' THEN 1 ELSE 0 END) AS inactiveCount
    FROM employee
  `);
  const [runRows]: any = await pool.query(
    `SELECT * FROM employee_sync_runs ORDER BY startedAt DESC LIMIT 25`
  );
  const [lastSuccess]: any = await pool.query(
    `SELECT MAX(completedAt) AS lastSyncAt FROM employee_sync_runs WHERE status = 'SUCCESS'`
  );
  const [failedCountRows]: any = await pool.query(
    `SELECT COUNT(*) AS cnt FROM employee_sync_runs WHERE status = 'FAILED'`
  );

  const quality = await runDataQualityAudit(actor).catch(() => null);
  const missingInfoCount = quality ? (quality.issues?.length || 0) : 0;

  const savedMapping = await getSavedColumnMapping();

  return {
    summary: {
      totalEmployees: Number(empCounts?.[0]?.total || 0),
      activeEmployees: Number(empCounts?.[0]?.activeCount || 0),
      inactiveEmployees: Number(empCounts?.[0]?.inactiveCount || 0),
      missingInfoCount,
      lastSyncAt: lastSuccess?.[0]?.lastSyncAt ? new Date(lastSuccess[0].lastSyncAt).toISOString() : null,
      failedRunsCount: Number(failedCountRows?.[0]?.cnt || 0),
      dbStatus: 'CONNECTED',
    },
    recentRuns: runRows || [],
    savedMapping,
  };
}

export async function buildEmployeeExportWorkbook(options: {
  actor: ImportActor;
  locationId?: string;
  departmentId?: string;
  status?: string;
  search?: string;
  unmaskSensitive?: boolean;
}): Promise<{ buffer: Buffer; fileName: string; count: number }> {
  const showSensitive = Boolean(options.unmaskSensitive) && canViewSensitive(options.actor);
  const conds: string[] = ['1=1'];
  const params: any[] = [];

  if (options.locationId && options.locationId !== 'ALL') {
    conds.push('e.locationId = ?');
    params.push(options.locationId);
  }
  if (options.departmentId && options.departmentId !== 'ALL') {
    conds.push('e.departmentId = ?');
    params.push(options.departmentId);
  }
  if (options.status && options.status !== 'ALL') {
    conds.push('e.status = ?');
    params.push(options.status.toUpperCase());
  }
  if (options.search) {
    conds.push('(e.employeeCode LIKE ? OR e.fullName LIKE ? OR e.phone LIKE ?)');
    const like = `%${options.search.trim()}%`;
    params.push(like, like, like);
  }

  const [rows]: any = await pool.query(
    `SELECT e.*, l.code AS locationCode, l.name AS locationName,
            d.name AS departmentName, s.name AS sectionName
     FROM employee e
     LEFT JOIN location l ON e.locationId = l.id
     LEFT JOIN department d ON e.departmentId = d.id
     LEFT JOIN section s ON e.sectionId = s.id
     WHERE ${conds.join(' AND ')}
     ORDER BY e.employeeCode ASC`,
    params
  );

  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Employee Master');
  sheet.columns = [
    { header: 'Employee ID', key: 'employeeCode', width: 16 },
    { header: 'Full Name', key: 'fullName', width: 26 },
    { header: 'Location', key: 'locationName', width: 18 },
    { header: 'Department', key: 'departmentName', width: 20 },
    { header: 'Section', key: 'sectionName', width: 18 },
    { header: 'Designation', key: 'designation', width: 20 },
    { header: 'Mobile', key: 'phone', width: 15 },
    { header: 'Email', key: 'email', width: 26 },
    { header: 'Joining Date', key: 'joiningDate', width: 14 },
    { header: 'Status', key: 'status', width: 14 },
    { header: 'Bank Account', key: 'bankAccountNumber', width: 18 },
    { header: 'PF Number', key: 'pfNumber', width: 18 },
    { header: 'ESI Number', key: 'esiNumber', width: 18 },
  ];
  sheet.getRow(1).font = { bold: true };

  for (const r of rows || []) {
    sheet.addRow({
      employeeCode: r.employeeCode || '',
      fullName: r.fullName || '',
      locationName: r.locationName || r.locationCode || '--',
      departmentName: r.departmentName || '--',
      sectionName: r.sectionName || '--',
      designation: r.designation || '--',
      phone: r.phone || '--',
      email: r.email || '--',
      joiningDate: r.joiningDate ? String(r.joiningDate).slice(0, 10) : '--',
      status: r.status || 'ACTIVE',
      bankAccountNumber: showSensitive ? (r.bankAccountNumber || '--') : (r.bankAccountNumber ? '****' + String(r.bankAccountNumber).slice(-4) : '--'),
      pfNumber: showSensitive ? (r.pfNumber || '--') : (r.pfNumber ? 'PROTECTED' : '--'),
      esiNumber: showSensitive ? (r.esiNumber || '--') : (r.esiNumber ? 'PROTECTED' : '--'),
    });
  }

  const arrBuf = await workbook.xlsx.writeBuffer();
  const buffer = Buffer.from(arrBuf);
  const stamp = new Date().toISOString().slice(0, 10);
  return {
    buffer,
    fileName: `BSC_Textiles_Employees_${stamp}.xlsx`,
    count: (rows || []).length,
  };
}

export async function buildEmployeeExportPdf(options: {
  actor: ImportActor;
  locationId?: string;
  departmentId?: string;
  status?: string;
  search?: string;
}): Promise<{ buffer: Buffer; fileName: string; count: number }> {
  const conds: string[] = ['1=1'];
  const params: any[] = [];
  if (options.locationId && options.locationId !== 'ALL') {
    conds.push('e.locationId = ?');
    params.push(options.locationId);
  }
  if (options.departmentId && options.departmentId !== 'ALL') {
    conds.push('e.departmentId = ?');
    params.push(options.departmentId);
  }
  if (options.status && options.status !== 'ALL') {
    conds.push('e.status = ?');
    params.push(options.status.toUpperCase());
  }
  if (options.search) {
    conds.push('(e.employeeCode LIKE ? OR e.fullName LIKE ? OR e.phone LIKE ?)');
    const like = `%${options.search.trim()}%`;
    params.push(like, like, like);
  }

  const [rows]: any = await pool.query(
    `SELECT e.employeeCode, e.fullName, e.designation, e.phone, e.status,
            l.code AS locationCode, d.name AS departmentName
     FROM employee e
     LEFT JOIN location l ON e.locationId = l.id
     LEFT JOIN department d ON e.departmentId = d.id
     WHERE ${conds.join(' AND ')}
     ORDER BY e.employeeCode ASC
     LIMIT 1000`,
    params
  );

  const doc = new PDFDocument({ margin: 30, size: 'A4', layout: 'landscape' });
  const chunks: Buffer[] = [];
  doc.on('data', (c: Buffer) => chunks.push(c));

  const done = new Promise<Buffer>((resolve) => {
    doc.on('end', () => resolve(Buffer.concat(chunks)));
  });

  doc.fontSize(15).fillColor('#092b69').text('BSC TEXTILES — EMPLOYEE MASTER DIRECTORY', { align: 'left' });
  doc.fontSize(9).fillColor('#475569').text(`Records: ${(rows || []).length}   |   Generated: ${new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} IST`);
  doc.moveDown(0.8);

  const headers = ['Employee ID', 'Full Name', 'Location', 'Department', 'Designation', 'Mobile', 'Status'];
  const widths = [85, 180, 75, 125, 130, 95, 70];
  let y = doc.y;

  const drawRow = (cols: string[], isHeader = false) => {
    if (y > 540) {
      doc.addPage();
      y = 30;
    }
    let x = 30;
    if (isHeader) {
      doc.rect(30, y - 3, 760, 18).fill('#092b69');
      doc.fillColor('#ffffff').fontSize(8.5);
    } else {
      doc.fillColor('#1e293b').fontSize(8);
    }
    cols.forEach((txt, idx) => {
      doc.text(String(txt || ''), x + 2, y, { width: widths[idx] - 4, ellipsis: true, lineBreak: false });
      x += widths[idx];
    });
    y += isHeader ? 20 : 15;
  };

  drawRow(headers, true);
  for (const r of rows || []) {
    drawRow([
      r.employeeCode || '--',
      r.fullName || '--',
      r.locationCode || '--',
      r.departmentName || '--',
      r.designation || '--',
      r.phone || '--',
      r.status || 'ACTIVE',
    ]);
  }
  doc.end();
  const buffer = await done;
  const stamp = new Date().toISOString().slice(0, 10);
  return {
    buffer,
    fileName: `BSC_Textiles_Employees_${stamp}.pdf`,
    count: (rows || []).length,
  };
}
