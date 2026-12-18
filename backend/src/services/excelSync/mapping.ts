/**
 * Turns workbook sheets into canonical employee records using the saved
 * column mapping and value mappings.
 */
import { loadReferenceData, type ReferenceData } from '../employeeImportService.js';
import { isEmployeeCodeAcceptedByDatabase } from '../employeeIdService.js';
import { compactHeader, headerScore, suggestMapping, type MappingSuggestion } from './fieldCatalog.js';
import type { ExcelSyncSettings } from './settings.js';
import type { SheetData, WorkbookData } from './workbookReader.js';

export interface CanonicalRecord {
  sheet: string;
  /** 1-based row number as Excel shows it. */
  rowNo: number;
  values: Record<string, string>;
  /** Pre-validation problems (missing / duplicate / malformed Employee ID). */
  issues: Array<{ code: string; field: string; message: string; suggestion: string }>;
  photo?: { buffer: Buffer; extension: string };
  /** When the record comes from corrected errors, the ids of those error entries. */
  sourceErrorIds?: string[];
}

export interface SheetSummary {
  name: string;
  headerRow: number | null;
  dataRows: number;
  mappedColumns: number;
  included: boolean;
  reason?: string;
  unmappedHeaders: string[];
  refusedHeaders: Array<{ header: string; reason: string }>;
  truncated: boolean;
}

const MAX_HEADER_SCAN = 15;

export function detectHeaderRow(rows: string[][]): number {
  let best = -1;
  let bestScore = 1;
  for (let i = 0; i < Math.min(rows.length, MAX_HEADER_SCAN); i++) {
    const score = headerScore(rows[i] || []);
    if (score > bestScore) {
      best = i;
      bestScore = score;
    }
  }
  return best;
}

export function sheetIncluded(name: string, settings: ExcelSyncSettings): boolean {
  if (settings.sheets.mode === 'ALL') return true;
  return settings.sheets.selected.some((s) => s.trim().toLowerCase() === name.trim().toLowerCase());
}

/** Analysis used by the Upload / Setup preview: headers, suggested mapping, first rows. */
export interface SheetAnalysis {
  name: string;
  headerRow: number | null;
  headers: string[];
  suggestions: MappingSuggestion[];
  sampleRows: string[][];
  dataRows: number;
  truncated: boolean;
}

