/**
 * Excel Management & Automatic Synchronisation API — mounted at /api/excel-sync.
 *
 * Files are sent as raw bytes (`Content-Type: application/octet-stream`,
 * file name in `X-File-Name`) so large workbooks and photo ZIPs never pass
 * through the 10 MB JSON parser or base64 inflation.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express, { Router, Response, NextFunction } from 'express';
import { z } from 'zod';
import { authenticate, AuthRequest } from '../middleware/auth.js';
import { uploadLimiter, exportLimiter, createSafeRateLimiter } from '../middleware/rateLimiting.js';
import { AuditService } from '../services/auditService.js';
import { validateAndPreview } from '../services/employeeImportService.js';
import { capabilitiesFor, mustHaveLocation, scopedLocationId, type Capability } from '../services/excelSync/access.js';
import { q1, sha256 } from '../services/excelSync/db.js';
import { emitStatsChanged } from '../services/excelSync/events.js';
import { buildErrorReport, buildExport } from '../services/excelSync/exportService.js';
import { TARGET_FIELDS } from '../services/excelSync/fieldCatalog.js';
import { analyseSheets, buildRecords } from '../services/excelSync/mapping.js';
import { syncPhotoUpload } from '../services/excelSync/photoSync.js';
import { dashboard, listAudit, listErrors, listJobs, listMasterData, listPending, jobView } from '../services/excelSync/queries.js';
import {
  confirmConfig, loadConfig, saveSettings, setIngestToken, setPaused, settingsSchema, validateMapping, type ExcelSyncSettings,
} from '../services/excelSync/settings.js';
import {
  CHUNK_SIZE, correctError, decidePending, enqueueJob, retryErrors, storageRoot, type JobActor,
} from '../services/excelSync/syncEngine.js';
import { kickWorker, scanSourceFolder } from '../services/excelSync/worker.js';
import { isSupportedFileName, readWorkbook } from '../services/excelSync/workbookReader.js';
import { exec } from '../services/excelSync/db.js';

const router = Router();
const MAX_WORKBOOK_BYTES = 60 * 1024 * 1024;
const MAX_PHOTO_UPLOAD_BYTES = 250 * 1024 * 1024;
const rawWorkbook = express.raw({ type: () => true, limit: MAX_WORKBOOK_BYTES });
const rawPhotos = express.raw({ type: () => true, limit: MAX_PHOTO_UPLOAD_BYTES });
/** Photos arrive one file per request from the browser, so they get their own, larger budget. */
const photoLimiter = createSafeRateLimiter({ windowMs: 60_000, limit: 120, max: 120, standardHeaders: true, legacyHeaders: false });

function ip(req: AuthRequest): string {
  return req.ip || req.socket?.remoteAddress || '127.0.0.1';
}

function audit(req: AuthRequest, action: string, entityId: string, after: any, riskScore = 20) {
  AuditService.log({
    userId: req.user?.id || 'excel-sync-connector', locationId: req.user?.locationId, action, entityType: 'ExcelSync', entityId,
    ipAddress: ip(req), userAgent: String(req.headers['user-agent'] || 'Client'), riskScore, tags: ['excel-sync'], after,
  }).catch(() => {});
}

function fail(res: Response, err: any, fallback: string) {
  const status = Number(err?.status) || (err?.name === 'ZodError' ? 400 : 500);
  if (status >= 500) console.error(`[ExcelSync] ${fallback}:`, err);
  const message = err?.name === 'ZodError' ? err.issues?.map((i: any) => `${i.path.join('.')}: ${i.message}`).join('; ') : err?.message;
  return res.status(status).json({ error: fallback, message: status >= 500 ? 'An unexpected error occurred. Please try again.' : message, problems: err?.problems });
}

function actorOf(req: AuthRequest): JobActor {
  return {
    userId: req.user!.id,
    userName: req.user!.fullName || req.user!.email,
    role: req.user!.role,
    locationId: scopedLocationId(req.user!.role, req.user!.locationId),
  };
}

function fileNameOf(req: AuthRequest): string {
  const raw = String(req.headers['x-file-name'] || '');
  try {
    return path.basename(decodeURIComponent(raw)).slice(0, 200);
  } catch {
    return path.basename(raw).slice(0, 200);
  }
}

