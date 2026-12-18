/**
 * Reads XLSX, XLS and CSV workbooks into plain string matrices, one per sheet.
 *
 * Spreadsheet values are normalised so they survive the round trip into the
 * validator unchanged:
 *   - employee codes / phone numbers stored as numbers never become 9.8E+09,
 *     and a "000123" custom number format keeps its leading zeros;
 *   - date cells become YYYY-MM-DD computed from the Excel serial itself, so
 *     no server timezone can shift a joining date by a day;
 *   - booleans become TRUE/FALSE; error cells (#N/A, #REF!) become blank.
 */
import ExcelJS from 'exceljs';
import * as XLSX from 'xlsx';
import { parseCsv, stripBom } from '../employeeCsvService.js';

export const MAX_SHEETS = 50;
export const MAX_ROWS_PER_SHEET = 100_000;
export const MAX_COLUMNS = 250;

export type WorkbookFormat = 'xlsx' | 'xls' | 'csv';

export interface SheetData {
  name: string;
  rows: string[][];
  truncated: boolean;
}

export interface WorkbookData {
  format: WorkbookFormat;
  sheets: SheetData[];
}

export function detectFormat(fileName: string, buffer: Buffer): WorkbookFormat {
  const lower = fileName.toLowerCase();
  // Magic numbers first: a renamed file is read as what it really is.
  if (buffer.length > 4 && buffer[0] === 0x50 && buffer[1] === 0x4b) return 'xlsx';
  if (buffer.length > 8 && buffer[0] === 0xd0 && buffer[1] === 0xcf && buffer[2] === 0x11 && buffer[3] === 0xe0) return 'xls';
  if (lower.endsWith('.csv') || lower.endsWith('.txt')) return 'csv';
  if (lower.endsWith('.xlsx') || lower.endsWith('.xlsm')) return 'xlsx';
  if (lower.endsWith('.xls')) return 'xls';
  return 'csv';
}

export function isSupportedFileName(fileName: string): boolean {
  return /\.(xlsx|xlsm|xls|csv)$/i.test(String(fileName || '').trim());
}

function cellToString(cell: XLSX.CellObject | undefined): string {
  if (!cell) return '';
  switch (cell.t) {
    case 's':
      return String(cell.v ?? '').trim();
    case 'b':
      return cell.v ? 'TRUE' : 'FALSE';
    case 'e':
    case 'z':
      return '';
    case 'd': {
      const d = cell.v as Date;
      return d instanceof Date && !Number.isNaN(d.getTime()) ? d.toISOString().slice(0, 10) : '';
    }
    case 'n': {
      const v = Number(cell.v);
      if (cell.z && XLSX.SSF.is_date(String(cell.z))) {
        const p = XLSX.SSF.parse_date_code(v);
        if (p && p.y > 1900) return `${p.y}-${String(p.m).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`;
      }
      const formatted = typeof cell.w === 'string' ? cell.w.trim() : '';
      // Custom formats such as "000000" keep the leading zeros HR typed.
      if (formatted && /^\d+$/.test(formatted)) return formatted;
      if (Number.isInteger(v)) return BigInt(Math.trunc(v)).toString();
      return String(v);
    }
    default:
      return String(cell.v ?? '').trim();
  }
}

function readSpreadsheet(buffer: Buffer, format: WorkbookFormat): SheetData[] {
  const wb = XLSX.read(buffer, {
    type: 'buffer',
    cellDates: false,
    cellNF: true,
    cellText: true,
    cellFormula: false,
    cellHTML: false,
    sheetRows: MAX_ROWS_PER_SHEET + 1,
    WTF: false,
  });
  const out: SheetData[] = [];
  for (const name of wb.SheetNames.slice(0, MAX_SHEETS)) {
    const ws = wb.Sheets[name];
    if (!ws || !ws['!ref']) {
      out.push({ name, rows: [], truncated: false });
      continue;
    }
    const range = XLSX.utils.decode_range(ws['!ref']);
    const lastCol = Math.min(range.e.c, range.s.c + MAX_COLUMNS - 1);
    const lastRow = Math.min(range.e.r, MAX_ROWS_PER_SHEET);
    const rows: string[][] = [];
    for (let r = 0; r <= lastRow; r++) {
      const row: string[] = [];
      for (let c = 0; c <= lastCol; c++) {
        row.push(r < range.s.r || c < range.s.c ? '' : cellToString(ws[XLSX.utils.encode_cell({ r, c })]));
      }
      rows.push(row);
    }
    const full = ws['!fullref'] ? XLSX.utils.decode_range(String(ws['!fullref'])) : range;
    out.push({ name, rows: trimTrailing(rows), truncated: full.e.r > MAX_ROWS_PER_SHEET });
  }
  void format;
  return out;
}

