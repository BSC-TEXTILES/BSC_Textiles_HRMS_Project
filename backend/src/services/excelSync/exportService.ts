/**
 * Employee exports — XLSX, CSV and PDF.
 *
 * Reports: employee master (all / active / inactive / new / updated, filtered
 * by location, department, designation), missing-information report and a
 * monthly attendance summary. Every row carries Employee ID and Employee Name.
 * Statutory and bank columns are masked unless the caller may see them, and
 * location-bound roles only ever receive their own location.
 */
import fs from 'node:fs';
import path from 'node:path';
import ExcelJS from 'exceljs';
import PDFDocument from 'pdfkit';
import sharp from 'sharp';
import { toCsv } from '../employeeCsvService.js';
import { iso, maskSensitive, q } from './db.js';
import { getTableColumns, pool } from '../../nativeDb.js';
import { employeeSelect, employeeWhere, missingFieldsOf, type EmployeeFilter } from './queries.js';
import { storedPhotoPath } from './photoSync.js';

export const MAX_EXPORT_ROWS = 50_000;
const MAX_PHOTO_ROWS = 1_000;

export interface ExportRequest extends EmployeeFilter {
  format: 'xlsx' | 'csv' | 'pdf';
  report: 'master' | 'missing' | 'attendance';
  month?: string;
  includePhotos?: boolean;
  showSensitive: boolean;
  generatedBy: string;
}

interface Column {
  key: string;
  header: string;
  width: number;
  sensitive?: boolean;
}

const MASTER_COLUMNS: Column[] = [
  { key: 'employeeCode', header: 'Employee ID', width: 12 },
  { key: 'fullName', header: 'Employee Name', width: 26 },
  { key: 'fatherName', header: 'Father / Husband Name', width: 24 },
  { key: 'gender', header: 'Gender', width: 9 },
  { key: 'dateOfBirth', header: 'Date of Birth', width: 12 },
  { key: 'phone', header: 'Mobile Number', width: 14 },
  { key: 'email', header: 'Email', width: 26 },
  { key: 'company', header: 'Company', width: 16 },
  { key: 'locationName', header: 'Location', width: 20 },
  { key: 'departmentName', header: 'Department', width: 18 },
  { key: 'team', header: 'Team', width: 14 },
  { key: 'sectionName', header: 'Section', width: 14 },
  { key: 'designation', header: 'Designation', width: 20 },
  { key: 'employmentType', header: 'Employment Type', width: 14 },
  { key: 'status', header: 'Employment Status', width: 13 },
  { key: 'joiningDate', header: 'Joining Date', width: 12 },
  { key: 'confirmationDate', header: 'Confirmation Date', width: 13 },
  { key: 'resignationDate', header: 'Resignation Date', width: 13 },
  { key: 'exitDate', header: 'Last Working Date', width: 13 },
  { key: 'currentAddress', header: 'Present Address', width: 30 },
  { key: 'permanentAddress', header: 'Permanent Address', width: 30 },
  { key: 'district', header: 'District', width: 14 },
  { key: 'state', header: 'State', width: 12 },
  { key: 'pincode', header: 'PIN Code', width: 9 },
  { key: 'pfNo', header: 'PF Number', width: 18, sensitive: true },
  { key: 'uanNo', header: 'UAN', width: 14, sensitive: true },
  { key: 'esiNo', header: 'ESI Number', width: 14, sensitive: true },
  { key: 'bankName', header: 'Bank Name', width: 18 },
  { key: 'bankAccount', header: 'Bank Account', width: 18, sensitive: true },
  { key: 'bankIfsc', header: 'IFSC', width: 12, sensitive: true },
  { key: 'panNumber', header: 'PAN', width: 12, sensitive: true },
  { key: 'photo', header: 'Photo On File', width: 10 },
];

const MISSING_COLUMNS: Column[] = [
  { key: 'employeeCode', header: 'Employee ID', width: 12 },
  { key: 'fullName', header: 'Employee Name', width: 26 },
  { key: 'locationName', header: 'Location', width: 20 },
  { key: 'departmentName', header: 'Department', width: 18 },
  { key: 'designation', header: 'Designation', width: 20 },
  { key: 'status', header: 'Status', width: 12 },
  { key: 'missingCount', header: 'Missing Fields', width: 10 },
  { key: 'missing', header: 'Missing Information', width: 60 },
];