/** Resolve the caller's capabilities once per request. */
function need(...caps: Capability[]) {
  return async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
      const config = await loadConfig();
      const have = capabilitiesFor(req.user!.role, config.settings);
      (req as any).excelCaps = have;
      (req as any).excelConfig = config;
      if (caps.every((c) => have.has(c))) return next();
      audit(req, 'EXCEL_SYNC_ACCESS_DENIED', req.originalUrl, { required: caps, role: req.user!.role }, 60);
      return res.status(403).json({ error: 'Forbidden', message: 'Your role is not permitted to perform this Excel Management action.' });
    } catch (err) {
      return fail(res, err, 'Failed to verify permissions');
    }
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Connector ingest (no browser session): Authorization: Bearer <ingest token>
// ─────────────────────────────────────────────────────────────────────────────
router.post('/ingest', uploadLimiter, rawWorkbook, async (req: AuthRequest, res: Response) => {
  try {
    const header = String(req.headers.authorization || '');
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    const config = await loadConfig();
    const expected = config.ingestTokenHash;
    const given = token ? sha256(token) : '';
    if (!expected || !given || !crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(given))) {
      return res.status(401).json({ error: 'Invalid or missing ingest token' });
    }
    if (!['ACTIVE', 'PAUSED'].includes(config.status)) return res.status(409).json({ error: 'Synchronisation is not confirmed yet' });
    const fileName = fileNameOf(req) || 'connector.xlsx';
    if (!isSupportedFileName(fileName)) return res.status(400).json({ error: 'Only .xlsx, .xls and .csv files are accepted' });
    const buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const result = await enqueueJob({
      buffer, fileName, trigger: 'API',
      actor: { userId: config.confirmedBy || 'excel-sync', userName: 'Integration connector', role: 'SUPER_ADMIN', locationId: null },
    });
    kickWorker();
    audit(req, 'EXCEL_SYNC_INGEST', result.job.job_ref, { fileName, duplicate: result.duplicate }, 30);
    return res.status(result.duplicate ? 200 : 202).json({ jobRef: result.job.job_ref, duplicate: result.duplicate, message: result.message });
  } catch (err) {
    return fail(res, err, 'Failed to accept the file');
  }
});

router.use(authenticate);

// ─────────────────────────────────────────────────────────────────────────────
// Session, field catalogue, configuration
// ─────────────────────────────────────────────────────────────────────────────
router.get('/me', async (req: AuthRequest, res: Response) => {
  try {
    const config = await loadConfig();
    const caps = [...capabilitiesFor(req.user!.role, config.settings)];
    res.json({
      role: req.user!.role,
      capabilities: caps,
      locationId: scopedLocationId(req.user!.role, req.user!.locationId),
      configStatus: config.status,
    });
  } catch (err) {
    fail(res, err, 'Failed to load access');
  }
});

router.get('/fields', need('dashboard'), (_req, res) => {
  res.json({ fields: TARGET_FIELDS.map(({ aliases, ...f }) => ({ ...f, examples: aliases.slice(0, 4) })) });
});

function publicConfig(config: Awaited<ReturnType<typeof loadConfig>>) {
  return {
    status: config.status,
    settings: config.settings,
    version: config.version,
    confirmedByName: config.confirmedByName,
    confirmedAt: config.confirmedAt,
    nextRunAt: config.nextRunAt?.toISOString() ?? null,
    lastCheckedAt: config.lastCheckedAt?.toISOString() ?? null,
    lastSuccessAt: config.lastSuccessAt?.toISOString() ?? null,
    ingestTokenHint: config.ingestTokenHint,
    updatedByName: config.updatedByName,
    updatedAt: config.updatedAt,
    problems: config.status === 'NOT_CONFIGURED' ? [] : validateMapping(config.settings),
  };
}

router.get('/config', need('dashboard'), async (_req: AuthRequest, res: Response) => {
  try {
    res.json(publicConfig(await loadConfig()));
  } catch (err) {
    fail(res, err, 'Failed to load the configuration');
  }
});

