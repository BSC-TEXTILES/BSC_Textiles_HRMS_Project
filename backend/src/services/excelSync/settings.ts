/**
 * The one-time Excel synchronisation configuration.
 *
 * Lifecycle: NOT_CONFIGURED → DRAFT (saved, not yet confirmed) → ACTIVE
 * (confirmed once by an authorised Super Admin) ⇄ PAUSED.
 *
 * After confirmation every routine sync reuses the saved mapping with no
 * further prompts. Only a change to a *material* part of the configuration —
 * what is read, how columns map, which policies apply, who may upload — puts
 * it back into DRAFT for a single re-confirmation. Schedule, notification and
 * value-mapping (alias) edits apply immediately.
 */
import { z } from 'zod';
import { exec, q1, sha256 } from './db.js';
import { TARGET_KEYS } from './fieldCatalog.js';

export type ConfigStatus = 'NOT_CONFIGURED' | 'DRAFT' | 'ACTIVE' | 'PAUSED';

const roleList = z.array(z.string().regex(/^[A-Z_]{2,40}$/)).max(20);
const aliasMap = z.record(z.string().max(120), z.string().max(191)).default({});
const timeOfDay = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM (24-hour)');

export const settingsSchema = z.object({
  source: z
    .object({
      type: z.enum(['UPLOAD', 'FOLDER']).default('UPLOAD'),
      folderPath: z.string().max(500).default(''),
      filePattern: z.string().max(120).default('*.xlsx'),
    })
    .default({ type: 'UPLOAD', folderPath: '', filePattern: '*.xlsx' }),
  sheets: z
    .object({
      mode: z.enum(['ALL', 'SELECTED']).default('ALL'),
      selected: z.array(z.string().max(120)).max(50).default([]),
    })
    .default({ mode: 'ALL', selected: [] }),
  /** compact header → target key; shared by every sheet. */
  columnMapping: z.record(z.string().max(120), z.string().max(64)).default({}),
  /** Optional per-sheet header-row overrides (1-based). */
  headerRows: z.record(z.string().max(120), z.number().int().min(1).max(50)).default({}),
  valueMappings: z
    .object({
      location: aliasMap,
      department: aliasMap,
      designation: aliasMap,
      status: aliasMap,
    })
    .default({ location: {}, department: {}, designation: {}, status: {} }),
  photo: z
    .object({
      enabled: z.boolean().default(true),
      folderPath: z.string().max(500).default(''),
      useEmbeddedImages: z.boolean().default(true),
      replaceExisting: z.enum(['REPLACE', 'KEEP_EXISTING']).default('REPLACE'),
    })
    .default({ enabled: true, folderPath: '', useEmbeddedImages: true, replaceExisting: 'REPLACE' }),
  schedule: z
    .object({
      mode: z.enum(['MANUAL', 'INTERVAL', 'DAILY', 'CUSTOM']).default('MANUAL'),
      intervalMinutes: z.number().int().refine((n) => [5, 15, 30, 60].includes(n), 'Choose 5, 15, 30 or 60 minutes').default(15),
      dailyTime: timeOfDay.default('06:00'),
      customIntervalMinutes: z.number().int().min(5).max(1440).default(120),
      customDays: z.array(z.number().int().min(0).max(6)).max(7).default([1, 2, 3, 4, 5, 6]),
      customWindowStart: timeOfDay.default('08:00'),
      customWindowEnd: timeOfDay.default('20:00'),
      watchFolder: z.boolean().default(false),
    })
    .default({
      mode: 'MANUAL', intervalMinutes: 15, dailyTime: '06:00', customIntervalMinutes: 120,
      customDays: [1, 2, 3, 4, 5, 6], customWindowStart: '08:00', customWindowEnd: '20:00', watchFolder: false,
    }),
  policies: z
    .object({
      requireEmployeeId: z.boolean().default(true),
      requireIdMatchForUpdate: z.boolean().default(true),
      sensitiveChanges: z.enum(['APPROVAL', 'AUTO', 'IGNORE']).default('APPROVAL'),
      statusChanges: z.enum(['AUTO', 'APPROVAL']).default('AUTO'),
      allowSingleName: z.boolean().default(true),
    })
    .default({ requireEmployeeId: true, requireIdMatchForUpdate: true, sensitiveChanges: 'APPROVAL', statusChanges: 'AUTO', allowSingleName: true }),
  roles: z
    .object({
      upload: roleList.default(['SUPER_ADMIN', 'ADMIN', 'HR', 'HR_MANAGER', 'HR_EXECUTIVE']),
      approve: roleList.default(['SUPER_ADMIN', 'ADMIN', 'HR_MANAGER']),
      export: roleList.default(['SUPER_ADMIN', 'ADMIN', 'HR', 'HR_MANAGER', 'HR_EXECUTIVE', 'PAYROLL_MANAGER']),
    })
    .default({
      upload: ['SUPER_ADMIN', 'ADMIN', 'HR', 'HR_MANAGER', 'HR_EXECUTIVE'],
      approve: ['SUPER_ADMIN', 'ADMIN', 'HR_MANAGER'],
      export: ['SUPER_ADMIN', 'ADMIN', 'HR', 'HR_MANAGER', 'HR_EXECUTIVE', 'PAYROLL_MANAGER'],
    }),
  notifications: z
    .object({
      onErrors: z.boolean().default(true),
      onNewEmployees: z.boolean().default(true),
      onPendingApprovals: z.boolean().default(true),
    })
    .default({ onErrors: true, onNewEmployees: true, onPendingApprovals: true }),
});