const ATTENDANCE_COLUMNS: Column[] = [
  { key: 'employeeCode', header: 'Employee ID', width: 12 },
  { key: 'fullName', header: 'Employee Name', width: 26 },
  { key: 'locationName', header: 'Location', width: 20 },
  { key: 'departmentName', header: 'Department', width: 18 },
  { key: 'designation', header: 'Designation', width: 20 },
  { key: 'presentDays', header: 'Days Present', width: 12 },
  { key: 'lateDays', header: 'Late Days', width: 10 },
  { key: 'absentDays', header: 'Absent (Recorded)', width: 14 },
  { key: 'weeklyOffs', header: 'Weekly Offs', width: 11 },
  { key: 'workedHours', header: 'Worked Hours', width: 12 },
  { key: 'overtimeHours', header: 'Overtime Hours', width: 13 },
];

const SCOPE_LABEL: Record<string, string> = {
  all: 'All employees', active: 'Active employees', inactive: 'Inactive employees', new: 'Newly added employees',
  updated: 'Recently updated employees', missing: 'Employees with missing information',
};

function dateOnly(v: any): string {
  return iso(v)?.slice(0, 10) || '';
}

async function fetchEmployees(req: ExportRequest): Promise<any[]> {
  const { sql, params } = await employeeWhere(req);
  return q(
    `SELECT ${await employeeSelect()}
     FROM employee e LEFT JOIN location l ON l.id = e.locationId LEFT JOIN department d ON d.id = e.departmentId
     LEFT JOIN excel_sync_row_state rs ON rs.employee_code = e.employeeCode
     WHERE ${sql} ORDER BY l.code, e.employeeCode LIMIT ${MAX_EXPORT_ROWS + 1}`,
    params
  );
}

async function buildRows(req: ExportRequest): Promise<{ columns: Column[]; rows: Array<Record<string, any>>; title: string }> {
  if (req.report === 'attendance') {
    const month = /^\d{4}-\d{2}$/.test(req.month || '') ? req.month! : new Date().toISOString().slice(0, 7);
    const [y, m] = month.split('-').map(Number);
    const from = `${month}-01`;
    // Half-open range: works for MySQL DATE and SQLite text dates with or without a time part.
    const next = new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10);
    const employees = await fetchEmployees({ ...req, scope: req.scope || 'active' });
    const ids = employees.map((e) => e.id);
    const stats = new Map<string, any>();
    // The local SQLite schema names columns differently (punchIn) and lacks some totals.
    const att = await getTableColumns('attendance', pool);
    const loginCol = att.has('actualLogin') ? 'actualLogin' : att.has('punchIn') ? 'punchIn' : null;
    const sumOf = (c: string) => (att.has(c) ? `SUM(${c})` : '0');
    for (let i = 0; i < ids.length && att.size; i += 500) {
      const slice = ids.slice(i, i + 500);
      const rows = await q<any>(
        `SELECT employeeId,
           ${loginCol ? `COUNT(DISTINCT CASE WHEN ${loginCol} IS NOT NULL THEN attendanceDate END)` : `SUM(CASE WHEN status = 'PRESENT' THEN 1 ELSE 0 END)`} AS presentDays,
           ${att.has('lateLoginSeconds') ? 'SUM(CASE WHEN lateLoginSeconds > 0 THEN 1 ELSE 0 END)' : '0'} AS lateDays,
           SUM(CASE WHEN status = 'ABSENT' THEN 1 ELSE 0 END) AS absentDays,
           SUM(CASE WHEN status = 'WEEKLY_OFF' THEN 1 ELSE 0 END) AS weeklyOffs,
           ${sumOf('effectiveWorkingSeconds')} AS workedSeconds,
           ${sumOf('overtimeSeconds')} AS overtimeSeconds
         FROM attendance WHERE attendanceDate >= ? AND attendanceDate < ? AND employeeId IN (${slice.map(() => '?').join(',')})
         GROUP BY employeeId`,
        [from, next, ...slice]
      );
      for (const r of rows) stats.set(r.employeeId, r);
    }
    return {
      title: `Attendance summary — ${month}`,
      columns: ATTENDANCE_COLUMNS,
      rows: employees.map((e) => {
        const s = stats.get(e.id) || {};
        return {
          ...e,
          presentDays: Number(s.presentDays || 0),
          lateDays: Number(s.lateDays || 0),
          absentDays: Number(s.absentDays || 0),
          weeklyOffs: Number(s.weeklyOffs || 0),
          workedHours: Math.round((Number(s.workedSeconds || 0) / 3600) * 10) / 10,
          overtimeHours: Math.round((Number(s.overtimeSeconds || 0) / 3600) * 10) / 10,
        };
      }),
    };
  }

  if (req.report === 'missing') {
    const employees = await fetchEmployees({ ...req, scope: 'missing' });
    const rows: any[] = [];
    for (const e of employees) {
      const missing = await missingFieldsOf(e);
      rows.push({ ...e, missing: missing.join(', '), missingCount: missing.length });
    }
    return { title: 'Missing information report', columns: MISSING_COLUMNS, rows };
  }

  const employees = await fetchEmployees(req);
  return {
    title: SCOPE_LABEL[req.scope || 'all'] || 'Employee master',
    columns: MASTER_COLUMNS,
    rows: employees.map((e) => ({
      ...e,
      dateOfBirth: dateOnly(e.dateOfBirth),
      joiningDate: dateOnly(e.joiningDate),
      confirmationDate: dateOnly(e.confirmationDate),
      resignationDate: dateOnly(e.resignationDate),
      exitDate: dateOnly(e.exitDate),
      photo: e.photoUrl ? 'Yes' : 'No',
    })),
  };
}