function trimTrailing(rows: string[][]): string[][] {
  let end = rows.length;
  while (end > 0 && rows[end - 1].every((v) => !v)) end--;
  const trimmed = rows.slice(0, end);
  let width = 0;
  for (const r of trimmed) {
    for (let i = r.length - 1; i >= 0; i--) {
      if (r[i]) {
        width = Math.max(width, i + 1);
        break;
      }
    }
  }
  return trimmed.map((r) => r.slice(0, width));
}

export function readWorkbook(buffer: Buffer, fileName: string): WorkbookData {
  if (!buffer || buffer.length === 0) throw new Error('The uploaded file is empty.');
  const format = detectFormat(fileName, buffer);

  if (format === 'csv') {
    const text = stripBom(buffer.toString('utf8'));
    if (/[\x00-\x08\x0E-\x1F]/.test(text.slice(0, 4096))) {
      throw new Error('The file is neither a valid Excel workbook nor a UTF-8 CSV file.');
    }
    const parsed = parseCsv(text).map((r) => r.map((c) => String(c ?? '').trim()));
    const truncated = parsed.length > MAX_ROWS_PER_SHEET + 1;
    const name = fileName.replace(/\.[^.]+$/, '') || 'CSV';
    return { format, sheets: [{ name, rows: trimTrailing(parsed.slice(0, MAX_ROWS_PER_SHEET + 1)), truncated }] };
  }

  // The content must really be what the extension claims: SheetJS would otherwise read any
  // text file named .xlsx as a one-column sheet and a corrupt file would "succeed".
  const isZip = buffer[0] === 0x50 && buffer[1] === 0x4b;
  const isOle = buffer.length > 8 && buffer[0] === 0xd0 && buffer[1] === 0xcf && buffer[2] === 0x11 && buffer[3] === 0xe0;
  const head = stripBom(buffer.subarray(0, 512).toString('utf8')).trimStart();
  const isMarkup = head.startsWith('<'); // Excel 2003 XML / HTML tables saved as .xls by older systems
  if ((format === 'xlsx' && !isZip) || (format === 'xls' && !isOle && !isMarkup)) {
    throw new Error('The file is not a valid Excel workbook (it may be damaged, password-protected or renamed). Open it in Excel and save it again as .xlsx.');
  }
  try {
    return { format, sheets: readSpreadsheet(buffer, format) };
  } catch (err: any) {
    throw new Error(`The workbook could not be read (${err?.message || 'invalid format'}). Re-save it as .xlsx and try again.`);
  }
}

/**
 * Pictures placed inside an XLSX sheet, keyed by sheet name and the 0-based
 * row their top-left corner sits on. Used to sync photographs that HR pasted
 * next to each employee row. XLS/CSV cannot carry anchored pictures.
 */
export async function extractEmbeddedImages(
  buffer: Buffer
): Promise<Map<string, Map<number, { buffer: Buffer; extension: string }>>> {
  const result = new Map<string, Map<number, { buffer: Buffer; extension: string }>>();
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(buffer as any);
  } catch {
    return result;
  }
  wb.eachSheet((ws) => {
    const images = (ws as any).getImages?.() || [];
    if (!images.length) return;
    const byRow = new Map<number, { buffer: Buffer; extension: string }>();
    const ambiguous = new Set<number>();
    for (const img of images) {
      const media = (wb as any).getImage(Number(img.imageId));
      const row = Math.floor(Number(img.range?.tl?.nativeRow ?? img.range?.tl?.row ?? -1));
      if (!media?.buffer || row < 0) continue;
      // Two pictures on one row cannot be attributed safely — skip both.
      if (byRow.has(row)) {
        ambiguous.add(row);
        continue;
      }
      byRow.set(row, { buffer: Buffer.from(media.buffer), extension: String(media.extension || 'png') });
    }
    for (const r of ambiguous) byRow.delete(r);
    if (byRow.size) result.set(ws.name, byRow);
  });
  return result;
}
