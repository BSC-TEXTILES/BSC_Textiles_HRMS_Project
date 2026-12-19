/**
 * ESSL Biometric & Microsoft SQL Server Management API
 *
 * Provides RBAC-enforced, location-scoped endpoints for:
 *  - Live Attendance & Complete Employee Profile + Photo retrieval
 *  - Daily / Monthly / Punch History / Late / Early / Missing / Overtime reports
 *  - Microsoft SQL Server Connection Management, Schema Discovery & Sync
 *  - Synchronization History & Unmatched Biometric Employee Mapping
 *  - Excel (.xlsx) and PDF (.pdf) Report Exports
 */

import { Router, Response } from 'express';
import ExcelJS from 'exceljs';
import PDFDocument from 'pdfkit';
import { authenticate, AuthRequest } from '../middleware/auth.js';
import { pool } from '../nativeDb.js';
import { EsslSqlServerService, ensureEsslSqlSchema } from '../services/esslSqlServerService.js';
import { saveEmployeeBiometricMapping } from '../services/biometricService.js';
import { retryHeldPunches } from '../services/biometric/review.js';
import { toUtcMysqlString } from '../services/biometric/timeCodec.js';
import { AuditService } from '../services/auditService.js';

const router = Router();
router.use(authenticate);

const ALL_LOCATION_ROLES = new Set(['SUPER_ADMIN', 'ADMIN', 'HR_AUDITOR', 'HR_MANAGER']);
const HR_ADMIN_ROLES = new Set(['SUPER_ADMIN', 'ADMIN', 'HR_MANAGER', 'HR_EXECUTIVE', 'HR_AUDITOR']);
const MANAGER_ROLES = new Set(['LOCATION_MANAGER', 'FLOOR_MANAGER', 'DEPARTMENT_MANAGER', 'TEAM_LEAD']);

function istTodayYmd(): string {
  const now = new Date();
  const ist = new Date(now.getTime() + 330 * 60 * 1000);
  return ist.toISOString().slice(0, 10);
}

function shiftYmd(ymd: string, deltaDays: number): string {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + deltaDays);
  return d.toISOString().slice(0, 10);
}

function resolveDateRange(query: any): { from: string; to: string } {
  const today = istTodayYmd();
  const preset = String(query.preset || '').toLowerCase();
  if (preset === 'yesterday') {
    const y = shiftYmd(today, -1);
    return { from: y, to: y };
  }
  if (preset === '7d' || preset === 'last7') {
    return { from: shiftYmd(today, -6), to: today };
  }
  if (preset === '30d' || preset === 'last30') {
    return { from: shiftYmd(today, -29), to: today };
  }
  if (query.from && query.to) {
    const f = String(query.from).slice(0, 10);
    const t = String(query.to).slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(f) && /^\d{4}-\d{2}-\d{2}$/.test(t)) {
      return f <= t ? { from: f, to: t } : { from: t, to: f };
    }
  }
  if (query.date && /^\d{4}-\d{2}-\d{2}$/.test(String(query.date))) {
    const d = String(query.date).slice(0, 10);
    return { from: d, to: d };
  }
  return { from: today, to: today };
}

function applyScope(req: AuthRequest, requestedLocationCode?: string): {
  selfEmployeeId: string | null;
  locationId: string | null;
  locationCode: string | null;
} {
  const role = req.user!.role;
  const isStaffOnly = !HR_ADMIN_ROLES.has(role) && !MANAGER_ROLES.has(role);
  if (isStaffOnly) {
    return {
      selfEmployeeId: req.user!.employeeId || '__NONE__',
      locationId: req.user!.locationId || null,
      locationCode: null,
    };
  }
  if (!ALL_LOCATION_ROLES.has(role) && req.user!.locationId) {
    return {
      selfEmployeeId: null,
      locationId: req.user!.locationId,
      locationCode: null,
    };
  }
  const code = requestedLocationCode && requestedLocationCode.toUpperCase() !== 'ALL'
    ? requestedLocationCode.toUpperCase().trim()
    : null;
  return {
    selfEmployeeId: null,
    locationId: null,
    locationCode: code,
  };
}

