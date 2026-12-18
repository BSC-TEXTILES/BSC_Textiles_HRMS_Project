/**
 * Client helpers for the Excel Management module (`/api/excel-sync`).
 *
 * Every number shown in these screens comes from the API; nothing here
 * fabricates data. Files are sent as raw bytes with their name in the
 * `X-File-Name` header (the backend never trusts it for paths).
 */
import api from '@/lib/api';

export type Capability =
  | 'dashboard'
  | 'upload'
  | 'configure'
  | 'settings'
  | 'export'
  | 'exportSensitive'
  | 'master'
  | 'approve'
  | 'audit'
  | 'errors';

export type ConfigStatus = 'NOT_CONFIGURED' | 'DRAFT' | 'ACTIVE' | 'PAUSED';

export interface ExcelMe {
  role: string;
  capabilities: Capability[];
  locationId: string | null;
  configStatus: ConfigStatus;
}

export interface JobView {
  jobRef: string;
  trigger: string;
  sourceName: string | null;
  fileSize: number;
  fingerprint: string | null;
  status: string;
  fullResync: boolean;
  attempts: number;
  progressChunk: number;
  totalChunks: number;
  totalRows: number;
  created: number;
  updated: number;
  unchanged: number;
  failed: number;
  pending: number;
  conflicts: number;
  skipped: number;
  absent: number;
  photos: number;
  duplicateOf: string | null;
  errorMessage: string | null;
  requestedByName: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  durationMs: number;
  createdAt: string | null;
  summary: any;
  sheets: any;
}

export interface JobEvent {
  jobRef: string;
  status: string;
  trigger: string;
  sourceName: string | null;
  progressChunk: number;
  totalChunks: number;
  totalRows: number;
  created: number;
  updated: number;
  unchanged: number;
  failed: number;
  pending: number;
  conflicts: number;
}

export const WORKBOOK_ACCEPT = '.xlsx,.xlsm,.xls,.csv';
export const PHOTO_ACCEPT = '.jpg,.jpeg,.png,.webp,.zip';
export const MAX_WORKBOOK_BYTES = 60 * 1024 * 1024;
export const MAX_PHOTO_UPLOAD_BYTES = 250 * 1024 * 1024;

/** POST a file as raw bytes. Large workbooks get a long timeout; progress is reported 0–100. */
export async function uploadRaw<T = any>(
  url: string,
  file: File,
  onProgress?: (pct: number) => void
): Promise<T> {
  const res = await api.post(url, file, {
    headers: {
      'Content-Type': 'application/octet-stream',
      'X-File-Name': encodeURIComponent(file.name),
    },
    timeout: 10 * 60 * 1000,
    transformRequest: [(data: any) => data],
    onUploadProgress: (e: any) => {
      if (onProgress && e.total) onProgress(Math.round((e.loaded / e.total) * 100));
    },
  } as any);
  return res.data as T;
}

/** Download a binary export and hand it to the browser. Returns the row count reported by the server. */
export async function downloadExport(params: Record<string, string | undefined>, url = '/excel-sync/export'): Promise<{ count: number; truncated: boolean; fileName: string }> {
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') clean[k] = v;
  const res = await api.get(url, { params: { ...clean, _t: Date.now() }, responseType: 'blob', timeout: 5 * 60 * 1000 } as any);
  const disposition = String(res.headers?.['content-disposition'] || '');
  const fileName = /filename="([^"]+)"/.exec(disposition)?.[1] || `employees.${clean.format || 'xlsx'}`;
  const href = URL.createObjectURL(res.data as Blob);
  const a = document.createElement('a');
  a.href = href;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(href), 10_000);
  return {
    count: Number(res.headers?.['x-export-count'] || 0),
    truncated: res.headers?.['x-export-truncated'] === 'true',
    fileName,
  };
}

/** Readable message from an API error, including blob error bodies from downloads. */
export async function errorText(err: any, fallback = 'Something went wrong'): Promise<string> {
  const data = err?.response?.data;
  if (data instanceof Blob) {
    try {
      const parsed = JSON.parse(await data.text());
      return parsed.message || parsed.error || fallback;
    } catch {
      return fallback;
    }
  }
  if (err?.response?.status === 429) return 'Too many requests — wait a minute and try again.';
  return data?.message || data?.error || err?.message || fallback;
}