export type ExcelSyncSettings = z.infer<typeof settingsSchema>;

export interface ConfigRecord {
  status: ConfigStatus;
  settings: ExcelSyncSettings;
  version: number;
  materialHash: string | null;
  confirmedBy: string | null;
  confirmedByName: string | null;
  confirmedAt: string | null;
  nextRunAt: Date | null;
  lastCheckedAt: Date | null;
  lastSuccessAt: Date | null;
  ingestTokenHint: string | null;
  ingestTokenHash: string | null;
  updatedByName: string | null;
  updatedAt: string | null;
}

const CONFIG_ID = 'default';

export function defaultSettings(): ExcelSyncSettings {
  return settingsSchema.parse({});
}

/** Hash of the parts whose change must be re-confirmed. */
export function materialHash(s: ExcelSyncSettings): string {
  const material = {
    source: s.source,
    sheets: s.sheets,
    columnMapping: Object.fromEntries(Object.entries(s.columnMapping).sort()),
    headerRows: s.headerRows,
    photo: s.photo,
    policies: s.policies,
    roles: s.roles,
  };
  return sha256(JSON.stringify(material));
}

function toDate(v: any): Date | null {
  if (!v) return null;
  const d = v instanceof Date ? v : new Date(String(v).replace(' ', 'T'));
  return Number.isNaN(d.getTime()) ? null : d;
}

export async function loadConfig(): Promise<ConfigRecord> {
  const row: any = await q1('SELECT * FROM excel_sync_config WHERE id = ?', [CONFIG_ID]);
  if (!row) {
    return {
      status: 'NOT_CONFIGURED', settings: defaultSettings(), version: 0, materialHash: null,
      confirmedBy: null, confirmedByName: null, confirmedAt: null, nextRunAt: null, lastCheckedAt: null,
      lastSuccessAt: null, ingestTokenHint: null, ingestTokenHash: null, updatedByName: null, updatedAt: null,
    };
  }
  let settings: ExcelSyncSettings;
  try {
    settings = settingsSchema.parse(JSON.parse(row.config_json || '{}'));
  } catch {
    settings = defaultSettings();
  }
  return {
    status: row.status as ConfigStatus,
    settings,
    version: Number(row.version || 0),
    materialHash: row.config_hash || null,
    confirmedBy: row.confirmed_by || null,
    confirmedByName: row.confirmed_by_name || null,
    confirmedAt: toDate(row.confirmed_at)?.toISOString() ?? null,
    nextRunAt: toDate(row.next_run_at),
    lastCheckedAt: toDate(row.last_checked_at),
    lastSuccessAt: toDate(row.last_success_at),
    ingestTokenHint: row.ingest_token_hint || null,
    ingestTokenHash: row.ingest_token_hash || null,
    updatedByName: row.updated_by_name || null,
    updatedAt: toDate(row.updated_at)?.toISOString() ?? null,
  };
}