function formatDurationHm(seconds: number | null | undefined): string {
  const s = Math.max(0, Number(seconds || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return `${String(h).padStart(2, '0')}h ${String(m).padStart(2, '0')}m`;
}

function formatTimeIst(val: any): string {
  if (!val) return '--';
  const d = new Date(val);
  if (Number.isNaN(d.getTime())) return '--';
  return d.toLocaleTimeString('en-IN', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  });
}

async function queryAttendanceDataset(req: AuthRequest) {
  const { from, to } = resolveDateRange(req.query);
  const scope = applyScope(req, req.query.locationCode ? String(req.query.locationCode) : undefined);
  const departmentId = req.query.departmentId && req.query.departmentId !== 'ALL'
    ? String(req.query.departmentId)
    : null;
  const employeeQuery = req.query.employeeQuery ? String(req.query.employeeQuery).trim() : null;
  const statusFilter = req.query.status && req.query.status !== 'ALL'
    ? String(req.query.status).toUpperCase()
    : null;
  const reportType = req.query.reportType ? String(req.query.reportType).toLowerCase() : 'all';

  const conditions: string[] = ['a.attendanceDate BETWEEN ? AND ?'];
  const params: any[] = [from, to];

  if (scope.selfEmployeeId) {
    conditions.push('a.employeeId = ?');
    params.push(scope.selfEmployeeId);
  } else if (scope.locationId) {
    conditions.push('e.locationId = ?');
    params.push(scope.locationId);
  } else if (scope.locationCode) {
    conditions.push('l.code = ?');
    params.push(scope.locationCode);
  }

  if (departmentId) {
    conditions.push('e.departmentId = ?');
    params.push(departmentId);
  }

  if (employeeQuery) {
    conditions.push('(e.fullName LIKE ? OR e.employeeCode LIKE ? OR bem.enrollmentNumber LIKE ?)');
    const like = `%${employeeQuery}%`;
    params.push(like, like, like);
  }

  if (statusFilter === 'MISSING_PUNCH' || reportType === 'missing') {
    conditions.push('(a.actualLogin IS NOT NULL AND a.actualLogout IS NULL)');
  } else if (statusFilter === 'LATE' || reportType === 'late') {
    conditions.push("(a.lateLoginSeconds > 0 OR a.status = 'LATE')");
  } else if (statusFilter === 'EARLY' || reportType === 'early') {
    conditions.push("(a.earlyLogoutSeconds > 0 OR a.status = 'EARLY')");
  } else if (statusFilter === 'OVERTIME' || reportType === 'overtime') {
    conditions.push("(a.overtimeSeconds > 0 OR a.status = 'OVERTIME')");
  } else if (statusFilter) {
    conditions.push('a.status = ?');
    params.push(statusFilter);
  }

  const page = Math.max(1, Number(req.query.page || 1));
  const limit = Math.min(Math.max(1, Number(req.query.limit || 50)), 500);
  const offset = (page - 1) * limit;

  const whereSql = conditions.join(' AND ');

  const [rows]: any = await pool.query(
    `SELECT
       a.id,
       a.employeeId,
       a.attendanceDate,
       a.actualLogin,
       a.actualLogout,
       a.scheduledLogin,
       a.scheduledLogout,
       a.lateLoginSeconds,
       a.earlyLogoutSeconds,
       a.overtimeSeconds,
       a.totalWorkingSeconds,
       a.effectiveWorkingSeconds,
       a.status,
       a.updatedAt,
       e.employeeCode,
       e.fullName,
       e.designation,
       e.phone,
       e.joiningDate,
       e.status AS employmentStatus,
       e.photoUrl,
       e.reportingManager,
       l.id AS locationId,
       l.code AS locationCode,
       l.name AS locationName,
       d.id AS departmentId,
       d.name AS departmentName,
       sec.name AS sectionName,
       sh.name AS shiftName,
       sh.startTime AS shiftStart,
       sh.endTime AS shiftEnd,
       bem.enrollmentNumber AS biometricNumber
     FROM attendance a
     JOIN employee e ON a.employeeId = e.id
     LEFT JOIN location l ON e.locationId = l.id
     LEFT JOIN department d ON e.departmentId = d.id
     LEFT JOIN section sec ON e.sectionId = sec.id
     LEFT JOIN shift sh ON COALESCE(a.shiftId, e.shiftId) = sh.id
     LEFT JOIN biometric_employee_mappings bem ON bem.employeeId = e.id AND bem.status = 'ACTIVE'
     WHERE ${whereSql}
     ORDER BY a.attendanceDate DESC, a.actualLogin DESC, e.fullName ASC
     LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );

  const [countRows]: any = await pool.query(
    `SELECT
       COUNT(*) AS total,
       SUM(CASE WHEN a.status IN ('PRESENT','LATE','EARLY','OVERTIME','FACE_VERIFIED') THEN 1 ELSE 0 END) AS presentCount,
       SUM(CASE WHEN a.lateLoginSeconds > 0 OR a.status = 'LATE' THEN 1 ELSE 0 END) AS lateCount,
       SUM(CASE WHEN a.earlyLogoutSeconds > 0 OR a.status = 'EARLY' THEN 1 ELSE 0 END) AS earlyCount,
       SUM(CASE WHEN a.actualLogin IS NOT NULL AND a.actualLogout IS NULL THEN 1 ELSE 0 END) AS missingCount,
       SUM(CASE WHEN a.overtimeSeconds > 0 OR a.status = 'OVERTIME' THEN 1 ELSE 0 END) AS overtimeCount
     FROM attendance a
     JOIN employee e ON a.employeeId = e.id
     LEFT JOIN location l ON e.locationId = l.id
     LEFT JOIN biometric_employee_mappings bem ON bem.employeeId = e.id AND bem.status = 'ACTIVE'
     WHERE ${whereSql}`,
    params
  );

  return {
    from,
    to,
    page,
    limit,
    total: Number(countRows?.[0]?.total || 0),
    summary: {
      present: Number(countRows?.[0]?.presentCount || 0),
      late: Number(countRows?.[0]?.lateCount || 0),
      early: Number(countRows?.[0]?.earlyCount || 0),
      missing: Number(countRows?.[0]?.missingCount || 0),
      overtime: Number(countRows?.[0]?.overtimeCount || 0),
    },
    rows: (rows || []).map((r: any) => ({
      ...r,
      photoUrl: r.photoUrl || null,
      isMissingPunch: Boolean(r.actualLogin && !r.actualLogout),
      workingHoursFormatted: formatDurationHm(r.totalWorkingSeconds),
      lateMinutes: Math.round(Number(r.lateLoginSeconds || 0) / 60),
      earlyMinutes: Math.round(Number(r.earlyLogoutSeconds || 0) / 60),
      overtimeMinutes: Math.round(Number(r.overtimeSeconds || 0) / 60),
    })),
  };
}

// ---------------------------------------------------------------------------
// 1. Live Attendance & Sub-reports
// ---------------------------------------------------------------------------
router.get('/live-attendance', async (req: AuthRequest, res: Response) => {
  try {
    await ensureEsslSqlSchema();
    const dataset = await queryAttendanceDataset(req);

    const [syncMeta]: any = await pool.query(
      `SELECT MAX(lastSyncAt) AS lastSyncAt FROM essl_sql_connections WHERE isActive = 1`
    ).catch(() => [[]]);
    const [unmatchedRows]: any = await pool.query(
      `SELECT COUNT(DISTINCT enrollmentNumber) AS cnt FROM biometric_raw_punches WHERE syncStatus = 'UNMAPPED'`
    ).catch(() => [[]]);

    const today = istTodayYmd();
    const scope = applyScope(req, req.query.locationCode ? String(req.query.locationCode) : undefined);
    const empConds = ["e.status = 'ACTIVE'"];
    const empParams: any[] = [];
    if (scope.selfEmployeeId) {
      empConds.push('e.id = ?');
      empParams.push(scope.selfEmployeeId);
    } else if (scope.locationId) {
      empConds.push('e.locationId = ?');
      empParams.push(scope.locationId);
    } else if (scope.locationCode) {
      empConds.push('l.code = ?');
      empParams.push(scope.locationCode);
    }

    const [empCountRows]: any = await pool.query(
      `SELECT COUNT(*) AS cnt FROM employee e LEFT JOIN location l ON e.locationId = l.id WHERE ${empConds.join(' AND ')}`,
      empParams
    ).catch(() => [[]]);
    const totalEmployees = Number(empCountRows?.[0]?.cnt || 0);

    const [leaveRows]: any = await pool.query(
      `SELECT COUNT(DISTINCT lr.employeeId) AS cnt
       FROM leaverequest lr
       JOIN employee e ON lr.employeeId = e.id
       LEFT JOIN location l ON e.locationId = l.id
       WHERE lr.status = 'APPROVED' AND ? BETWEEN DATE(lr.startDate) AND DATE(lr.endDate)
       AND ${empConds.join(' AND ')}`,
      [today, ...empParams]
    ).catch(() => [[]]);

    const [devRows]: any = await pool.query(
      `SELECT COUNT(*) AS totalDevices,
              SUM(CASE WHEN status = 'CONNECTED' THEN 1 ELSE 0 END) AS connectedDevices
       FROM biometric_devices WHERE isActive = 1`
    ).catch(() => [[]]);

    const present = dataset.summary.present || 0;
    const onLeave = Number(leaveRows?.[0]?.cnt || 0);
    const absent = Math.max(0, totalEmployees - present - onLeave);

    res.json({
      ...dataset,
      summary: {
        ...dataset.summary,
        totalEmployees,
        absent,
        insideNow: dataset.summary.missing,
        onLeave,
        devicesConnected: Number(devRows?.[0]?.connectedDevices || 0),
        devicesTotal: Number(devRows?.[0]?.totalDevices || 0),
      },
      lastSyncAt: syncMeta?.[0]?.lastSyncAt || null,
      unmatchedCount: Number(unmatchedRows?.[0]?.cnt || 0),
    });
  } catch (err: any) {
    console.error('[essl-biometric] live-attendance error:', err);
    res.status(500).json({ error: 'Failed to load live biometric attendance' });
  }
});

// ---------------------------------------------------------------------------
// 2. Monthly Attendance Summary
// ---------------------------------------------------------------------------
router.get('/monthly-attendance', async (req: AuthRequest, res: Response) => {
  try {
    const today = istTodayYmd();
    const year = Number(req.query.year || today.slice(0, 4));
    const month = Number(req.query.month || today.slice(5, 7));
    const lastDay = new Date(year, month, 0).getDate();
    const from = `${year}-${String(month).padStart(2, '0')}-01`;
    const to = `${year}-${String(month).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;

    const scope = applyScope(req, req.query.locationCode ? String(req.query.locationCode) : undefined);
    const conditions = ['a.attendanceDate BETWEEN ? AND ?'];
    const params: any[] = [from, to];

    if (scope.selfEmployeeId) {
      conditions.push('e.id = ?');
      params.push(scope.selfEmployeeId);
    } else if (scope.locationId) {
      conditions.push('e.locationId = ?');
      params.push(scope.locationId);
    } else if (scope.locationCode) {
      conditions.push('l.code = ?');
      params.push(scope.locationCode);
    }

    const [rows]: any = await pool.query(
      `SELECT
         e.id AS employeeId,
         e.employeeCode,
         e.fullName,
         e.designation,
         e.photoUrl,
         l.code AS locationCode,
         l.name AS locationName,
         d.name AS departmentName,
         COUNT(a.id) AS totalDays,
         SUM(CASE WHEN a.status IN ('PRESENT','LATE','EARLY','OVERTIME','FACE_VERIFIED') THEN 1 ELSE 0 END) AS presentDays,
         SUM(CASE WHEN a.lateLoginSeconds > 0 THEN 1 ELSE 0 END) AS lateDays,
         SUM(CASE WHEN a.earlyLogoutSeconds > 0 THEN 1 ELSE 0 END) AS earlyDays,
         SUM(CASE WHEN a.actualLogin IS NOT NULL AND a.actualLogout IS NULL THEN 1 ELSE 0 END) AS missingPunchDays,
         SUM(COALESCE(a.totalWorkingSeconds, 0)) AS totalWorkingSeconds,
         SUM(COALESCE(a.overtimeSeconds, 0)) AS totalOvertimeSeconds
       FROM employee e
       LEFT JOIN attendance a ON a.employeeId = e.id AND ${conditions.join(' AND ')}
       LEFT JOIN location l ON e.locationId = l.id
       LEFT JOIN department d ON e.departmentId = d.id
       WHERE e.status = 'ACTIVE'
       ${scope.selfEmployeeId ? 'AND e.id = ?' : ''}
       ${scope.locationId ? 'AND e.locationId = ?' : ''}
       ${scope.locationCode ? 'AND l.code = ?' : ''}
       GROUP BY e.id, e.employeeCode, e.fullName, e.designation, e.photoUrl, l.code, l.name, d.name
       ORDER BY e.fullName ASC`,
      [
        ...params,
        ...(scope.selfEmployeeId ? [scope.selfEmployeeId] : []),
        ...(scope.locationId ? [scope.locationId] : []),
        ...(scope.locationCode ? [scope.locationCode] : []),
      ]
    );

    res.json({
      year,
      month,
      from,
      to,
      rows: (rows || []).map((r: any) => ({
        ...r,
        workingHoursFormatted: formatDurationHm(r.totalWorkingSeconds),
        overtimeFormatted: formatDurationHm(r.totalOvertimeSeconds),
      })),
    });
  } catch (err: any) {
    console.error('[essl-biometric] monthly-attendance error:', err);
    res.status(500).json({ error: 'Failed to load monthly attendance summary' });
  }
});

// ---------------------------------------------------------------------------
// 3. Employee Punch History
// ---------------------------------------------------------------------------
router.get('/punch-history', async (req: AuthRequest, res: Response) => {
  try {
    const { from, to } = resolveDateRange(req.query);
    const scope = applyScope(req, req.query.locationCode ? String(req.query.locationCode) : undefined);
    const employeeQuery = req.query.employeeQuery ? String(req.query.employeeQuery).trim() : null;
    const limit = Math.min(Math.max(1, Number(req.query.limit || 100)), 500);

    const fromUtc = toUtcMysqlString(new Date(`${from}T00:00:00.000+05:30`));
    const toUtc = toUtcMysqlString(new Date(`${to}T23:59:59.999+05:30`));
    const conditions = ['COALESCE(brp.punchTimeUtc, brp.punchTime) BETWEEN ? AND ?'];
    const params: any[] = [fromUtc, toUtc];

    if (scope.selfEmployeeId) {
      conditions.push('(bem.employeeId = ? OR att.employeeId = ?)');
      params.push(scope.selfEmployeeId, scope.selfEmployeeId);
    } else if (scope.locationId) {
      conditions.push('(e.locationId = ? OR bd.locationId = ?)');
      params.push(scope.locationId, scope.locationId);
    } else if (scope.locationCode) {
      conditions.push('(l.code = ? OR bd.locationCode = ?)');
      params.push(scope.locationCode, scope.locationCode);
    }

    if (employeeQuery) {
      conditions.push('(e.fullName LIKE ? OR e.employeeCode LIKE ? OR brp.enrollmentNumber LIKE ?)');
      const like = `%${employeeQuery}%`;
      params.push(like, like, like);
    }

    const [rows]: any = await pool.query(
      `SELECT
         brp.id,
         brp.serialNumber,
         brp.enrollmentNumber,
         brp.punchTime,
         brp.punchType,
         brp.verifyMode,
         brp.syncStatus,
         brp.receivedAt,
         bd.name AS deviceName,
         bd.locationCode AS deviceLocationCode,
         e.id AS employeeId,
         e.employeeCode,
         e.fullName,
         e.designation,
         e.photoUrl,
         l.code AS locationCode,
         l.name AS locationName,
         d.name AS departmentName
       FROM biometric_raw_punches brp
       LEFT JOIN biometric_devices bd ON brp.deviceId = bd.id OR brp.serialNumber = bd.serialNumber
       LEFT JOIN attendance att ON brp.attendanceId = att.id
       LEFT JOIN biometric_employee_mappings bem ON bem.enrollmentNumber = brp.enrollmentNumber AND bem.status = 'ACTIVE'
       LEFT JOIN employee e ON COALESCE(att.employeeId, bem.employeeId) = e.id
       LEFT JOIN location l ON e.locationId = l.id
       LEFT JOIN department d ON e.departmentId = d.id
       WHERE ${conditions.join(' AND ')}
       ORDER BY brp.punchTime DESC
       LIMIT ?`,
      [...params, limit]
    );

    res.json({ from, to, punches: rows || [] });
  } catch (err: any) {
    console.error('[essl-biometric] punch-history error:', err);
    res.status(500).json({ error: 'Failed to load biometric punch history' });
  }
});

// ---------------------------------------------------------------------------
// 4. Unmatched Biometric Employees & Mapping
// ---------------------------------------------------------------------------
router.get('/unmatched', async (req: AuthRequest, res: Response) => {
  try {
    if (!HR_ADMIN_ROLES.has(req.user!.role) && !MANAGER_ROLES.has(req.user!.role)) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    const [rows]: any = await pool.query(
      `SELECT
         brp.enrollmentNumber,
         brp.serialNumber,
         bd.name AS deviceName,
         bd.locationCode,
         COUNT(*) AS punchCount,
         MIN(brp.punchTime) AS firstPunchAt,
         MAX(brp.punchTime) AS lastPunchAt
       FROM biometric_raw_punches brp
       LEFT JOIN biometric_devices bd ON brp.deviceId = bd.id OR brp.serialNumber = bd.serialNumber
       WHERE brp.syncStatus = 'UNMAPPED'
       GROUP BY brp.enrollmentNumber, brp.serialNumber, bd.name, bd.locationCode
       ORDER BY lastPunchAt DESC
       LIMIT 200`
    );
    res.json({ unmatched: rows || [] });
  } catch (err: any) {
    console.error('[essl-biometric] unmatched error:', err);
    res.status(500).json({ error: 'Failed to load unmatched biometric employees' });
  }
});

router.post('/unmatched/map', async (req: AuthRequest, res: Response) => {
  try {
    if (!HR_ADMIN_ROLES.has(req.user!.role)) {
      return res.status(403).json({ error: 'Only Admin/HR may map biometric IDs to employees' });
    }
    const { employeeId, enrollmentNumber, showroomCode, serialNumber } = req.body || {};
    if (!employeeId || !enrollmentNumber) {
      return res.status(400).json({ error: 'employeeId and enrollmentNumber are required' });
    }
    await saveEmployeeBiometricMapping({
      employeeId: String(employeeId),
      enrollmentNumber: String(enrollmentNumber).trim(),
      showroomCode: showroomCode ? String(showroomCode).toUpperCase() : 'DAV',
      serialNumber: serialNumber ? String(serialNumber) : undefined,
      mappingSource: 'MANUAL_UNMATCHED_MAP',
    });
    const retried = await retryHeldPunches(200).catch(() => null);

    await AuditService.log({
      userId: req.user!.id,
      action: 'CREATE',
      entityType: 'biometric_employee_mappings',
      entityId: String(employeeId),
      after: { enrollmentNumber, showroomCode, serialNumber },
      ipAddress: req.ip,
    });

    res.json({ ok: true, retried });
  } catch (err: any) {
    console.error('[essl-biometric] map error:', err);
    res.status(500).json({ error: err?.message || 'Failed to map biometric employee' });
  }
});

// ---------------------------------------------------------------------------
// 5. SQL Server Connections, Schema Inspection & Sync Control (SUPER_ADMIN / ADMIN)
// ---------------------------------------------------------------------------
router.get('/sql-connections', async (req: AuthRequest, res: Response) => {
  try {
    if (!HR_ADMIN_ROLES.has(req.user!.role)) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    const connections = await EsslSqlServerService.listConnections();
    res.json({ connections });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || 'Failed to list SQL Server connections' });
  }
});