router.put('/config', need('settings'), async (req: AuthRequest, res: Response) => {
  try {
    const caps: Set<Capability> = (req as any).excelCaps;
    const before = await loadConfig();
    const result = await saveSettings(req.body?.settings ?? req.body, { id: req.user!.id, name: req.user!.fullName || req.user!.email }, { allowMaterial: caps.has('configure') });
    audit(req, 'EXCEL_SYNC_CONFIG_SAVED', `v${result.record.version}`, { materialChanged: result.materialChanged, from: before.status, to: result.record.status }, 40);
    emitStatsChanged('config');
    res.json({ ...publicConfig(result.record), requiresConfirmation: result.requiresConfirmation });
  } catch (err) {
    fail(res, err, 'Failed to save the configuration');
  }
});

router.post('/config/confirm', need('configure'), async (req: AuthRequest, res: Response) => {
  try {
    const record = await confirmConfig({ id: req.user!.id, name: req.user!.fullName || req.user!.email });
    audit(req, 'EXCEL_SYNC_CONFIG_CONFIRMED', `v${record.version}`, { settings: record.settings }, 50);
    emitStatsChanged('config');
    kickWorker();
    res.json(publicConfig(record));
  } catch (err) {
    fail(res, err, 'The configuration could not be confirmed');
  }
});

router.post('/config/:action(pause|resume)', need('settings'), async (req: AuthRequest, res: Response) => {
  try {
    const record = await setPaused(req.params.action === 'pause', { id: req.user!.id, name: req.user!.fullName || req.user!.email });
    audit(req, `EXCEL_SYNC_${String(req.params.action).toUpperCase()}`, 'config', {}, 30);
    emitStatsChanged('config');
    res.json(publicConfig(record));
  } catch (err) {
    fail(res, err, 'Failed to change the synchronisation state');
  }
});

/** One-time display of a connector token; only its SHA-256 is stored. */
router.post('/config/ingest-token', need('configure'), async (req: AuthRequest, res: Response) => {
  try {
    const config = await loadConfig();
    if (config.status === 'NOT_CONFIGURED') return res.status(400).json({ error: 'Save the configuration first' });
    const token = `xs_${crypto.randomBytes(32).toString('base64url')}`;
    await setIngestToken(sha256(token), token.slice(-4));
    audit(req, 'EXCEL_SYNC_INGEST_TOKEN_ISSUED', 'config', { hint: token.slice(-4) }, 60);
    res.json({ token, hint: token.slice(-4), message: 'Copy this token now — it is not shown again.' });
  } catch (err) {
    fail(res, err, 'Failed to issue a token');
  }
});

