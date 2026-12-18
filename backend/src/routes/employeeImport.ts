/**
 * Bulk Employee Import API — template, preview, execute, history, ID policy,
 * data-quality audit and the permission-aware workforce CSV export.
 *
 * Mounted at `/api/employees/import` (and `/api/employees/export`) — see
 * `api/v1/index.ts`, registered BEFORE the generic `/employees/:id` matcher.
 */
import { Router, Response, NextFunction } from 'express';
import { z } from 'zod';
import { prisma } from '../index.js';
import { authenticate, authorize, AuthRequest } from '../middleware/auth.js';
import { uploadLimiter, exportLimiter } from '../middleware/rateLimiting.js';
import { AuditService } from '../services/auditService.js';
import { getUserModuleAccess, accessRank } from '../services/rbacService.js';
import { EmployeeResetService } from '../services/employeeResetService.js';
import { DatabaseBackupService } from '../services/databaseBackupService.js';
import {
  IMPORT_COLUMNS,
  ImportActor,
  ImportMode,
  buildTemplateCsv,
  buildTemplateExcel,
  excelToCsv,
  buildEmployeeExportCsv,
  canImport,
  canViewSensitive,
  executeImport,
  getImportBatch,
  listImportHistory,
  runDataQualityAudit,
  validateAndPreview,
} from '../services/employeeImportService.js';
import {
  getIdAllocationInfo,
  getEmployeeIdPolicy,
  setEmployeeIdPolicy,
} from '../services/employeeIdService.js';
import {
  autoSyncEmployeeFile,
  buildEmployeeExportPdf,
  buildEmployeeExportWorkbook,
  getEmployeeSyncMonitor,
  getSavedColumnMapping,
  saveColumnMapping,
  syncBulkEmployeePhotos,
} from '../services/employeeSyncService.js';

const router = Router();
router.use(authenticate);

const MAX_CSV_BYTES = 5 * 1024 * 1024; // 5 MB
const MAX_CSV_ROWS = 5000;

const HR_CAPABLE_ROLES = new Set(['SUPER_ADMIN', 'ADMIN', 'HR_MANAGER', 'HR_EXECUTIVE', 'PAYROLL_MANAGER']);

function toActor(req: AuthRequest): ImportActor {
  return {
    userId: req.user!.id,
    userName: req.user!.fullName || req.user!.email,
    role: req.user!.role,
    locationId: req.user!.locationId ?? null,
    permissions: Array.isArray(req.user!.permissions) ? req.user!.permissions : [],
  };
}

/**
 * Bulk-import authorisation gate.
 *  - Super Admin / Admin: organisation-wide.
 *  - RBAC-restricted users: `USERS` (Workforce & Staff Directory) module access.
 *  - Legacy (non-RBAC) users: an HR-capable role plus ADD/EDIT permission.
 * Location restrictions are enforced again per-row on the backend.
 */
function importAccess(level: 'view' | 'edit') {
  return async (req: AuthRequest, res: Response, next: NextFunction) => {
    if (!req.user) return res.status(401).json({ error: 'Authentication required' });
    const actor = toActor(req);
    try {
      const moduleAccess = await getUserModuleAccess(req.user.id, req.user.role);
      const moduleRank = accessRank(moduleAccess.access.USERS || 'none');
      const needed = accessRank(level);

      let allowed: boolean;
      if (req.user.role === 'SUPER_ADMIN' || req.user.role === 'ADMIN') {
        allowed = true;
      } else if (moduleAccess.source === 'rbac') {
        allowed = moduleRank >= needed;
      } else {
        allowed = HR_CAPABLE_ROLES.has(actor.role) && canImport(actor);
      }

      if (!allowed) {
        AuditService.log({
          userId: req.user.id,
          locationId: req.user.locationId,
          action: 'UNAUTHORIZED_IMPORT_ATTEMPT',
          entityType: 'EmployeeImport',
          entityId: req.originalUrl,
          ipAddress: req.ip || req.socket.remoteAddress || '127.0.0.1',
          userAgent: (req.headers['user-agent'] as string) || 'Client',
          riskScore: 70,
          tags: ['bulk-import-denied', 'security-alert'],
          after: { requiredLevel: level, userRole: req.user.role, moduleAccess: moduleAccess.access.USERS },
        }).catch(() => {});

        return res.status(403).json({
          error: 'Forbidden: insufficient permissions',
          message:
            level === 'edit'
              ? 'You do not have permission to import or update employee records.'
              : 'You do not have permission to view the bulk import workspace.',
        });
      }
      return next();
    } catch (err: any) {
      console.error('Import access check error:', err);
      return res.status(500).json({ error: 'Failed to verify import permissions' });
    }
  };
}