router.post('/sql-connections', async (req: AuthRequest, res: Response) => {
  try {
    if (req.user!.role !== 'SUPER_ADMIN') {
      return res.status(403).json({ error: 'Only Super Admin may configure SQL Server connections' });
    }
    const {
      id, name, host, port, databaseName, username, password,
      encryptConnection, trustServerCertificate, readOnlyMode,
      locationCode, syncIntervalSeconds, autoSyncEnabled, tableMapping, isActive,
    } = req.body || {};

    if (!name || !host || !databaseName || !username) {
      return res.status(400).json({ error: 'name, host, databaseName, and username are required' });
    }
    const saved = await EsslSqlServerService.saveConnection({
      id, name, host, port, databaseName, username, password,
      encryptConnection, trustServerCertificate, readOnlyMode,
      locationCode, syncIntervalSeconds, autoSyncEnabled, tableMapping, isActive,
      userId: req.user!.id,
    });
    await AuditService.log({
      userId: req.user!.id,
      action: id ? 'UPDATE' : 'CREATE',
      entityType: 'essl_sql_connections',
      entityId: saved.id,
      after: { name: saved.name, host: saved.host, databaseName: saved.databaseName, locationCode: saved.locationCode },
      ipAddress: req.ip,
    });
    res.status(id ? 200 : 201).json({ connection: saved });
  } catch (err: any) {
    res.status(400).json({ error: err?.message || 'Failed to save SQL Server connection' });
  }
});