export function errorTextSync(err: any, fallback = 'Something went wrong'): string {
  const data = err?.response?.data;
  if (err?.response?.status === 429) return 'Too many requests — wait a minute and try again.';
  return data?.message || data?.error || err?.message || fallback;
}

const IST: Intl.DateTimeFormatOptions = { timeZone: 'Asia/Kolkata' };

export function fmtDateTime(value?: string | null): string {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('en-IN', { ...IST, day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

export function fmtDate(value?: string | null): string {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value).slice(0, 10);
  return d.toLocaleDateString('en-IN', { ...IST, day: '2-digit', month: 'short', year: 'numeric' });
}

export function fmtRelative(value?: string | null): string {
  if (!value) return 'never';
  const t = new Date(value).getTime();
  if (Number.isNaN(t)) return '—';
  const diff = Math.round((Date.now() - t) / 1000);
  const abs = Math.abs(diff);
  const suffix = diff >= 0 ? 'ago' : 'from now';
  if (abs < 45) return diff >= 0 ? 'just now' : 'in a moment';
  if (abs < 3600) return `${Math.round(abs / 60)} min ${suffix}`;
  if (abs < 86_400) return `${Math.round(abs / 3600)} h ${suffix}`;
  return `${Math.round(abs / 86_400)} d ${suffix}`;
}

export function fmtDuration(ms?: number | null): string {
  if (!ms) return '—';
  if (ms < 1000) return `${ms} ms`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m ${s % 60}s`;
}

export function fmtBytes(n?: number | null): string {
  if (!n) return '—';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export const TRIGGER_LABEL: Record<string, string> = {
  UPLOAD: 'Upload',
  MANUAL: 'Sync Now',
  SCHEDULE: 'Scheduled',
  WATCH: 'Folder watch',
  API: 'Connector API',
  RETRY: 'Retry',
};

export const JOB_STATUS_LABEL: Record<string, string> = {
  QUEUED: 'Queued',
  RUNNING: 'Running',
  COMPLETED: 'Completed',
  COMPLETED_WITH_ERRORS: 'Completed with errors',
  FAILED: 'Failed',
  DUPLICATE: 'Duplicate file',
  CANCELLED: 'Cancelled',
};

export function jobStatusVariant(status: string): string {
  switch (status) {
    case 'COMPLETED':
      return 'success';
    case 'COMPLETED_WITH_ERRORS':
      return 'warning';
    case 'FAILED':
      return 'danger';
    case 'RUNNING':
    case 'QUEUED':
      return 'info';
    default:
      return 'gray';
  }
}

export const FIELD_LABEL: Record<string, string> = {
  '*': 'Profile created',
  firstName: 'First name',
  lastName: 'Last name',
  middleName: 'Middle name',
  fullName: 'Full name',
  fatherName: 'Father / husband name',
  phone: 'Mobile number',
  alternatePhone: 'Alternate mobile',
  email: 'Email',
  dateOfBirth: 'Date of birth',
  gender: 'Gender',
  locationId: 'Location',
  departmentId: 'Department',
  sectionId: 'Section',
  designation: 'Designation',
  status: 'Status',
  joiningDate: 'Joining date',
  confirmationDate: 'Confirmation date',
  resignationDate: 'Resignation date',
  exitDate: 'Last working date',
  pfNo: 'PF number',
  uanNo: 'UAN',
  esiNo: 'ESI number',
  bankName: 'Bank name',
  bankAccount: 'Bank account',
  bankIfsc: 'IFSC',
  panNumber: 'PAN',
  photoUrl: 'Photograph',
  currentAddress: 'Current address',
  permanentAddress: 'Permanent address',
  pincode: 'PIN code',
  district: 'District',
  company: 'Company',
  team: 'Team',
};

export function fieldLabel(key: string): string {
  return FIELD_LABEL[key] || key.replace(/_/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^./, (c) => c.toUpperCase());
}

/** Same compaction the backend uses for saved column mappings. */
export function compactHeader(value: unknown): string {
  return String(value ?? '').replace(/^\uFEFF/, '').toLowerCase().replace(/[^a-z0-9]/g, '');
}