export function validateMapping(settings: ExcelSyncSettings): string[] {
  const problems: string[] = [];
  const targets = Object.values(settings.columnMapping).filter(Boolean);
  for (const t of targets) if (!TARGET_KEYS.has(t)) problems.push(`"${t}" is not a supported destination field`);
  const seen = new Set<string>();
  for (const t of targets) {
    if (seen.has(t)) problems.push(`Destination field "${t}" is mapped from more than one column`);
    seen.add(t);
  }
  if (!targets.includes('employee_id')) problems.push('Map one column to Employee ID — it is the unique identifier used to match employees.');
  if (!targets.includes('full_name') && !targets.includes('first_name')) problems.push('Map the employee name (Full Name or First Name).');
  if (!targets.includes('location_code')) problems.push('Map the Location / Branch column so each employee is assigned to the right store.');
  if (settings.source.type === 'FOLDER' && !settings.source.folderPath.trim()) problems.push('Enter the source folder path for automatic file detection.');
  if (settings.schedule.mode !== 'MANUAL' && settings.source.type !== 'FOLDER') {
    problems.push('Scheduled synchronisation needs a source folder (Source → Watched folder).');
  }
  if (settings.schedule.watchFolder && settings.source.type !== 'FOLDER') problems.push('Automatic file detection needs a source folder.');
  return problems;
}

interface Actor {
  id: string;
  name: string;
}

/** Save settings. Material changes to an ACTIVE/PAUSED config require re-confirmation. */
export async function saveSettings(
  input: unknown,
  actor: Actor,
  opts: { allowMaterial: boolean }
): Promise<{ record: ConfigRecord; requiresConfirmation: boolean; materialChanged: boolean }> {
  const settings = settingsSchema.parse(input);
  const current = await loadConfig();
  const newHash = materialHash(settings);
  const materialChanged = current.materialHash !== newHash;

  if (materialChanged && !opts.allowMaterial && current.status !== 'NOT_CONFIGURED') {
    const err: any = new Error('Only a Super Admin may change the column mapping, source, policies or authorised roles.');
    err.status = 403;
    throw err;
  }

  let status: ConfigStatus = current.status;
  if (current.status === 'NOT_CONFIGURED') status = 'DRAFT';
  else if (materialChanged && (current.status === 'ACTIVE' || current.status === 'PAUSED')) status = 'DRAFT';

  const now = new Date();
  const json = JSON.stringify(settings);
  if (current.status === 'NOT_CONFIGURED') {
    await exec(
      `INSERT INTO excel_sync_config (id, status, config_json, config_hash, version, updated_by, updated_by_name, created_at, updated_at)
       VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)`,
      [CONFIG_ID, status, json, status === 'DRAFT' ? null : newHash, actor.id, actor.name, now, now]
    );
  } else {
    await exec(
      `UPDATE excel_sync_config SET status = ?, config_json = ?, version = version + 1, updated_by = ?, updated_by_name = ?, updated_at = ?,
         config_hash = CASE WHEN ? = 'DRAFT' THEN config_hash ELSE ? END
       WHERE id = ?`,
      [status, json, actor.id, actor.name, now, status, newHash, CONFIG_ID]
    );
  }
  if (status === 'ACTIVE') await refreshNextRun(settings);
  const record = await loadConfig();
  return { record, requiresConfirmation: status === 'DRAFT', materialChanged };
}

/** The single confirmation that activates automatic synchronisation. */
export async function confirmConfig(actor: Actor): Promise<ConfigRecord> {
  const current = await loadConfig();
  if (current.status === 'NOT_CONFIGURED') throw Object.assign(new Error('Save the configuration before confirming it.'), { status: 400 });
  const problems = validateMapping(current.settings);
  if (problems.length) throw Object.assign(new Error(problems.join(' ')), { status: 400, problems });
  const now = new Date();
  await exec(
    `UPDATE excel_sync_config SET status = 'ACTIVE', config_hash = ?, confirmed_by = ?, confirmed_by_name = ?, confirmed_at = ?, updated_at = ? WHERE id = ?`,
    [materialHash(current.settings), actor.id, actor.name, now, now, CONFIG_ID]
  );
  await refreshNextRun(current.settings);
  return loadConfig();
}