router.delete('/sql-connections/:id', async (req: AuthRequest, res: Response) => {
  try {
    if (req.user!.role !== 'SUPER_ADMIN') {
      return res.status(403).json({ error: 'Only Super Admin may delete SQL Server connections' });
    }
    await EsslSqlServerService.deleteConnection(req.params.id);
    res.json({ ok: true });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || 'Failed to delete connection' });
  }
});

router.post('/sql-connections/:id/test', async (req: AuthRequest, res: Response) => {
  try {
    if (req.user!.role !== 'SUPER_ADMIN' && req.user!.role !== 'ADMIN') {
      return res.status(403).json({ error: 'Forbidden' });
    }
    const result = await EsslSqlServerService.testConnection(req.params.id);
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ ok: false, message: err?.message || 'Connection test failed' });
  }
});

router.get('/sql-connections/:id/inspect-schema', async (req: AuthRequest, res: Response) => {
  try {
    if (req.user!.role !== 'SUPER_ADMIN') {
      return res.status(403).json({ error: 'Only Super Admin may inspect SQL Server schema' });
    }
    const schema = await EsslSqlServerService.inspectSchema(req.params.id);
    res.json(schema);
  } catch (err: any) {
    res.status(500).json({ error: err?.message || 'Failed to inspect SQL Server schema' });
  }
});