const csvBodySchema = z.object({
  csv: z.string().max(MAX_CSV_BYTES, 'CSV file is too large (max 5 MB)').optional().default(''),
  fileBase64: z.string().optional(),
  fileName: z.string().max(255).optional().default('employees.csv'),
  mode: z.enum(['new', 'update', 'upsert', 'replace_roster']),
});

function rejectUnsafeFile(fileName: string, res: Response): boolean {
  const name = String(fileName || '').trim();
  if (!/\.(csv|xlsx|xls)$/i.test(name)) {
    res.status(400).json({
      error: 'Unsupported file type',
      message: 'Only .csv and .xlsx files are accepted. Download the official template and fill it in.',
    });
    return true;
  }
  return false;
}

/** Resolve CSV text from either raw text or uploaded Excel base64 */
async function resolvePayloadCsv(data: { csv?: string; fileBase64?: string; fileName: string }): Promise<string> {
  const isExcel = /\.(xlsx|xls)$/i.test(data.fileName);
  if (isExcel && data.fileBase64) {
    const buffer = Buffer.from(data.fileBase64, 'base64');
    return excelToCsv(buffer);
  }
  if (data.fileBase64 && !data.csv) {
    const buffer = Buffer.from(data.fileBase64, 'base64');
    if (buffer.length > 4 && buffer[0] === 0x50 && buffer[1] === 0x4b) {
      return excelToCsv(buffer);
    }
    return buffer.toString('utf-8');
  }
  return data.csv || '';
}

/** Shape-check the uploaded text before parsing (structure, size, row count). */
function checkCsvStructure(csv: string, res: Response): boolean {
  if (!csv || !csv.trim()) {
    res.status(400).json({ error: 'Empty file', message: 'The uploaded file contains no data.' });
    return true;
  }
  // Reject control characters (excluding tab/CR/LF) — a reliable signal that
  // the file is binary rather than UTF-8 text.
  const controlCount = (csv.match(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g) || []).length;
  if (controlCount > 0) {
    res.status(400).json({
      error: 'Binary or corrupt file',
      message: 'The file does not look like a valid CSV document. Please use the official CSV or Excel template.',
    });
    return true;
  }
  const lines = csv.split(/\r\n|\n|\r/).filter((l) => l.trim() && !l.trim().startsWith('#'));
  if (lines.length - 1 > MAX_CSV_ROWS) {
    res.status(400).json({
      error: 'Too many rows',
      message: `The importer accepts up to ${MAX_CSV_ROWS} employee rows per file. Split this file into smaller batches.`,
    });
    return true;
  }
  return false;
}

// ─────────────────────────────────────────────────────────────────────────────
// GET /template — sample template (CSV by default, formatted XLSX when requested)
// ─────────────────────────────────────────────────────────────────────────────
router.get('/template', exportLimiter, authorize('VIEW'), importAccess('view'), async (req: AuthRequest, res: Response) => {
  try {
    const format = String(req.query.format || '').toLowerCase();
    if (format === 'excel' || format === 'xlsx') {
      const buffer = await buildTemplateExcel();
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', 'attachment; filename="bsc_textiles_employee_import_template.xlsx"');
      res.setHeader('Cache-Control', 'no-store');
      return res.send(buffer);
    }

    const csv = await buildTemplateCsv();
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="bsc_textiles_employee_import_template.csv"');
    res.setHeader('Cache-Control', 'no-store');
    return res.send('\uFEFF' + csv); // BOM so Excel opens Unicode names correctly
  } catch (err: any) {
    console.error('Template download error:', err);
    return res.status(500).json({ error: 'Failed to generate the sample template' });
  }
});

// Dedicated /template/excel endpoint
router.get('/template/excel', exportLimiter, authorize('VIEW'), importAccess('view'), async (_req: AuthRequest, res: Response) => {
  try {
    const buffer = await buildTemplateExcel();
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="bsc_textiles_employee_import_template.xlsx"');
    res.setHeader('Cache-Control', 'no-store');
    return res.send(buffer);
  } catch (err: any) {
    console.error('Excel template download error:', err);
    return res.status(500).json({ error: 'Failed to generate the Excel template' });
  }
});