router.delete('/config/ingest-token', need('configure'), async (req: AuthRequest, res: Response) => {
  try {
    await setIngestToken(null, null);
    audit(req, 'EXCEL_SYNC_INGEST_TOKEN_REVOKED', 'config', {}, 40);
    res.json({ ok: true });
  } catch (err) {
    fail(res, err, 'Failed to revoke the token');
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// Analyse & preview (no writes)
// ─────────────────────────────────────────────────────────────────────────────
const TMP_TTL_MS = 2 * 60 * 60_000;
function tmpDir() {
  return path.join(storageRoot(), 'analysis');
}
function tmpPath(token: string) {
  if (!/^[a-f0-9]{32}$/.test(token)) throw Object.assign(new Error('Invalid analysis token'), { status: 400 });
  return path.join(tmpDir(), `${token}.bin`);
}
async function purgeOldAnalyses() {
  try {
    for (const f of await fs.promises.readdir(tmpDir())) {
      const p = path.join(tmpDir(), f);
      const st = await fs.promises.stat(p);
      if (Date.now() - st.mtimeMs > TMP_TTL_MS) await fs.promises.unlink(p).catch(() => {});
    }
  } catch { /* nothing to purge */ }
}

router.post('/analyze', uploadLimiter, need('dashboard'), rawWorkbook, async (req: AuthRequest, res: Response) => {
  try {
    const caps: Set<Capability> = (req as any).excelCaps;
    if (!caps.has('upload') && !caps.has('configure')) return res.status(403).json({ error: 'Forbidden', message: 'Your role cannot upload Excel files.' });
    const fileName = fileNameOf(req);
    if (!isSupportedFileName(fileName)) return res.status(400).json({ error: 'Unsupported file type', message: 'Upload an .xlsx, .xls or .csv file.' });
    const buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const workbook = readWorkbook(buffer, fileName);
    const config = (req as any).excelConfig;
    await purgeOldAnalyses();
    const token = crypto.randomBytes(16).toString('hex');
    await fs.promises.mkdir(tmpDir(), { recursive: true });
    await fs.promises.writeFile(tmpPath(token), buffer);
    await fs.promises.writeFile(`${tmpPath(token)}.name`, fileName);
    res.json({
      token, fileName, format: workbook.format, size: buffer.length, fingerprint: sha256(buffer),
      sheets: analyseSheets(workbook, config.settings),
    });
  } catch (err: any) {
    if (err?.type === 'entity.too.large') return res.status(413).json({ error: 'File too large', message: 'Workbooks up to 60 MB are accepted.' });
    fail(res, Object.assign(err, { status: err?.status || 400 }), 'The file could not be read');
  }
});

/** Dry run with draft or saved settings: what would be created / updated / rejected. */
router.post('/preview', uploadLimiter, need('dashboard'), async (req: AuthRequest, res: Response) => {
  try {
    const body = z.object({ token: z.string(), settings: z.any().optional() }).parse(req.body);
    const caps: Set<Capability> = (req as any).excelCaps;
    if (!caps.has('upload') && !caps.has('configure')) return res.status(403).json({ error: 'Forbidden' });
    const file = tmpPath(body.token);
    if (!fs.existsSync(file)) return res.status(404).json({ error: 'The analysed file has expired; upload it again.' });
    const fileName = (await fs.promises.readFile(`${file}.name`, 'utf8').catch(() => 'upload.xlsx')).trim();
    const settings: ExcelSyncSettings = body.settings ? settingsSchema.parse(body.settings) : (await loadConfig()).settings;
    const workbook = readWorkbook(await fs.promises.readFile(file), fileName);
    const { records, sheets } = await buildRecords(workbook, settings);

    const actor = actorOf(req);
    const summary = { totalRows: records.length, newEmployees: 0, existingUnchanged: 0, existingModified: 0, duplicates: 0, missingId: 0, invalid: 0, uncertainMatches: 0 };
    const rows: any[] = [];
    const valid = records.filter((r) => {
      if (!r.issues.length) return true;
      for (const i of r.issues) {
        if (i.code === 'DUPLICATE_ID') summary.duplicates++;
        else if (i.code === 'MISSING_ID') summary.missingId++;
        else summary.invalid++;
      }
      rows.push({ sheet: r.sheet, rowNo: r.rowNo, employeeId: r.values.employee_id || '', name: r.values.full_name || r.values.first_name || '', action: 'ERROR', errors: r.issues.map((i) => i.message), warnings: [], changes: [] });
      return false;
    });
    const limit = Math.min(valid.length, 5000);
    const keysOf = (recs: typeof valid) => {
      const present = new Set<string>();
      for (const r of recs) for (const k of Object.keys(r.values)) present.add(k);
      return ['employee_id', ...[...present].filter((k) => k !== 'employee_id')];
    };
    const { toCsv } = await import('../services/employeeCsvService.js');
    for (let i = 0; i < limit; i += CHUNK_SIZE * 4) {
      const slice = valid.slice(i, Math.min(limit, i + CHUNK_SIZE * 4));
      const keys = keysOf(slice);
      const preview = await validateAndPreview(toCsv([keys, ...slice.map((r) => keys.map((k) => r.values[k] ?? ''))], { guardFormulas: false }), {
        mode: 'upsert', fileName, actor: { ...actor, permissions: ['VIEW', 'ADD', 'EDIT'] }, allowSingleName: settings.policies.allowSingleName,
      });
      for (const row of preview.rows) {
        const rec = slice[row.rowNumber - 2];
        const matchReason = (row as any)._payload?.matchReason;
        let action: string = row.action;
        if (row.action === 'CREATE') summary.newEmployees++;
        else if (row.action === 'UPDATE') {
          if (settings.policies.requireIdMatchForUpdate && matchReason !== 'employee_id') { action = 'CONFLICT'; summary.uncertainMatches++; }
          else if (row.changes.length) summary.existingModified++;
          else { action = 'UNCHANGED'; summary.existingUnchanged++; }
        } else if (row.action === 'ERROR') summary.invalid++;
        if (rows.length < 500 || action !== 'UNCHANGED') {
          rows.push({
            sheet: rec?.sheet, rowNo: rec?.rowNo, employeeId: row.employeeId, name: row.employeeName, action,
            errors: row.errors, warnings: row.warnings.slice(0, 5),
            changes: row.changes.slice(0, 30).map((c) => ({ field: c.field, from: /bank|pan|uan|esi|pf/i.test(c.field) ? '••••' : c.from, to: /bank|pan|uan|esi|pf/i.test(c.field) ? '••••' : c.to })),
          });
        }
      }
    }
    rows.sort((a, b) => (a.action === 'UNCHANGED' ? 1 : 0) - (b.action === 'UNCHANGED' ? 1 : 0));
    res.json({ summary, sheets, rows: rows.slice(0, 1000), previewedRows: limit, problems: validateMapping(settings) });
  } catch (err) {
    fail(res, err, 'The preview could not be generated');
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// Uploads & synchronisation
// ─────────────────────────────────────────────────────────────────────────────
async function assertRunnable(res: Response): Promise<boolean> {
  const config = await loadConfig();
  if (!['ACTIVE', 'PAUSED'].includes(config.status)) {
    res.status(409).json({
      error: 'Synchronisation is not confirmed',
      message: config.status === 'DRAFT'
        ? 'The configuration has unconfirmed changes. A Super Admin must review and confirm it in Synchronisation Settings.'
        : 'Complete the one-time setup in Synchronisation Settings first.',
    });
    return false;
  }
  return true;
}

router.post('/upload', uploadLimiter, need('upload'), rawWorkbook, async (req: AuthRequest, res: Response) => {
  try {
    if (!(await assertRunnable(res))) return;
    const fileName = fileNameOf(req);
    if (!isSupportedFileName(fileName)) return res.status(400).json({ error: 'Unsupported file type', message: 'Upload an .xlsx, .xls or .csv file.' });
    const buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    readWorkbook(buffer, fileName); // reject unreadable files before queueing
    const result = await enqueueJob({ buffer, fileName, trigger: 'UPLOAD', actor: actorOf(req) });
    kickWorker();
    audit(req, 'EXCEL_SYNC_UPLOAD', result.job.job_ref, { fileName, size: buffer.length, duplicate: result.duplicate });
    res.status(result.duplicate ? 200 : 202).json({ job: jobView(result.job), duplicate: result.duplicate, message: result.message });
  } catch (err: any) {
    if (err?.type === 'entity.too.large') return res.status(413).json({ error: 'File too large', message: 'Workbooks up to 60 MB are accepted.' });
    fail(res, Object.assign(err, { status: err?.status || 400 }), 'The file could not be queued');
  }
});

/** Queue a file that was analysed during setup (avoids uploading it twice). */
router.post('/upload/from-analysis', uploadLimiter, need('upload'), async (req: AuthRequest, res: Response) => {
  try {
    if (!(await assertRunnable(res))) return;
    const { token } = z.object({ token: z.string() }).parse(req.body);
    const file = tmpPath(token);
    if (!fs.existsSync(file)) return res.status(404).json({ error: 'The analysed file has expired; upload it again.' });
    const fileName = (await fs.promises.readFile(`${file}.name`, 'utf8').catch(() => 'upload.xlsx')).trim();
    const result = await enqueueJob({ buffer: await fs.promises.readFile(file), fileName, trigger: 'UPLOAD', actor: actorOf(req) });
    kickWorker();
    audit(req, 'EXCEL_SYNC_UPLOAD', result.job.job_ref, { fileName, duplicate: result.duplicate });
    res.status(result.duplicate ? 200 : 202).json({ job: jobView(result.job), duplicate: result.duplicate, message: result.message });
  } catch (err) {
    fail(res, err, 'The file could not be queued');
  }
});

router.post('/sync-now', uploadLimiter, need('upload'), async (req: AuthRequest, res: Response) => {
  try {
    if (!(await assertRunnable(res))) return;
    const full = Boolean(req.body?.full);
    const config = await loadConfig();
    let queued: string[] = [];
    if (config.settings.source.type === 'FOLDER') {
      queued = await scanSourceFolder('SCHEDULE', { requireStable: false, retryFailed: true });
    }
    if (!queued.length && full) {
      // Re-apply the most recent source file in full (ignores unchanged-row shortcuts).
      const last: any = await q1(
        `SELECT * FROM excel_sync_job WHERE stored_path IS NOT NULL AND status IN ('COMPLETED','COMPLETED_WITH_ERRORS') ORDER BY created_at DESC LIMIT 1`
      );
      if (last && fs.existsSync(last.stored_path)) {
        const r = await enqueueJob({ buffer: await fs.promises.readFile(last.stored_path), fileName: last.source_name, trigger: 'MANUAL', actor: actorOf(req), fullResync: true });
        queued.push(r.job.job_ref);
      }
    }
    kickWorker();
    audit(req, 'EXCEL_SYNC_MANUAL', queued.join(',') || 'none', { full });
    res.json({
      queued,
      message: queued.length
        ? `Queued ${queued.join(', ')}.`
        : config.settings.source.type === 'FOLDER'
          ? 'The source folder has no new or changed file — everything is already synchronised.'
          : 'No source folder is configured. Upload a file, or use "Full re-sync" to re-apply the last file.',
    });
  } catch (err) {
    fail(res, err, 'Synchronisation could not be started');
  }
});

router.get('/dashboard', need('dashboard'), async (req: AuthRequest, res: Response) => {
  try {
    res.json(await dashboard(scopedLocationId(req.user!.role, req.user!.locationId)));
  } catch (err) {
    fail(res, err, 'Failed to load the dashboard');
  }
});

router.get('/jobs', need('dashboard'), async (req: AuthRequest, res: Response) => {
  try {
    res.json(await listJobs({ status: req.query.status, trigger: req.query.trigger, search: req.query.search, page: req.query.page, limit: req.query.limit }));
  } catch (err) {
    fail(res, err, 'Failed to load import history');
  }
});

router.get('/jobs/:ref', need('dashboard'), async (req: AuthRequest, res: Response) => {
  try {
    const job = await q1('SELECT * FROM excel_sync_job WHERE job_ref = ?', [String(req.params.ref)]);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    res.json({ job: jobView(job) });
  } catch (err) {
    fail(res, err, 'Failed to load the job');
  }
});

router.post('/jobs/:ref/retry-failed', uploadLimiter, need('errors', 'upload'), async (req: AuthRequest, res: Response) => {
  try {
    if (!(await assertRunnable(res))) return;
    const ids = (await (await import('../services/excelSync/db.js')).q<{ id: string }>(
      `SELECT id FROM excel_sync_row_error WHERE job_ref = ? AND status IN ('OPEN','CORRECTED')`, [String(req.params.ref)]
    )).map((r) => r.id);
    const result = await retryErrors(ids, actorOf(req));
    if (!result) return res.json({ queued: null, message: 'There are no retryable failed rows in this job (conflicts need a correction first).' });
    kickWorker();
    audit(req, 'EXCEL_SYNC_RETRY', result.job.job_ref, { of: req.params.ref, rows: ids.length });
    res.json({ queued: result.job.job_ref, message: result.message });
  } catch (err) {
    fail(res, err, 'Retry could not be started');
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// Errors & approvals
// ─────────────────────────────────────────────────────────────────────────────
router.get('/errors', need('errors'), async (req: AuthRequest, res: Response) => {
  try {
    res.json(await listErrors({ status: req.query.status, jobRef: req.query.jobRef, code: req.query.code, search: req.query.search, page: req.query.page, limit: req.query.limit }));
  } catch (err) {
    fail(res, err, 'Failed to load errors');
  }
});

router.get('/errors/report', exportLimiter, need('errors'), async (req: AuthRequest, res: Response) => {
  try {
    const f = z.object({
      status: z.string().max(20).optional(),
      jobRef: z.string().max(40).optional(),
      code: z.string().max(40).optional(),
      search: z.string().max(120).optional(),
    }).parse(req.query);
    const out = await buildErrorReport(f, req.user!.fullName || req.user!.email);
    audit(req, 'EXCEL_SYNC_ERROR_REPORT', out.fileName, { ...f, count: out.count });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${out.fileName}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Export-Count', String(out.count));
    res.send(out.buffer);
  } catch (err) {
    fail(res, err, 'The error report could not be generated');
  }
});

router.patch('/errors/:id', need('errors', 'upload'), async (req: AuthRequest, res: Response) => {
  try {
    const { values } = z.object({ values: z.record(z.string(), z.string().max(500)) }).parse(req.body);
    const updated = await correctError(String(req.params.id), values, req.user!.fullName || req.user!.email);
    audit(req, 'EXCEL_SYNC_ERROR_CORRECTED', String(req.params.id), { fields: Object.keys(values) });
    res.json({ ok: true, status: updated?.status });
  } catch (err) {
    fail(res, err, 'The correction could not be saved');
  }
});

router.post('/errors/:id/ignore', need('errors', 'upload'), async (req: AuthRequest, res: Response) => {
  try {
    const n = await exec(
      `UPDATE excel_sync_row_error SET status = 'IGNORED', resolved_by = ?, resolved_at = ?, updated_at = ? WHERE id = ? AND status IN ('OPEN','CORRECTED')`,
      [req.user!.fullName || req.user!.email, new Date(), new Date(), String(req.params.id)]
    );
    if (!n) return res.status(404).json({ error: 'Open error not found' });
    audit(req, 'EXCEL_SYNC_ERROR_IGNORED', String(req.params.id), {});
    emitStatsChanged('error-ignored');
    res.json({ ok: true });
  } catch (err) {
    fail(res, err, 'The error could not be dismissed');
  }
});

router.post('/errors/retry', uploadLimiter, need('errors', 'upload'), async (req: AuthRequest, res: Response) => {
  try {
    if (!(await assertRunnable(res))) return;
    const body = z.object({ ids: z.array(z.string()).max(5000).optional(), all: z.boolean().optional() }).parse(req.body || {});
    const result = await retryErrors(body.all ? 'ALL_OPEN' : body.ids || [], actorOf(req));
    if (!result) return res.json({ queued: null, message: 'Nothing to retry. Identity conflicts must be corrected before they can be retried.' });
    kickWorker();
    audit(req, 'EXCEL_SYNC_RETRY', result.job.job_ref, { count: body.ids?.length || 'all' });
    res.json({ queued: result.job.job_ref, message: result.message });
  } catch (err) {
    fail(res, err, 'Retry could not be started');
  }
});

router.get('/pending', need('dashboard'), async (req: AuthRequest, res: Response) => {
  try {
    res.json(await listPending({ status: req.query.status, page: req.query.page, limit: req.query.limit }));
  } catch (err) {
    fail(res, err, 'Failed to load pending approvals');
  }
});

router.post('/pending/decide', need('approve'), async (req: AuthRequest, res: Response) => {
  try {
    const body = z.object({ ids: z.array(z.string()).min(1).max(500), decision: z.enum(['APPROVED', 'REJECTED']), note: z.string().max(500).optional() }).parse(req.body);
    const out = await decidePending(body.ids, body.decision, { id: req.user!.id, name: req.user!.fullName || req.user!.email }, body.note);
    audit(req, `EXCEL_SYNC_PENDING_${body.decision}`, body.ids.slice(0, 20).join(','), out, 45);
    res.json(out);
  } catch (err) {
    fail(res, err, 'The decision could not be saved');
  }
});

router.get('/audit', need('audit'), async (req: AuthRequest, res: Response) => {
  try {
    res.json(await listAudit(
      { search: req.query.search, field: req.query.field, source: req.query.source, from: req.query.from, to: req.query.to, jobRef: req.query.jobRef, page: req.query.page, limit: req.query.limit },
      scopedLocationId(req.user!.role, req.user!.locationId)
    ));
  } catch (err) {
    fail(res, err, 'Failed to load the audit history');
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// Master data, photos, exports
// ─────────────────────────────────────────────────────────────────────────────
function locationFilter(req: AuthRequest, res: Response): string | null | false {
  const scoped = scopedLocationId(req.user!.role, req.user!.locationId);
  if (!scoped && mustHaveLocation(req.user!.role)) {
    res.status(403).json({ error: 'Forbidden', message: 'Your account is not assigned to a location.' });
    return false;
  }
  return scoped || (req.query.locationId ? String(req.query.locationId) : null);
}

router.get('/employees', need('master'), async (req: AuthRequest, res: Response) => {
  try {
    const locationId = locationFilter(req, res);
    if (locationId === false) return;
    const caps: Set<Capability> = (req as any).excelCaps;
    res.json(await listMasterData({
      locationId, departmentId: req.query.departmentId, designation: req.query.designation, status: req.query.status,
      scope: req.query.scope, search: req.query.search, missing: req.query.missing, page: req.query.page, limit: req.query.limit,
      sort: req.query.sort, dir: req.query.dir,
    }, caps.has('exportSensitive')));
  } catch (err) {
    fail(res, err, 'Failed to load employee master data');
  }
});

router.post('/photos', photoLimiter, need('upload'), rawPhotos, async (req: AuthRequest, res: Response) => {
  try {
    const fileName = fileNameOf(req);
    const buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (!buffer.length) return res.status(400).json({ error: 'Empty file' });
    const config = await loadConfig();
    const results = await syncPhotoUpload(buffer, fileName, { userId: req.user!.id, userName: req.user!.fullName || req.user!.email }, config.settings.photo.replaceExisting);
    const counts = results.reduce((acc: Record<string, number>, r) => ((acc[r.status] = (acc[r.status] || 0) + 1), acc), {});
    audit(req, 'EXCEL_SYNC_PHOTOS', fileName, counts);
    emitStatsChanged('photos');
    res.json({ results, counts });
  } catch (err: any) {
    if (err?.type === 'entity.too.large') return res.status(413).json({ error: 'File too large', message: 'Upload up to 250 MB per request.' });
    fail(res, err, 'Photos could not be processed');
  }
});

router.get('/photos/recent', need('dashboard'), async (_req: AuthRequest, res: Response) => {
  try {
    const { q } = await import('../services/excelSync/db.js');
    const rows = await q<any>(`SELECT employee_code, source, source_name, status, message, uploaded_by_name, created_at FROM excel_sync_photo ORDER BY created_at DESC LIMIT 50`);
    res.json({ photos: rows });
  } catch (err) {
    fail(res, err, 'Failed to load photo history');
  }
});

router.get('/export', exportLimiter, need('export'), async (req: AuthRequest, res: Response) => {
  try {
    const params = z.object({
      format: z.enum(['xlsx', 'csv', 'pdf']).default('xlsx'),
      report: z.enum(['master', 'missing', 'attendance']).default('master'),
      scope: z.enum(['all', 'active', 'inactive', 'new', 'updated']).default('all'),
      departmentId: z.string().max(191).optional(),
      designation: z.string().max(191).optional(),
      since: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      month: z.string().regex(/^\d{4}-\d{2}$/).optional(),
      photos: z.enum(['true', 'false']).optional(),
    }).parse(req.query);
    const locationId = locationFilter(req, res);
    if (locationId === false) return;
    const caps: Set<Capability> = (req as any).excelCaps;
    const out = await buildExport({
      ...params,
      locationId,
      since: params.since ? new Date(`${params.since}T00:00:00+05:30`) : undefined,
      includePhotos: params.photos === 'true',
      showSensitive: caps.has('exportSensitive'),
      generatedBy: req.user!.fullName || req.user!.email,
    });
    audit(req, 'EXCEL_SYNC_EXPORT', out.fileName, { ...params, locationId, count: out.count, sensitive: caps.has('exportSensitive') }, 25);
    res.setHeader('Content-Type', out.contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${out.fileName}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Export-Count', String(out.count));
    if (out.truncated) res.setHeader('X-Export-Truncated', 'true');
    res.send(out.buffer);
  } catch (err) {
    fail(res, err, 'The export could not be generated');
  }
});

export default router;