router.post('/sql-connections/:id/sync', async (req: AuthRequest, res: Response) => {
  try {
    if (req.user!.role !== 'SUPER_ADMIN' && req.user!.role !== 'ADMIN') {
      return res.status(403).json({ error: 'Only Super Admin or Admin may trigger SQL Server sync' });
    }
    const result = await EsslSqlServerService.syncConnection(req.params.id, 'MANUAL', req.user!.id);
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ ok: false, error: err?.message || 'Sync failed' });
  }
});

router.get('/sync-logs', async (req: AuthRequest, res: Response) => {
  try {
    if (!HR_ADMIN_ROLES.has(req.user!.role)) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    const logs = await EsslSqlServerService.listSyncLogs(
      req.query.connectionId ? String(req.query.connectionId) : undefined,
      Number(req.query.limit || 50)
    );
    res.json({ logs });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to load synchronization logs' });
  }
});

// ---------------------------------------------------------------------------
// 6. Excel (.xlsx) & PDF (.pdf) Reports Export
// ---------------------------------------------------------------------------
router.get('/reports/export', async (req: AuthRequest, res: Response) => {
  try {
    const format = String(req.query.format || 'xlsx').toLowerCase();
    req.query.limit = '500';
    const dataset = await queryAttendanceDataset(req);

    const filename = `BSC_ESSL_Attendance_${dataset.from}_to_${dataset.to}.${format === 'pdf' ? 'pdf' : 'xlsx'}`;

    if (format === 'pdf') {
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);

      const doc = new PDFDocument({ margin: 30, size: 'A4', layout: 'landscape' });
      doc.pipe(res);

      doc.fontSize(15).fillColor('#092b69').text('BSC TEXTILES — ESSL BIOMETRIC ATTENDANCE REPORT', { align: 'left' });
      doc.fontSize(9).fillColor('#475569').text(`Period: ${dataset.from} to ${dataset.to}   |   Records: ${dataset.rows.length}   |   Generated: ${new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} IST`);
      doc.moveDown(0.8);

      const headers = ['Emp ID', 'Employee Name', 'Store', 'Dept', 'Date', 'First In', 'Last Out', 'Work Hrs', 'Late(m)', 'Early(m)', 'OT(m)', 'Status'];
      const widths = [52, 130, 45, 85, 65, 58, 58, 55, 45, 45, 42, 70];
      let y = doc.y;

      const drawRow = (cols: string[], isHeader = false) => {
        if (y > 540) {
          doc.addPage();
          y = 30;
        }
        let x = 30;
        if (isHeader) {
          doc.rect(30, y - 3, 760, 18).fill('#092b69');
          doc.fillColor('#ffffff').fontSize(8);
        } else {
          doc.fillColor('#1e293b').fontSize(7.5);
        }
        cols.forEach((txt, idx) => {
          doc.text(String(txt || ''), x + 2, y, { width: widths[idx] - 4, ellipsis: true, lineBreak: false });
          x += widths[idx];
        });
        y += isHeader ? 20 : 15;
      };

      drawRow(headers, true);
      for (const r of dataset.rows) {
        drawRow([
          r.employeeCode,
          r.fullName,
          r.locationCode || '--',
          r.departmentName || '--',
          String(r.attendanceDate).slice(0, 10),
          formatTimeIst(r.actualLogin),
          formatTimeIst(r.actualLogout),
          r.workingHoursFormatted,
          String(r.lateMinutes),
          String(r.earlyMinutes),
          String(r.overtimeMinutes),
          r.isMissingPunch ? 'MISSING OUT' : r.status,
        ]);
      }

      doc.end();
      return;
    }

    // Excel export
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('ESSL Attendance');
    sheet.columns = [
      { header: 'Employee ID', key: 'employeeCode', width: 14 },
      { header: 'Employee Name', key: 'fullName', width: 26 },
      { header: 'Location', key: 'locationCode', width: 12 },
      { header: 'Department', key: 'departmentName', width: 20 },
      { header: 'Date', key: 'attendanceDate', width: 14 },
      { header: 'First In (IST)', key: 'firstIn', width: 16 },
      { header: 'Last Out (IST)', key: 'lastOut', width: 16 },
      { header: 'Working Hours', key: 'workingHours', width: 16 },
      { header: 'Late (mins)', key: 'lateMinutes', width: 12 },
      { header: 'Early Departure (mins)', key: 'earlyMinutes', width: 20 },
      { header: 'Overtime (mins)', key: 'overtimeMinutes', width: 16 },
      { header: 'Status', key: 'status', width: 16 },
    ];
    sheet.getRow(1).font = { bold: true };

    for (const r of dataset.rows) {
      sheet.addRow({
        employeeCode: r.employeeCode,
        fullName: r.fullName,
        locationCode: r.locationCode || '--',
        departmentName: r.departmentName || '--',
        attendanceDate: String(r.attendanceDate).slice(0, 10),
        firstIn: formatTimeIst(r.actualLogin),
        lastOut: formatTimeIst(r.actualLogout),
        workingHours: r.workingHoursFormatted,
        lateMinutes: r.lateMinutes,
        earlyMinutes: r.earlyMinutes,
        overtimeMinutes: r.overtimeMinutes,
        status: r.isMissingPunch ? 'MISSING OUT' : r.status,
      });
    }

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    await workbook.xlsx.write(res);
    res.end();
  } catch (err: any) {
    console.error('[essl-biometric] export error:', err);
    res.status(500).json({ error: 'Failed to generate attendance export' });
  }
});