// Dedicated /template/csv endpoint
router.get('/template/csv', exportLimiter, authorize('VIEW'), importAccess('view'), async (_req: AuthRequest, res: Response) => {
  try {
    const csv = await buildTemplateCsv();
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="bsc_textiles_employee_import_template.csv"');
    res.setHeader('Cache-Control', 'no-store');
    return res.send('\uFEFF' + csv);
  } catch (err: any) {
    console.error('CSV template download error:', err);
    return res.status(500).json({ error: 'Failed to generate the CSV template' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /preview — validate without touching production data
// ─────────────────────────────────────────────────────────────────────────────
router.post(
  '/preview',
  uploadLimiter,
  authorize('VIEW'),
  importAccess('view'),
  async (req: AuthRequest, res: Response) => {
    const parsedBody = csvBodySchema.safeParse(req.body);
    if (!parsedBody.success) {
      return res.status(400).json({
        error: 'Invalid request',
        message: parsedBody.error.issues[0]?.message || 'Invalid upload payload',
      });
    }
    const { fileName, mode } = parsedBody.data;
    if (rejectUnsafeFile(fileName, res)) return;

    try {
      const csv = await resolvePayloadCsv(parsedBody.data);
      if (checkCsvStructure(csv, res)) return;

      const actor = toActor(req);
      if (!canImport(actor)) {
        return res.status(403).json({ error: 'Forbidden: insufficient permissions' });
      }
      const preview = await validateAndPreview(csv, { mode: mode as ImportMode, fileName, actor });
      return res.json(preview);
    } catch (err: any) {
      console.error('Import preview error:', err);
      return res.status(500).json({ error: 'Failed to validate the file', message: err?.message });
    }
  }
);

// ─────────────────────────────────────────────────────────────────────────────
// POST /execute — commit a confirmed import (single transaction)
// ─────────────────────────────────────────────────────────────────────────────
router.post(
  '/execute',
  uploadLimiter,
  authorize('EDIT'),
  importAccess('edit'),
  async (req: AuthRequest, res: Response) => {
    const parsedBody = csvBodySchema.safeParse(req.body);
    if (!parsedBody.success) {
      return res.status(400).json({
        error: 'Invalid request',
        message: parsedBody.error.issues[0]?.message || 'Invalid import payload',
      });
    }
    const { fileName, mode } = parsedBody.data;
    if (rejectUnsafeFile(fileName, res)) return;

    try {
      const csv = await resolvePayloadCsv(parsedBody.data);
      if (checkCsvStructure(csv, res)) return;

      const actor = toActor(req);
      if (!canImport(actor)) {
        return res.status(403).json({ error: 'Forbidden: insufficient permissions' });
      }

      // Re-validate immediately before writing so the executed rows always
      // reflect the live database state (retry-safe, no stale previews).
      const preview = await validateAndPreview(csv, { mode: mode as ImportMode, fileName, actor });

      if (preview.fileErrors.length > 0) {
        return res.status(400).json({
          error: 'The file could not be imported',
          message: preview.fileErrors.join(' '),
          preview,
        });
      }

      const writable = preview.rows.filter((r) => r.action === 'CREATE' || r.action === 'UPDATE');
      if (writable.length === 0) {
        return res.status(400).json({
          error: 'Nothing to import',
          message:
            'Every row either failed validation or was skipped. Review the preview and correct the reported errors.',
          preview,
        });
      }

      const result = await executeImport(preview, actor);

      AuditService.log({
        userId: req.user!.id,
        locationId: req.user!.locationId,
        action: 'EMPLOYEE_BULK_IMPORT',
        entityType: 'EmployeeImportBatch',
        entityId: result.batchRef,
        ipAddress: req.ip || req.socket.remoteAddress || '127.0.0.1',
        userAgent: (req.headers['user-agent'] as string) || 'Client',
        riskScore: 30,
        tags: ['bulk-import', 'employee-mutation'],
        after: {
          fileName,
          mode,
          totalRows: result.totalRows,
          created: result.created,
          updated: result.updated,
          skipped: result.skipped,
          failed: result.failed,
          status: result.status,
          idFormatUsed: result.idFormatUsed,
          // Employee IDs only — no personal or statutory values are logged.
          assignedEmployeeIds: result.assignedIds,
        },
      }).catch(() => {});

      return res.json({ ...result, preview });
    } catch (err: any) {
      const executeResult = err?.executeResult;
      if (executeResult) {
        return res.status(400).json({
          error: 'The import failed and was rolled back',
          message: executeResult.failureDetails,
          result: executeResult,
        });
      }
      console.error('Import execute error:', err);
      return res.status(500).json({ error: 'Failed to import employees', message: err?.message });
    }
  }
);

// ─────────────────────────────────────────────────────────────────────────────
// GET /history — import batches
// ─────────────────────────────────────────────────────────────────────────────
router.get('/history', authorize('VIEW'), importAccess('view'), async (req: AuthRequest, res: Response) => {
  try {
    const actor = toActor(req);
    const page = Number(req.query.page) || 1;
    const limit = Number(req.query.limit) || 20;
    const history = await listImportHistory(actor, page, limit);
    res.json(history);
  } catch (err: any) {
    console.error('Import history error:', err);
    res.status(500).json({ error: 'Failed to load import history' });
  }
});

router.get('/history/:batchRef', authorize('VIEW'), importAccess('view'), async (req: AuthRequest, res: Response) => {
  try {
    const actor = toActor(req);
    const batch = await getImportBatch(String(req.params.batchRef), actor);
    if (!batch) return res.status(404).json({ error: 'Import batch not found' });
    res.json(batch);
  } catch (err: any) {
    console.error('Import batch error:', err);
    res.status(500).json({ error: 'Failed to load the import batch' });
  }
});

router.get(
  '/history/:batchRef/error-report',
  authorize('VIEW'),
  importAccess('view'),
  async (req: AuthRequest, res: Response) => {
    try {
      const actor = toActor(req);
      const batch = await getImportBatch(String(req.params.batchRef), actor);
      if (!batch) return res.status(404).json({ error: 'Import batch not found' });

      const { buildErrorReportCsv } = await import('../services/employeeImportService.js');
      const previewLike = {
        rows: (batch.rows || []).map((r: any) => ({
          rowNumber: r.rowNumber,
          employeeId: r.employeeId,
          employeeName: r.name,
          mobile: r.mobile,
          email: r.email,
          locationCode: r.locationCode,
          action: r.action,
          errors: r.errors || [],
          warnings: r.warnings || [],
        })),
      } as any;
      const csv = buildErrorReportCsv(previewLike);

      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="bsc_textiles_import_errors_${String(req.params.batchRef).replace(/[^A-Za-z0-9_-]/g, '')}.csv"`
      );
      res.send('\uFEFF' + csv);
    } catch (err: any) {
      console.error('Error report download error:', err);
      res.status(500).json({ error: 'Failed to build the error report' });
    }
  }
);

// ─────────────────────────────────────────────────────────────────────────────
// Employee ID policy & allocation
// ─────────────────────────────────────────────────────────────────────────────
router.get('/id-policy', authorize('VIEW'), importAccess('view'), async (_req: AuthRequest, res: Response) => {
  try {
    const info = await getIdAllocationInfo();
    res.json(info);
  } catch (err: any) {
    console.error('ID policy error:', err);
    res.status(500).json({ error: 'Failed to load the Employee ID policy' });
  }
});

router.put('/id-policy', authorize('CONFIGURE'), async (req: AuthRequest, res: Response) => {
  if (req.user!.role !== 'SUPER_ADMIN') {
    return res.status(403).json({
      error: 'Forbidden',
      message: 'Only a Super Admin may change the Employee ID format.',
    });
  }
  const schema = z.object({
    prefix: z.string().min(2).max(16).regex(/^[A-Za-z0-9-]+$/, 'Prefix may only contain letters, digits and dashes'),
    padding: z.number().int().min(2).max(10),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'Invalid Employee ID format', message: parsed.error.issues[0]?.message });
  }
  try {
    const before = await getEmployeeIdPolicy();
    const policy = await setEmployeeIdPolicy(parsed.data);
    await AuditService.log({
      userId: req.user!.id,
      locationId: req.user!.locationId,
      action: 'CONFIGURE',
      entityType: 'EmployeeIdPolicy',
      entityId: policy.formatKey,
      ipAddress: req.ip || req.socket.remoteAddress || '127.0.0.1',
      userAgent: (req.headers['user-agent'] as string) || 'Client',
      riskScore: 40,
      tags: ['employee-id-policy'],
      before,
      after: policy,
    });
    res.json({ message: 'Employee ID format updated', policy });
  } catch (err: any) {
    console.error('ID policy update error:', err);
    res.status(500).json({ error: 'Failed to update the Employee ID format' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /data-quality — directory integrity report
// ─────────────────────────────────────────────────────────────────────────────
router.get('/data-quality', authorize('VIEW'), importAccess('view'), async (req: AuthRequest, res: Response) => {
  try {
    const actor = toActor(req);
    const report = await runDataQualityAudit(actor);
    res.json(report);
  } catch (err: any) {
    console.error('Data quality audit error:', err);
    res.status(500).json({ error: 'Failed to run the data-quality audit' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /columns — schema documentation for the UI
// ─────────────────────────────────────────────────────────────────────────────
router.get('/columns', authorize('VIEW'), importAccess('view'), async (_req: AuthRequest, res: Response) => {
  res.json({ columns: IMPORT_COLUMNS });
});

// ─────────────────────────────────────────────────────────────────────────────
// Saved One-Time Excel Column Mapping, Auto-Sync, Bulk Photos & Sync Monitor
// ─────────────────────────────────────────────────────────────────────────────
router.get('/column-mapping', authorize('VIEW'), importAccess('view'), async (_req: AuthRequest, res: Response) => {
  try {
    const mapping = await getSavedColumnMapping();
    res.json({ mapping });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to load saved column mapping', message: err?.message });
  }
});

router.put('/column-mapping', authorize('EDIT'), importAccess('edit'), async (req: AuthRequest, res: Response) => {
  try {
    const { mappingName, columnMap, defaultLocationCode } = req.body || {};
    if (!columnMap || typeof columnMap !== 'object') {
      return res.status(400).json({ error: 'columnMap object is required' });
    }
    const mapping = await saveColumnMapping({
      mappingName,
      columnMap,
      defaultLocationCode,
      userId: req.user!.id,
    });
    res.json({ mapping });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to save column mapping', message: err?.message });
  }
});

router.post('/auto-sync', uploadLimiter, authorize('EDIT'), importAccess('edit'), async (req: AuthRequest, res: Response) => {
  try {
    const { fileName, fileBase64, csv, mode, force } = req.body || {};
    if (!fileName) {
      return res.status(400).json({ error: 'fileName is required' });
    }
    if (rejectUnsafeFile(String(fileName), res)) return;

    const actor = toActor(req);
    const result = await autoSyncEmployeeFile({
      fileName: String(fileName),
      fileBase64: fileBase64 ? String(fileBase64) : undefined,
      csv: csv ? String(csv) : undefined,
      mode: mode || 'upsert',
      force: Boolean(force),
      actor,
    });
    res.json(result);
  } catch (err: any) {
    console.error('Auto-sync error:', err);
    res.status(500).json({ error: 'Automatic Excel synchronisation failed', message: err?.message });
  }
});

router.post('/photos', uploadLimiter, authorize('EDIT'), importAccess('edit'), async (req: AuthRequest, res: Response) => {
  try {
    const items = Array.isArray(req.body?.photos) ? req.body.photos : [];
    if (items.length === 0) {
      return res.status(400).json({ error: 'photos array is required' });
    }
    if (items.length > 250) {
      return res.status(400).json({ error: 'Maximum 250 photos per batch' });
    }
    const actor = toActor(req);
    const result = await syncBulkEmployeePhotos(items, actor);
    res.json(result);
  } catch (err: any) {
    console.error('Bulk photo sync error:', err);
    res.status(500).json({ error: 'Bulk photo synchronisation failed', message: err?.message });
  }
});

router.get('/sync-monitor', authorize('VIEW'), importAccess('view'), async (req: AuthRequest, res: Response) => {
  try {
    const actor = toActor(req);
    const data = await getEmployeeSyncMonitor(actor);
    res.json(data);
  } catch (err: any) {
    console.error('Sync monitor error:', err);
    res.status(500).json({ error: 'Failed to load sync monitor', message: err?.message });
  }
});


// ─────────────────────────────────────────────────────────────────────────────
// GET /backups — list verified database backups
// ─────────────────────────────────────────────────────────────────────────────
router.get('/backups', authorize('VIEW'), importAccess('view'), async (_req: AuthRequest, res: Response) => {
  try {
    const backups = await DatabaseBackupService.listBackups();
    return res.json({ backups });
  } catch (err: any) {
    console.error('List backups error:', err);
    return res.status(500).json({ error: 'Failed to list database backups', message: err?.message });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /reset — controlled reset of employee database (PRESERVES 100% OF LOGINS)
// ─────────────────────────────────────────────────────────────────────────────
router.post('/reset', authorize('DELETE'), async (req: AuthRequest, res: Response) => {
  if (!['SUPER_ADMIN', 'ADMIN'].includes(req.user!.role)) {
    return res.status(403).json({
      error: 'Forbidden: Super Admin or Admin role required',
      message: 'Only a Super Admin or Admin may perform an employee database reset.',
    });
  }

  const resetSchema = z.object({
    confirm: z.literal('RESET_APPROVED_EMPLOYEES'),
    reason: z.string().optional(),
  });

  const parsed = resetSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      error: 'Confirmation required',
      message: 'You must supply { confirm: "RESET_APPROVED_EMPLOYEES" } to execute employee cleanup.',
    });
  }

  try {
    const result = await EmployeeResetService.resetEmployeeDatabase({
      userId: req.user!.id,
      userName: req.user!.fullName || req.user!.email,
      role: req.user!.role,
      ipAddress: req.ip || req.socket.remoteAddress || '127.0.0.1',
    });

    return res.json({
      success: true,
      message: 'Employee database successfully reset with verified disk backup. All user logins, credentials, roles, and permissions are 100% PRESERVED.',
      result,
    });
  } catch (err: any) {
    console.error('Employee reset error:', err);
    return res.status(500).json({
      error: 'Employee database reset failed',
      message: err?.message,
    });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// Workforce CSV export (mounted separately at /api/employees/export)
// ─────────────────────────────────────────────────────────────────────────────
export const employeeExportRouter = Router();
employeeExportRouter.use(authenticate);

employeeExportRouter.get(
  '/csv',
  exportLimiter,
  authorize('VIEW'),
  async (req: AuthRequest, res: Response) => {
    try {
      const actor = toActor(req);
      const unmask = String(req.query.unmask || '') === 'true';
      const result = await buildEmployeeExportCsv({
        actor,
        locationId: req.query.locationId ? String(req.query.locationId) : undefined,
        departmentId: req.query.departmentId ? String(req.query.departmentId) : undefined,
        status: req.query.status ? String(req.query.status) : undefined,
        search: req.query.search ? String(req.query.search) : undefined,
        unmaskSensitive: unmask,
      });

      AuditService.log({
        userId: req.user!.id,
        locationId: req.user!.locationId,
        action: 'EMPLOYEE_CSV_EXPORT',
        entityType: 'Employee',
        entityId: result.fileName,
        ipAddress: req.ip || req.socket.remoteAddress || '127.0.0.1',
        userAgent: (req.headers['user-agent'] as string) || 'Client',
        riskScore: 25,
        tags: ['data-export'],
        after: { count: result.count, unmaskedSensitive: unmask && canViewSensitive(actor) },
      }).catch(() => {});

      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${result.fileName}"`);
      res.setHeader('Cache-Control', 'no-store');
      res.send('\uFEFF' + result.csv);
    } catch (err: any) {
      console.error('Employee export error:', err);
      res.status(500).json({ error: 'Failed to export employee records' });
    }
  }
);

employeeExportRouter.get(
  '/xlsx',
  exportLimiter,
  authorize('VIEW'),
  async (req: AuthRequest, res: Response) => {
    try {
      const actor = toActor(req);
      const unmask = String(req.query.unmask || '') === 'true';
      const result = await buildEmployeeExportWorkbook({
        actor,
        locationId: req.query.locationId ? String(req.query.locationId) : undefined,
        departmentId: req.query.departmentId ? String(req.query.departmentId) : undefined,
        status: req.query.status ? String(req.query.status) : undefined,
        search: req.query.search ? String(req.query.search) : undefined,
        unmaskSensitive: unmask,
      });
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename="${result.fileName}"`);
      res.setHeader('Cache-Control', 'no-store');
      res.send(result.buffer);
    } catch (err: any) {
      console.error('Employee XLSX export error:', err);
      res.status(500).json({ error: 'Failed to export employee Excel workbook' });
    }
  }
);

employeeExportRouter.get(
  '/pdf',
  exportLimiter,
  authorize('VIEW'),
  async (req: AuthRequest, res: Response) => {
    try {
      const actor = toActor(req);
      const result = await buildEmployeeExportPdf({
        actor,
        locationId: req.query.locationId ? String(req.query.locationId) : undefined,
        departmentId: req.query.departmentId ? String(req.query.departmentId) : undefined,
        status: req.query.status ? String(req.query.status) : undefined,
        search: req.query.search ? String(req.query.search) : undefined,
      });
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${result.fileName}"`);
      res.setHeader('Cache-Control', 'no-store');
      res.send(result.buffer);
    } catch (err: any) {
      console.error('Employee PDF export error:', err);
      res.status(500).json({ error: 'Failed to export employee PDF' });
    }
  }
);

export default router;