export async function setPaused(paused: boolean, actor: Actor): Promise<ConfigRecord> {
  const current = await loadConfig();
  if (paused && current.status !== 'ACTIVE') throw Object.assign(new Error('Only an active configuration can be paused.'), { status: 400 });
  if (!paused && current.status !== 'PAUSED') throw Object.assign(new Error('The configuration is not paused.'), { status: 400 });
  await exec(`UPDATE excel_sync_config SET status = ?, updated_by = ?, updated_by_name = ?, updated_at = ? WHERE id = ?`, [
    paused ? 'PAUSED' : 'ACTIVE', actor.id, actor.name, new Date(), CONFIG_ID,
  ]);
  if (!paused) await refreshNextRun(current.settings);
  return loadConfig();
}

export async function refreshNextRun(settings: ExcelSyncSettings, from = new Date()): Promise<Date | null> {
  const next = computeNextRun(settings.schedule, from);
  await exec('UPDATE excel_sync_config SET next_run_at = ? WHERE id = ?', [next, CONFIG_ID]);
  return next;
}

export async function markChecked(fields: { lastCheckedAt?: Date; lastSuccessAt?: Date; nextRunAt?: Date | null }): Promise<void> {
  const sets: string[] = [];
  const params: any[] = [];
  if (fields.lastCheckedAt) { sets.push('last_checked_at = ?'); params.push(fields.lastCheckedAt); }
  if (fields.lastSuccessAt) { sets.push('last_success_at = ?'); params.push(fields.lastSuccessAt); }
  if (fields.nextRunAt !== undefined) { sets.push('next_run_at = ?'); params.push(fields.nextRunAt); }
  if (!sets.length) return;
  params.push(CONFIG_ID);
  await exec(`UPDATE excel_sync_config SET ${sets.join(', ')} WHERE id = ?`, params);
}

export async function setIngestToken(tokenHash: string | null, hint: string | null): Promise<void> {
  await exec('UPDATE excel_sync_config SET ingest_token_hash = ?, ingest_token_hint = ? WHERE id = ?', [tokenHash, hint, CONFIG_ID]);
}

// ─────────────────────────────────────────────────────────────────────────────
// Scheduling — all wall-clock rules are evaluated in India Standard Time
// (UTC+05:30, no daylight saving), independent of the server's timezone.
// ─────────────────────────────────────────────────────────────────────────────
const IST_OFFSET_MS = 330 * 60_000;

function istParts(d: Date) {
  const t = new Date(d.getTime() + IST_OFFSET_MS);
  return { y: t.getUTCFullYear(), m: t.getUTCMonth(), d: t.getUTCDate(), dow: t.getUTCDay(), minutes: t.getUTCHours() * 60 + t.getUTCMinutes() };
}

function fromIst(y: number, m: number, day: number, minutes: number): Date {
  return new Date(Date.UTC(y, m, day, 0, minutes) - IST_OFFSET_MS);
}

function hm(s: string): number {
  const [h, m] = s.split(':').map(Number);
  return h * 60 + m;
}

export function computeNextRun(schedule: ExcelSyncSettings['schedule'], from: Date): Date | null {
  switch (schedule.mode) {
    case 'MANUAL':
      return null;
    case 'INTERVAL':
      return new Date(from.getTime() + schedule.intervalMinutes * 60_000);
    case 'DAILY': {
      const p = istParts(from);
      const target = hm(schedule.dailyTime);
      const today = fromIst(p.y, p.m, p.d, target);
      return today.getTime() > from.getTime() ? today : fromIst(p.y, p.m, p.d + 1, target);
    }
    case 'CUSTOM': {
      const days = schedule.customDays.length ? schedule.customDays : [0, 1, 2, 3, 4, 5, 6];
      const start = hm(schedule.customWindowStart);
      const end = hm(schedule.customWindowEnd);
      const step = schedule.customIntervalMinutes;
      const candidate = new Date(from.getTime() + step * 60_000);
      for (let offset = 0; offset < 8; offset++) {
        const base = istParts(from);
        const dayStart = fromIst(base.y, base.m, base.d + offset, 0);
        const dp = istParts(dayStart);
        if (!days.includes(dp.dow)) continue;
        const windowStart = fromIst(dp.y, dp.m, dp.d, start);
        const windowEnd = fromIst(dp.y, dp.m, dp.d, end);
        if (offset === 0) {
          if (candidate.getTime() >= windowStart.getTime() && candidate.getTime() <= windowEnd.getTime()) return candidate;
          if (candidate.getTime() < windowStart.getTime()) return windowStart;
          continue;
        }
        return windowStart;
      }
      return null;
    }
    default:
      return null;
  }
}