// ---------------------------------------------------------------------------
// 7. Employee Biometric Profile & Punch History
// ---------------------------------------------------------------------------
router.get('/employee-profile/:employeeId', async (req: AuthRequest, res: Response) => {
  try {
    const targetId = req.params.employeeId;
    const role = req.user!.role;
    const isStaffOnly = !HR_ADMIN_ROLES.has(role) && !MANAGER_ROLES.has(role);
    if (isStaffOnly && req.user!.employeeId !== targetId) {
      return res.status(403).json({ error: 'You may only view your own biometric attendance profile' });
    }

    const [empRows]: any = await pool.query(
      `SELECT e.id, e.employeeCode, e.fullName, e.designation, e.phone, e.joiningDate,
              e.status AS employmentStatus, e.photoUrl, e.reportingManager, e.locationId,
              l.code AS locationCode, l.name AS locationName,
              d.name AS departmentName, sec.name AS sectionName,
              sh.name AS shiftName, sh.startTime AS shiftStart, sh.endTime AS shiftEnd,
              bem.enrollmentNumber AS biometricNumber
       FROM employee e
       LEFT JOIN location l ON e.locationId = l.id
       LEFT JOIN department d ON e.departmentId = d.id
       LEFT JOIN section sec ON e.sectionId = sec.id
       LEFT JOIN shift sh ON e.shiftId = sh.id
       LEFT JOIN biometric_employee_mappings bem ON bem.employeeId = e.id AND bem.status = 'ACTIVE'
       WHERE e.id = ? LIMIT 1`,
      [targetId]
    );
    const emp = empRows?.[0];
    if (!emp) return res.status(404).json({ error: 'Employee not found' });

    if (!ALL_LOCATION_ROLES.has(role) && !isStaffOnly && req.user!.locationId && emp.locationId !== req.user!.locationId) {
      return res.status(403).json({ error: 'Access denied for this showroom location' });
    }

    const [punches]: any = await pool.query(
      `SELECT brp.id, brp.serialNumber, brp.enrollmentNumber, brp.punchTime, brp.punchType, brp.syncStatus,
              bd.name AS deviceName
       FROM biometric_raw_punches brp
       LEFT JOIN biometric_devices bd ON brp.deviceId = bd.id OR brp.serialNumber = bd.serialNumber
       LEFT JOIN attendance att ON brp.attendanceId = att.id
       WHERE att.employeeId = ? OR (? IS NOT NULL AND brp.enrollmentNumber = ?)
       ORDER BY brp.punchTime DESC LIMIT 30`,
      [targetId, emp.biometricNumber || null, emp.biometricNumber || '']
    ).catch(() => [[]]);

    const [attendanceHistory]: any = await pool.query(
      `SELECT attendanceDate, actualLogin, actualLogout, totalWorkingSeconds,
              lateLoginSeconds, earlyLogoutSeconds, overtimeSeconds, status
       FROM attendance
       WHERE employeeId = ?
       ORDER BY attendanceDate DESC LIMIT 15`,
      [targetId]
    ).catch(() => [[]]);

    res.json({
      employee: emp,
      punches: punches || [],
      attendanceHistory: attendanceHistory || [],
    });
  } catch (err: any) {
    console.error('[essl-biometric] employee-profile error:', err);
    res.status(500).json({ error: 'Failed to load employee biometric profile' });
  }
});

// ---------------------------------------------------------------------------
// 8. ESSL Biometric & SQL Sync Audit Trail
// ---------------------------------------------------------------------------
router.get('/audit-logs', async (req: AuthRequest, res: Response) => {
  try {
    if (!HR_ADMIN_ROLES.has(req.user!.role)) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    const [rows]: any = await pool.query(
      `SELECT a.id, a.userId, a.action, a.entityType, a.entityId, a.ipAddress, a.createdAt,
              u.fullName AS actorName, u.email AS actorEmail
       FROM auditlog a
       LEFT JOIN \`user\` u ON a.userId = u.id
       WHERE a.entityType IN ('essl_sql_connections', 'biometric_employee_mappings', 'biometric_devices', 'attendance_corrections', 'attendance')
       ORDER BY a.createdAt DESC LIMIT 100`
    ).catch(() => [[]]);
    res.json({ logs: rows || [] });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to load biometric audit trail' });
  }
});

export default router;