function cellValue(row: Record<string, any>, col: Column, showSensitive: boolean): string | number {
  const v = row[col.key];
  if (v === null || v === undefined) return '';
  if (col.sensitive && !showSensitive) return maskSensitive(v);
  return typeof v === 'number' ? v : String(v);
}

function logoPath(): string | null {
  for (const p of [
    path.resolve(process.cwd(), '..', 'frontend', 'public', 'images', 'bsc_logo.png'),
    path.resolve(process.cwd(), 'frontend', 'public', 'images', 'bsc_logo.png'),
  ]) if (fs.existsSync(p)) return p;
  return null;
}

async function photoPng(code: string, size: number): Promise<Buffer | null> {
  const p = storedPhotoPath(code, 'avatar');
  if (!p) return null;
  try {
    return await sharp(p).resize(size, size, { fit: 'cover', position: 'attention' }).png().toBuffer();
  } catch {
    return null;
  }
}

export async function buildExport(req: ExportRequest): Promise<{ buffer: Buffer; fileName: string; contentType: string; count: number; truncated: boolean }> {
  const { columns, rows: allRows, title } = await buildRows(req);
  const truncated = allRows.length > MAX_EXPORT_ROWS;
  const rows = allRows.slice(0, MAX_EXPORT_ROWS);
  const stamp = new Date().toISOString().slice(0, 10);
  const base = `bsc_textiles_${req.report}_${req.scope || 'all'}_${stamp}`;
  const maskedNote = req.showSensitive ? 'Statutory and bank columns are shown in full for your role.' : 'Statutory and bank columns are masked for your role.';

  if (req.format === 'csv') {
    const matrix = [columns.map((c) => c.header), ...rows.map((r) => columns.map((c) => cellValue(r, c, req.showSensitive)))];
    // guardFormulas neutralises cells starting with = + - @ (CSV injection).
    const csv = '\uFEFF' + toCsv(matrix, { guardFormulas: true });
    return { buffer: Buffer.from(csv, 'utf8'), fileName: `${base}.csv`, contentType: 'text/csv; charset=utf-8', count: rows.length, truncated };
  }

  if (req.format === 'xlsx') {
    const wb = new ExcelJS.Workbook();
    wb.creator = 'BSC Textiles HRMS';
    wb.created = new Date();
    const withPhotos = Boolean(req.includePhotos) && req.report === 'master' && rows.length <= MAX_PHOTO_ROWS;
    const ws = wb.addWorksheet('Employees', { views: [{ state: 'frozen', ySplit: 1, xSplit: 2 }] });
    const cols = withPhotos ? [{ key: '__photo', header: 'Photo', width: 9 } as Column, ...columns] : columns;
    ws.columns = cols.map((c) => ({ header: c.header, key: c.key, width: c.width }));
    const header = ws.getRow(1);
    header.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    header.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1346A1' } };
    header.alignment = { vertical: 'middle', wrapText: true };
    header.height = 30;
    for (const r of rows) {
      const values: Record<string, any> = {};
      for (const c of columns) values[c.key] = cellValue(r, c, req.showSensitive);
      ws.addRow(values);
    }
    // Text format keeps IDs/phones/account numbers exactly as stored.
    // (Only keys that are columns of this report: ExcelJS reads unknown keys as letter references.)
    const definedKeys = new Set(cols.map((c) => c.key));
    for (const key of ['employeeCode', 'phone', 'bankAccount', 'uanNo', 'pfNo', 'esiNo', 'pincode']) {
      if (definedKeys.has(key)) ws.getColumn(key).numFmt = '@';
    }
    ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: cols.length } };
    if (withPhotos) {
      for (let i = 0; i < rows.length; i++) {
        const png = await photoPng(String(rows[i].employeeCode), 64);
        ws.getRow(i + 2).height = 50;
        if (!png) continue;
        const id = wb.addImage({ buffer: png as any, extension: 'png' });
        ws.addImage(id, { tl: { col: 0.1, row: i + 1.1 }, ext: { width: 48, height: 48 } });
      }
    }
    const info = wb.addWorksheet('Report Info');
    info.columns = [{ width: 24 }, { width: 70 }];
    const filters = [
      ['Report', title], ['Generated', new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })], ['Generated by', req.generatedBy],
      ['Employees', String(rows.length) + (truncated ? ` (first ${MAX_EXPORT_ROWS} only)` : '')], ['Location filter', req.locationId || 'All permitted'],
      ['Department filter', req.departmentId || 'All'], ['Designation filter', req.designation || 'All'], ['Sensitive data', maskedNote],
    ];
    filters.forEach((f) => info.addRow(f));
    info.getColumn(1).font = { bold: true };
    const buffer = Buffer.from(await wb.xlsx.writeBuffer());
    return { buffer, fileName: `${base}.xlsx`, contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', count: rows.length, truncated };
  }

  // PDF — a readable subset of columns (wide master data belongs in XLSX).
  const pdfCols: Column[] =
    req.report === 'master'
      ? MASTER_COLUMNS.filter((c) => ['employeeCode', 'fullName', 'locationName', 'departmentName', 'designation', 'status', 'phone', 'joiningDate'].includes(c.key))
      : columns.filter((c) => c.key !== 'missingCount');
  const withPhotos = Boolean(req.includePhotos) && req.report === 'master' && rows.length <= MAX_PHOTO_ROWS;
  const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: 30, info: { Title: title, Author: 'BSC Textiles HRMS' } });
  const chunks: Buffer[] = [];
  doc.on('data', (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((resolve) => doc.on('end', () => resolve(Buffer.concat(chunks))));

  const pageW = doc.page.width - 60;
  const photoW = withPhotos ? 34 : 0;
  const weights = pdfCols.map((c) => c.width);
  const totalW = weights.reduce((a, b) => a + b, 0);
  const widths = weights.map((w) => ((pageW - photoW) * w) / totalW);
  const rowH = withPhotos ? 34 : 18;
  const logo = logoPath();

  const drawHeader = () => {
    let x = 30;
    if (logo) {
      try { doc.image(logo, 30, 22, { height: 30 }); x = 70; } catch { /* ignore */ }
    }
    doc.fillColor('#0b2f6b').font('Helvetica-Bold').fontSize(14).text(`BSC Textiles — ${title}`, x, 24);
    doc.fillColor('#555').font('Helvetica').fontSize(8)
      .text(`Generated ${new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} by ${req.generatedBy} · ${rows.length} employee(s) · ${maskedNote}`, x, 42);
    let cx = 30;
    const y = 62;
    doc.rect(30, y, pageW, 18).fill('#1346a1');
    doc.fillColor('#fff').font('Helvetica-Bold').fontSize(8);
    if (withPhotos) { doc.text('Photo', cx + 2, y + 5, { width: photoW - 4 }); cx += photoW; }
    pdfCols.forEach((c, i) => { doc.text(c.header, cx + 3, y + 5, { width: widths[i] - 6, ellipsis: true, lineBreak: false }); cx += widths[i]; });
    return y + 18;
  };

  let y = drawHeader();
  for (let i = 0; i < rows.length; i++) {
    if (y + rowH > doc.page.height - 30) {
      doc.addPage();
      y = drawHeader();
    }
    if (i % 2 === 1) doc.rect(30, y, pageW, rowH).fill('#f1f5fb');
    let cx = 30;
    if (withPhotos) {
      const png = await photoPng(String(rows[i].employeeCode), 60);
      if (png) doc.image(png, cx + 2, y + 2, { width: rowH - 4, height: rowH - 4 });
      else doc.rect(cx + 2, y + 2, rowH - 4, rowH - 4).fill('#d9dee8');
      cx += photoW;
    }
    doc.fillColor('#111').font('Helvetica').fontSize(7.5);
    pdfCols.forEach((c, k) => {
      doc.text(String(cellValue(rows[i], c, req.showSensitive)), cx + 3, y + (rowH - 8) / 2, { width: widths[k] - 6, ellipsis: true, lineBreak: false });
      cx += widths[k];
    });
    y += rowH;
  }
  if (!rows.length) doc.fillColor('#555').fontSize(10).text('No employees match the selected filters.', 30, y + 10);
  doc.end();
  const buffer = await done;
  return { buffer, fileName: `${base}.pdf`, contentType: 'application/pdf', count: rows.length, truncated };
}

/**
 * Excel error report: one line per failed row with its sheet, row number,
 * Employee ID, name, field, description, suggested correction and status.
 * Statutory values are already masked by `listErrors`.
 */
export async function buildErrorReport(f: { status?: string; jobRef?: string; code?: string; search?: string }, generatedBy: string) {
  const { listErrors } = await import('./queries.js');
  const rows: any[] = [];
  for (let page = 1; page <= 100; page++) {
    const chunk = await listErrors({ ...f, page, limit: 200 });
    rows.push(...chunk.errors);
    if (rows.length >= chunk.total || !chunk.errors.length) break;
  }
  const wb = new ExcelJS.Workbook();
  wb.creator = 'BSC Textiles HRMS';
  wb.created = new Date();
  const ws = wb.addWorksheet('Errors', { views: [{ state: 'frozen', ySplit: 1 }] });
  ws.columns = [
    { header: 'Job', key: 'jobRef', width: 24 },
    { header: 'Sheet', key: 'sheet', width: 18 },
    { header: 'Row Number', key: 'rowNo', width: 11 },
    { header: 'Employee ID', key: 'employeeCode', width: 14 },
    { header: 'Employee Name', key: 'employeeName', width: 26 },
    { header: 'Location', key: 'locationCode', width: 10 },
    { header: 'Field', key: 'field', width: 20 },
    { header: 'Error Code', key: 'code', width: 20 },
    { header: 'Error Description', key: 'message', width: 60 },
    { header: 'Suggested Correction', key: 'suggestion', width: 60 },
    { header: 'Status', key: 'status', width: 12 },
    { header: 'Recorded', key: 'createdAt', width: 20 },
  ];
  const header = ws.getRow(1);
  header.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  header.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1346A1' } };
  ws.getColumn('employeeCode').numFmt = '@';
  for (const r of rows) {
    ws.addRow({
      ...r,
      employeeCode: r.employeeCode || '',
      createdAt: r.createdAt ? new Date(r.createdAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) : '',
    });
  }
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: 12 } };
  const info = wb.addWorksheet('Report Info');
  info.columns = [{ width: 22 }, { width: 60 }];
  [
    ['Report', 'Excel synchronisation errors'],
    ['Generated', new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })],
    ['Generated by', generatedBy],
    ['Rows', String(rows.length)],
    ['Status filter', f.status || 'All'],
    ['Job filter', f.jobRef || 'All'],
  ].forEach((r) => info.addRow(r));
  const stamp = new Date().toISOString().slice(0, 10);
  return { buffer: Buffer.from(await wb.xlsx.writeBuffer()), fileName: `excel-sync-errors-${stamp}.xlsx`, count: rows.length };
}