export function analyseSheets(workbook: WorkbookData, settings: ExcelSyncSettings): SheetAnalysis[] {
  return workbook.sheets.map((sheet) => {
    const override = settings.headerRows[sheet.name];
    const headerIdx = override ? override - 1 : detectHeaderRow(sheet.rows);
    if (headerIdx < 0 || !sheet.rows[headerIdx]) {
      return { name: sheet.name, headerRow: null, headers: [], suggestions: [], sampleRows: sheet.rows.slice(0, 5), dataRows: 0, truncated: sheet.truncated };
    }
    const headers = sheet.rows[headerIdx].map((h) => String(h || '').trim());
    const auto = suggestMapping(headers);
    // A saved mapping always wins over the automatic suggestion.
    const suggestions = auto.map((s) => {
      const saved = settings.columnMapping[compactHeader(s.header)];
      if (saved !== undefined) return { ...s, target: saved || null, confidence: saved ? 1 : 0 };
      return s;
    });
    const body = sheet.rows.slice(headerIdx + 1).filter((r) => r.some((c) => String(c || '').trim()));
    return {
      name: sheet.name,
      headerRow: headerIdx + 1,
      headers,
      suggestions,
      sampleRows: body.slice(0, 20),
      dataRows: body.length,
      truncated: sheet.truncated,
    };
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Value mapping
// ─────────────────────────────────────────────────────────────────────────────

export interface ValueResolver {
  location(value: string): string;
  department(value: string): string;
  designation(value: string): string;
  status(value: string): string;
}

export function buildValueResolver(settings: ExcelSyncSettings, ref: ReferenceData): ValueResolver {
  const vm = settings.valueMappings;
  const lookup = (map: Record<string, string>, value: string) => map[compactHeader(value)] ?? map[value.trim()] ?? null;

  return {
    location(value) {
      const v = value.trim();
      if (!v) return v;
      const mapped = lookup(vm.location, v);
      if (mapped) return mapped;
      const c = compactHeader(v);
      const exact =
        ref.locations.find((l) => compactHeader(l.code) === c) ||
        ref.locations.find((l) => compactHeader(l.name) === c);
      if (exact) return exact.code;
      // "Belagavi" → "Belagavi Head Store" only when exactly one store contains the word.
      const partial = ref.locations.filter((l) => c.length >= 4 && compactHeader(l.name).includes(c));
      if (partial.length === 1) return partial[0].code;
      return v;
    },
    department(value) {
      const v = value.trim();
      if (!v) return v;
      return lookup(vm.department, v) ?? v;
    },
    designation(value) {
      const v = value.trim();
      if (!v) return v;
      return lookup(vm.designation, v) ?? v.replace(/\s+/g, ' ');
    },
    status(value) {
      const v = value.trim();
      if (!v) return v;
      const mapped = lookup(vm.status, v);
      if (mapped) return mapped;
      const c = compactHeader(v);
      if (['working', 'active', 'present', 'inservice', 'onroll', 'onrolls', 'current', 'yes'].includes(c)) return 'ACTIVE';
      if (['left', 'resigned', 'relieved', 'exited', 'terminated', 'absconded', 'retired', 'separated'].includes(c)) return 'TERMINATED';
      if (['inactive', 'suspended', 'hold', 'onhold'].includes(c)) return 'INACTIVE';
      if (['onleave', 'leave', 'longleave', 'maternityleave'].includes(c)) return 'ON_LEAVE';
      return v;
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Record building
// ─────────────────────────────────────────────────────────────────────────────

export interface BuildResult {
  records: CanonicalRecord[];
  sheets: SheetSummary[];
}

export async function buildRecords(
  workbook: WorkbookData,
  settings: ExcelSyncSettings,
  embedded?: Map<string, Map<number, { buffer: Buffer; extension: string }>>
): Promise<BuildResult> {
  const ref = await loadReferenceData();
  const resolve = buildValueResolver(settings, ref);
  const records: CanonicalRecord[] = [];
  const sheets: SheetSummary[] = [];

  for (const sheet of workbook.sheets) {
    sheets.push(processSheet(sheet, settings, resolve, records, embedded?.get(sheet.name)));
  }

  flagIdentityProblems(records, settings);
  return { records, sheets };
}

function processSheet(
  sheet: SheetData,
  settings: ExcelSyncSettings,
  resolve: ValueResolver,
  out: CanonicalRecord[],
  images?: Map<number, { buffer: Buffer; extension: string }>
): SheetSummary {
  const summary: SheetSummary = {
    name: sheet.name, headerRow: null, dataRows: 0, mappedColumns: 0, included: false,
    unmappedHeaders: [], refusedHeaders: [], truncated: sheet.truncated,
  };
  if (!sheetIncluded(sheet.name, settings)) {
    summary.reason = 'Not selected in the synchronisation settings';
    return summary;
  }
  const override = settings.headerRows[sheet.name];
  const headerIdx = override ? override - 1 : detectHeaderRow(sheet.rows);
  if (headerIdx < 0 || !sheet.rows[headerIdx]) {
    summary.reason = 'No recognisable header row (e.g. "Employee ID", "Name") in the first 15 rows';
    return summary;
  }
  summary.headerRow = headerIdx + 1;

  const columns: Array<{ index: number; target: string }> = [];
  const used = new Set<string>();
  sheet.rows[headerIdx].forEach((header, index) => {
    const h = compactHeader(header);
    if (!h) return;
    const target = settings.columnMapping[h];
    if (target && !used.has(target)) {
      columns.push({ index, target });
      used.add(target);
    } else if (!target) {
      const refused = suggestMapping([header])[0]?.refusedReason;
      if (refused) summary.refusedHeaders.push({ header: String(header), reason: refused });
      else summary.unmappedHeaders.push(String(header));
    }
  });
  summary.mappedColumns = columns.length;
  if (!used.has('employee_id') && !used.has('full_name') && !used.has('first_name')) {
    summary.reason = 'The sheet has no Employee ID or Name column (looks like a summary sheet) — skipped';
    return summary;
  }
  summary.included = true;

  for (let r = headerIdx + 1; r < sheet.rows.length; r++) {
    const raw = sheet.rows[r];
    if (!raw || raw.every((c) => !String(c || '').trim())) continue;
    const values: Record<string, string> = {};
    for (const col of columns) {
      values[col.target] = String(raw[col.index] ?? '').trim();
    }
    if (values.location_code !== undefined) values.location_code = resolve.location(values.location_code);
    if (values.department !== undefined) values.department = resolve.department(values.department);
    if (values.designation !== undefined) values.designation = resolve.designation(values.designation);
    if (values.employment_status !== undefined) values.employment_status = resolve.status(values.employment_status);
    if (values.employee_id) values.employee_id = values.employee_id.replace(/\s+/g, '');
    if (values.reporting_manager_employee_id) values.reporting_manager_employee_id = values.reporting_manager_employee_id.replace(/\s+/g, '');

    summary.dataRows++;
    out.push({ sheet: sheet.name, rowNo: r + 1, values, issues: [], photo: images?.get(r) });
  }
  return summary;
}

/** Whole-file checks the per-chunk validator cannot see. */
export function flagIdentityProblems(records: CanonicalRecord[], settings: ExcelSyncSettings): void {
  const byId = new Map<string, CanonicalRecord[]>();
  for (const rec of records) {
    const id = rec.values.employee_id || '';
    if (!id) {
      if (settings.policies.requireEmployeeId) {
        rec.issues.push({
          code: 'MISSING_ID',
          field: 'employee_id',
          message: 'Employee ID is missing — the row cannot be matched safely',
          suggestion: 'Enter the employee\'s ID. New employees must also be given an ID in the master file.',
        });
      }
      continue;
    }
    if (!isEmployeeCodeAcceptedByDatabase(id)) {
      rec.issues.push({
        code: 'INVALID_ID',
        field: 'employee_id',
        message: `Employee ID "${id}" is not valid — IDs contain digits only (1–30 characters)`,
        suggestion: 'Remove letters, spaces and symbols from the Employee ID.',
      });
      continue;
    }
    const key = id.toLowerCase();
    if (!byId.has(key)) byId.set(key, []);
    byId.get(key)!.push(rec);
  }
  for (const [id, group] of byId) {
    if (group.length < 2) continue;
    const where = group.map((g) => `${g.sheet} row ${g.rowNo}`).join(', ');
    for (const rec of group) {
      rec.issues.push({
        code: 'DUPLICATE_ID',
        field: 'employee_id',
        message: `Employee ID ${id} appears ${group.length} times (${where}); none of these rows were applied`,
        suggestion: 'Keep exactly one row per Employee ID, then retry the corrected row.',
      });
    }
  }
}
