/**
 * eSSL Biometric Integration — admin API behind the "eSSL Biometric
 * Integration" section of the website.
 *
 *   GET  /essl-integration/overview                 dashboard figures
 *   GET  /essl-integration/agents                   sync services (masked)
 *   GET  /essl-integration/agents/:id               one service + commands + terminals + recent errors
 *   POST /essl-integration/agents                   register a service; returns a one-time enrollment code
 *   PATCH /essl-integration/agents/:id              rename / relocate / change interval
 *   POST /essl-integration/agents/:id/enrollment-code  new one-time code (reinstall)
 *   POST /essl-integration/agents/:id/revoke        revoke the service's credentials
 *   POST /essl-integration/agents/:id/commands      pause / resume / restart / resync / retry / rotate / diagnostics / refresh
 *   GET  /essl-integration/agents/:id/diagnostics   last diagnostics snapshot
 *   GET  /essl-integration/devices                  terminals read from the eSSL database
 *   GET  /essl-integration/runs                     synchronisation log
 *   GET  /essl-integration/events                   errors and service events
 *   GET  /essl-integration/mappings                 biometric id -> employee mapping status
 *   GET  /essl-integration/mappings/employees       employee picker for mapping
 *   POST /essl-integration/mappings                 map / correct a biometric id
 *   GET  /essl-integration/installer                installer manifest
 *   GET  /essl-integration/installer/download       the Setup.exe (admins only)
 *
 * Every response is masked: no token hash, enrollment hash, SQL password or
 * API secret is ever selected into a response here.
 */
import path from 'node:path';
import { readInstallerManifest } from '../services/esslAgent/installerManifest.js';
import { Router, Response } from 'express';
import { authenticate, AuthRequest } from '../middleware/auth.js';
import { pool } from '../nativeDb.js';
import { AuditService } from '../services/auditService.js';
import { saveEmployeeBiometricMapping } from '../services/biometricService.js';
import { retryHeldPunches } from '../services/biometric/review.js';
import { normalizeDeviceUserId } from '../services/biometric/employeeIdentity.js';
import { ensureEsslAgentSchema } from '../scripts/setupEsslAgentSchema.js';
import {
  AGENT_COMMANDS,
  AGENT_OFFLINE_AFTER_MS,
  ESSL_LOCATIONS,
  HttpError,
  createAgent,
  getAgentRow,
  getDiagnostics,
  listAgents,
  listCommands,
  presentAgent,
  queueCommand,
  refreshSourceEmployeeResolution,
  reissueEnrollmentCode,
  resolveBiometricId,
  revokeAgent,
  updateAgentSettings,
} from '../services/esslAgent/esslAgentService.js';

const router = Router();
router.use(authenticate);

/** May open the section (dashboard, logs, live attendance, installer guide). */
export const ESSL_VIEW_ROLES = new Set(['SUPER_ADMIN', 'ADMIN', 'HR', 'HR_MANAGER', 'HR_EXECUTIVE', 'HR_AUDITOR']);
/** May map / correct biometric ids. */
export const ESSL_MAP_ROLES = new Set(['SUPER_ADMIN', 'ADMIN', 'HR', 'HR_MANAGER', 'HR_EXECUTIVE']);
/** May register services, send service commands and download the installer. */
export const ESSL_MANAGE_ROLES = new Set(['SUPER_ADMIN', 'ADMIN']);
/** See every location; everyone else is pinned to their own. */
const ALL_LOCATION_ROLES = new Set(['SUPER_ADMIN', 'ADMIN', 'HR_AUDITOR', 'HR_MANAGER', 'HR']);

function role(req: AuthRequest): string {
  return String(req.user?.role || '');
}

function deny(res: Response, message = 'You do not have access to this eSSL integration action.') {
  return res.status(403).json({ error: message });
}

function sendError(res: Response, err: any, fallback: string) {
  if (err instanceof HttpError) return res.status(err.status).json({ error: err.message, code: err.code });
  console.error(`[essl-integration] ${fallback}:`, err?.message || err);
  return res.status(500).json({ error: fallback });
}

const locationCodeCache = new Map<string, string | null>();
async function userLocationCode(req: AuthRequest): Promise<string | null> {
  const raw = req.user?.locationId ? String(req.user.locationId) : '';
  if (!raw) return null;
  if ((ESSL_LOCATIONS as readonly string[]).includes(raw.toUpperCase())) return raw.toUpperCase();
  if (locationCodeCache.has(raw)) return locationCodeCache.get(raw)!;
  const [rows]: any = await pool.query('SELECT code FROM location WHERE id = ? LIMIT 1', [raw]);
  const code = rows?.[0]?.code ? String(rows[0].code).toUpperCase() : null;
  locationCodeCache.set(raw, code);
  return code;
}

/**
 * The location filter a request may use: elevated roles choose freely
 * (or see all); others are pinned to their own location, and a user with no
 * location and no elevated role sees nothing.
 */
async function scopedLocation(req: AuthRequest): Promise<{ code: string | null; denied: boolean }> {
  const requested = String(req.query.locationCode || '').toUpperCase().trim();
  if (ALL_LOCATION_ROLES.has(role(req))) {
    return { code: (ESSL_LOCATIONS as readonly string[]).includes(requested) ? requested : null, denied: false };
  }
  const own = await userLocationCode(req);
  if (!own) return { code: null, denied: true };
  return { code: own, denied: false };
}

function page(req: AuthRequest, defLimit = 25) {
  const limit = Math.min(200, Math.max(1, Number(req.query.limit) || defLimit));
  const p = Math.max(1, Number(req.query.page) || 1);
  return { limit, page: p, offset: (p - 1) * limit };
}

function istDayStart(now = new Date()): Date {
  const ist = new Date(now.getTime() + 330 * 60_000);
  return new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()) - 330 * 60_000);
}

router.use(async (req: AuthRequest, res, next) => {
  try {
    await ensureEsslAgentSchema();
  } catch (err: any) {
    return res.status(500).json({ error: 'eSSL integration tables are not available: ' + (err?.message || err) });
  }
  if (!ESSL_VIEW_ROLES.has(role(req))) return deny(res);
  next();
});

// ─── Overview ──────────────────────────────────────────────────────────────

router.get('/overview', async (req: AuthRequest, res: Response) => {
  try {
    const scope = await scopedLocation(req);
    if (scope.denied) return deny(res, 'Your account has no location assigned.');
    const agents = (await listAgents()).filter((a: any) => !scope.code || a.locationCode === scope.code);
    const active = agents.filter((a: any) => a.status === 'ACTIVE');

    const locParams: any[] = [];
    let devWhere = '1=1';
    if (scope.code) {
      devWhere = 'a.location_code = ?';
      locParams.push(scope.code);
    }
    const [devRows]: any = await pool.query(
      `SELECT d.last_ping_at, d.last_log_at, a.location_code
         FROM essl_source_device d JOIN essl_sync_agent a ON a.id = d.agent_id
        WHERE ${devWhere}`,
      locParams
    );
    const now = Date.now();
    const activeDevices = (devRows || []).filter((d: any) => {
      const ping = d.last_ping_at ? new Date(d.last_ping_at).getTime() : 0;
      return ping && now - ping < 15 * 60_000;
    }).length;

    const [unmappedRows]: any = await pool.query(
      `SELECT COUNT(*) AS n FROM essl_source_employee e JOIN essl_sync_agent a ON a.id = e.agent_id
        WHERE e.match_status <> 'MAPPED' ${scope.code ? 'AND a.location_code = ?' : ''}`,
      locParams
    );
    const [heldRows]: any = await pool.query(
      `SELECT COUNT(DISTINCT enrollmentNumber) AS n FROM biometric_raw_punches WHERE mappingStatus IN ('UNMAPPED','AMBIGUOUS')`
    ).catch(() => [[{ n: 0 }]]);

    const since24h = new Date(now - 24 * 60 * 60_000);
    const agentIds = agents.map((a: any) => a.id);
    let failedRuns24h = 0;
    let recentRuns: any[] = [];
    if (agentIds.length) {
      const ph = agentIds.map(() => '?').join(', ');
      const [fr]: any = await pool.query(
        `SELECT COUNT(*) AS n FROM essl_sync_run WHERE agent_id IN (${ph}) AND status = 'FAILED' AND started_at >= ?`,
        [...agentIds, since24h]
      );
      failedRuns24h = Number(fr?.[0]?.n || 0);
      const [rr]: any = await pool.query(
        `SELECT r.*, a.name AS agent_name, a.location_code FROM essl_sync_run r JOIN essl_sync_agent a ON a.id = r.agent_id
          WHERE r.agent_id IN (${ph}) ORDER BY r.started_at DESC LIMIT 8`,
        agentIds
      );
      recentRuns = (rr || []).map(presentRun);
    }

    const [todayRows]: any = await pool.query(
      `SELECT COUNT(*) AS n FROM biometric_raw_punches WHERE source = 'CONNECTOR' AND receivedAt >= ?`,
      [istDayStart()]
    ).catch(() => [[{ n: null }]]);

    const sum = (key: string) => active.reduce((s: number, a: any) => s + Number(key.split('.').reduce((o: any, k) => o?.[k], a) || 0), 0);
    const lastSuccess = active.map((a: any) => a.lastSuccessAt).filter(Boolean).sort().pop() || null;

    const locations = ESSL_LOCATIONS.filter((c) => !scope.code || c === scope.code).map((code) => {
      const at = agents.filter((a: any) => a.locationCode === code);
      return {
        code,
        agents: at.length,
        online: at.filter((a: any) => a.connection === 'ONLINE').length,
        sqlConnected: at.filter((a: any) => a.connection === 'ONLINE' && a.sql.status === 'CONNECTED').length,
        devices: (devRows || []).filter((d: any) => d.location_code === code).length,
        lastSuccessAt: at.map((a: any) => a.lastSuccessAt).filter(Boolean).sort().pop() || null,
      };
    });

    res.json({
      generatedAt: new Date().toISOString(),
      locationCode: scope.code,
      agents: {
        total: agents.length,
        installed: active.length,
        online: active.filter((a: any) => a.connection === 'ONLINE').length,
        offline: active.filter((a: any) => a.connection === 'OFFLINE').length,
        notInstalled: agents.filter((a: any) => a.connection === 'NOT_INSTALLED').length,
        paused: active.filter((a: any) => a.paused).length,
      },
      sql: {
        connected: active.filter((a: any) => a.connection === 'ONLINE' && a.sql.status === 'CONNECTED').length,
        disconnected: active.filter((a: any) => a.connection === 'ONLINE' && a.sql.status === 'DISCONNECTED').length,
      },
      lastSuccessAt: lastSuccess,
      totals: {
        synchronized: sum('totals.inserted') + sum('totals.duplicates') + sum('totals.unmapped'),
        inserted: sum('totals.inserted'),
        duplicates: sum('totals.duplicates'),
        unmapped: sum('totals.unmapped'),
        failed: sum('totals.failed'),
        today: todayRows?.[0]?.n === null ? null : Number(todayRows?.[0]?.n || 0),
      },
      pending: sum('queueDepth'),
      failedRecords: sum('deadLetterCount'),
      failedRuns24h,
      devices: { total: (devRows || []).length, active: activeDevices },
      unmappedEmployees: Number(unmappedRows?.[0]?.n || 0),
      heldPunchIds: Number(heldRows?.[0]?.n || 0),
      locations,
      services: agents,
      recentRuns,
    });
  } catch (err) {
    sendError(res, err, 'Failed to load the eSSL integration overview');
  }
});

// ─── Agents (sync services) ────────────────────────────────────────────────

router.get('/agents', async (req: AuthRequest, res: Response) => {
  try {
    const scope = await scopedLocation(req);
    if (scope.denied) return deny(res, 'Your account has no location assigned.');
    const agents = (await listAgents()).filter((a: any) => !scope.code || a.locationCode === scope.code);
    res.json({ agents, offlineAfterSeconds: Math.round(AGENT_OFFLINE_AFTER_MS / 1000) });
  } catch (err) {
    sendError(res, err, 'Failed to load sync services');
  }
});

router.get('/agents/:id', async (req: AuthRequest, res: Response) => {
  try {
    const row = await getAgentRow(req.params.id);
    if (!row) return res.status(404).json({ error: 'Sync service not found.' });
    const scope = await scopedLocation(req);
    if (scope.denied || (scope.code && row.location_code !== scope.code && !ALL_LOCATION_ROLES.has(role(req)))) return deny(res);
    const [devices]: any = await pool.query(
      `SELECT d.*, b.name AS hrms_name, b.status AS hrms_status FROM essl_source_device d
         LEFT JOIN biometric_devices b ON b.id = d.hrms_device_id
        WHERE d.agent_id = ? ORDER BY d.name`,
      [row.id]
    );
    const [events]: any = await pool.query(
      `SELECT id, level, code, message, occurred_at, created_at FROM essl_sync_event WHERE agent_id = ? ORDER BY created_at DESC LIMIT 20`,
      [row.id]
    );
    res.json({
      agent: presentAgent(row),
      commands: ESSL_MANAGE_ROLES.has(role(req)) ? await listCommands(row.id, 20) : [],
      devices: (devices || []).map(presentDevice),
      events: (events || []).map(presentEvent),
    });
  } catch (err) {
    sendError(res, err, 'Failed to load the sync service');
  }
});

router.post('/agents', async (req: AuthRequest, res: Response) => {
  if (!ESSL_MANAGE_ROLES.has(role(req))) return deny(res, 'Only Super Admin or Admin may register a sync service.');
  try {
    const result = await createAgent({
      name: req.body?.name,
      locationCode: req.body?.locationCode,
      syncIntervalSeconds: req.body?.syncIntervalSeconds,
      userId: req.user!.id,
      userName: (req.user as any)?.fullName || req.user?.email || null,
    });
    await AuditService.log({
      userId: req.user!.id,
      action: 'CREATE',
      entityType: 'essl_sync_agent',
      entityId: result.agent.id,
      after: { name: result.agent.name, locationCode: result.agent.locationCode },
      ipAddress: req.ip,
    });
    res.status(201).json(result);
  } catch (err) {
    sendError(res, err, 'Failed to register the sync service');
  }
});

router.patch('/agents/:id', async (req: AuthRequest, res: Response) => {
  if (!ESSL_MANAGE_ROLES.has(role(req))) return deny(res);
  try {
    const agent = await updateAgentSettings(req.params.id, {
      name: req.body?.name,
      locationCode: req.body?.locationCode,
      syncIntervalSeconds: req.body?.syncIntervalSeconds,
    });
    await AuditService.log({
      userId: req.user!.id,
      action: 'UPDATE',
      entityType: 'essl_sync_agent',
      entityId: agent.id,
      after: { name: agent.name, locationCode: agent.locationCode, syncIntervalSeconds: agent.syncIntervalSeconds },
      ipAddress: req.ip,
    });
    res.json({ agent });
  } catch (err) {
    sendError(res, err, 'Failed to update the sync service');
  }
});

router.post('/agents/:id/enrollment-code', async (req: AuthRequest, res: Response) => {
  if (!ESSL_MANAGE_ROLES.has(role(req))) return deny(res);
  try {
    const result = await reissueEnrollmentCode(req.params.id);
    await AuditService.log({ userId: req.user!.id, action: 'UPDATE', entityType: 'essl_sync_agent', entityId: req.params.id, after: { enrollmentCodeIssued: true }, ipAddress: req.ip });
    res.json(result);
  } catch (err) {
    sendError(res, err, 'Failed to issue an enrollment code');
  }
});

router.post('/agents/:id/revoke', async (req: AuthRequest, res: Response) => {
  if (role(req) !== 'SUPER_ADMIN') return deny(res, 'Only Super Admin may revoke a sync service.');
  try {
    await revokeAgent(req.params.id);
    await AuditService.log({ userId: req.user!.id, action: 'DELETE', entityType: 'essl_sync_agent', entityId: req.params.id, after: { revoked: true }, ipAddress: req.ip });
    res.json({ ok: true });
  } catch (err) {
    sendError(res, err, 'Failed to revoke the sync service');
  }
});

router.post('/agents/:id/commands', async (req: AuthRequest, res: Response) => {
  if (!ESSL_MANAGE_ROLES.has(role(req))) return deny(res, 'Only Super Admin or Admin may control the sync service.');
  try {
    const command = String(req.body?.command || '').toUpperCase();
    if (!(AGENT_COMMANDS as readonly string[]).includes(command)) return res.status(400).json({ error: 'Unknown command.' });
    const result = await queueCommand(req.params.id, command, req.body?.payload || {}, {
      id: req.user!.id,
      name: (req.user as any)?.fullName || req.user?.email || null,
    });
    await AuditService.log({
      userId: req.user!.id,
      action: 'UPDATE',
      entityType: 'essl_sync_agent',
      entityId: req.params.id,
      after: { command, payload: req.body?.payload || {} },
      ipAddress: req.ip,
    });
    res.status(202).json(result);
  } catch (err) {
    sendError(res, err, 'Failed to send the command');
  }
});

router.get('/agents/:id/diagnostics', async (req: AuthRequest, res: Response) => {
  if (!ESSL_MANAGE_ROLES.has(role(req))) return deny(res);
  try {
    res.json(await getDiagnostics(req.params.id));
  } catch (err) {
    sendError(res, err, 'Failed to load diagnostics');
  }
});

// ─── Terminals ─────────────────────────────────────────────────────────────

function presentDevice(d: any) {
  const ping = d.last_ping_at ? new Date(d.last_ping_at) : null;
  return {
    id: d.id,
    agentId: d.agent_id,
    sourceDeviceId: d.source_device_id,
    serialNumber: d.serial_number,
    name: d.name || d.hrms_name || d.serial_number,
    ipAddress: d.ip_address,
    sourceLocation: d.source_location,
    sourceStatus: d.source_status,
    lastPingAt: ping ? ping.toISOString() : null,
    lastLogAt: d.last_log_at ? new Date(d.last_log_at).toISOString() : null,
    reachable: ping ? Date.now() - ping.getTime() < 15 * 60_000 : null,
    hrmsDeviceId: d.hrms_device_id,
    locationCode: d.location_code || null,
    agentName: d.agent_name || null,
    updatedAt: d.updated_at ? new Date(d.updated_at).toISOString() : null,
  };
}

router.get('/devices', async (req: AuthRequest, res: Response) => {
  try {
    const scope = await scopedLocation(req);
    if (scope.denied) return deny(res);
    const [rows]: any = await pool.query(
      `SELECT d.*, a.location_code, a.name AS agent_name FROM essl_source_device d
         JOIN essl_sync_agent a ON a.id = d.agent_id
        ${scope.code ? 'WHERE a.location_code = ?' : ''}
        ORDER BY a.location_code, d.name`,
      scope.code ? [scope.code] : []
    );
    res.json({ devices: (rows || []).map(presentDevice) });
  } catch (err) {
    sendError(res, err, 'Failed to load terminals');
  }
});

// ─── Logs ──────────────────────────────────────────────────────────────────

function presentRun(r: any) {
  let retryHistory: any = null;
  try {
    retryHistory = r.retry_history ? JSON.parse(r.retry_history) : null;
  } catch {
    retryHistory = null;
  }
  return {
    id: r.id,
    agentId: r.agent_id,
    agentName: r.agent_name || null,
    locationCode: r.location_code || null,
    runRef: r.run_ref,
    trigger: r.trigger_type,
    startedAt: r.started_at ? new Date(r.started_at).toISOString() : null,
    completedAt: r.completed_at ? new Date(r.completed_at).toISOString() : null,
    sourceTables: r.source_tables,
    fetched: Number(r.fetched || 0),
    queued: Number(r.queued || 0),
    uploaded: Number(r.uploaded || 0),
    inserted: Number(r.inserted || 0),
    duplicates: Number(r.duplicates || 0),
    unmapped: Number(r.unmapped || 0),
    failed: Number(r.failed || 0),
    retries: Number(r.retries || 0),
    status: r.status,
    errorMessage: r.error_message || null,
    retryHistory,
  };
}

function presentEvent(e: any) {
  let detail: any = null;
  try {
    detail = e.detail_json ? JSON.parse(e.detail_json) : null;
  } catch {
    detail = null;
  }
  return {
    id: e.id,
    agentId: e.agent_id,
    agentName: e.agent_name || null,
    level: e.level,
    code: e.code,
    message: e.message,
    detail,
    occurredAt: e.occurred_at ? new Date(e.occurred_at).toISOString() : null,
    createdAt: e.created_at ? new Date(e.created_at).toISOString() : null,
  };
}

function dateRange(req: AuthRequest): { from: Date | null; to: Date | null } {
  const f = String(req.query.from || '');
  const t = String(req.query.to || '');
  const from = /^\d{4}-\d{2}-\d{2}$/.test(f) ? new Date(`${f}T00:00:00+05:30`) : null;
  const to = /^\d{4}-\d{2}-\d{2}$/.test(t) ? new Date(`${t}T23:59:59.999+05:30`) : null;
  return { from, to };
}

router.get('/runs', async (req: AuthRequest, res: Response) => {
  try {
    const scope = await scopedLocation(req);
    if (scope.denied) return deny(res);
    const { limit, page: p, offset } = page(req);
    const where: string[] = [];
    const params: any[] = [];
    if (scope.code) {
      where.push('a.location_code = ?');
      params.push(scope.code);
    }
    if (req.query.agentId) {
      where.push('r.agent_id = ?');
      params.push(String(req.query.agentId));
    }
    const status = String(req.query.status || '').toUpperCase();
    if (['SUCCESS', 'PARTIAL', 'FAILED', 'RETRYING'].includes(status)) {
      where.push('r.status = ?');
      params.push(status);
    }
    const { from, to } = dateRange(req);
    if (from) {
      where.push('r.started_at >= ?');
      params.push(from);
    }
    if (to) {
      where.push('r.started_at <= ?');
      params.push(to);
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const [rows]: any = await pool.query(
      `SELECT r.*, a.name AS agent_name, a.location_code FROM essl_sync_run r JOIN essl_sync_agent a ON a.id = r.agent_id
        ${whereSql} ORDER BY r.started_at DESC LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    );
    const [count]: any = await pool.query(
      `SELECT COUNT(*) AS n FROM essl_sync_run r JOIN essl_sync_agent a ON a.id = r.agent_id ${whereSql}`,
      params
    );
    res.json({ runs: (rows || []).map(presentRun), total: Number(count?.[0]?.n || 0), page: p, limit });
  } catch (err) {
    sendError(res, err, 'Failed to load synchronisation logs');
  }
});

router.get('/events', async (req: AuthRequest, res: Response) => {
  try {
    const scope = await scopedLocation(req);
    if (scope.denied) return deny(res);
    const { limit, page: p, offset } = page(req);
    const where: string[] = [];
    const params: any[] = [];
    if (scope.code) {
      where.push('a.location_code = ?');
      params.push(scope.code);
    }
    if (req.query.agentId) {
      where.push('e.agent_id = ?');
      params.push(String(req.query.agentId));
    }
    const level = String(req.query.level || '').toUpperCase();
    if (['INFO', 'WARN', 'ERROR'].includes(level)) {
      where.push('e.level = ?');
      params.push(level);
    }
    const { from, to } = dateRange(req);
    if (from) {
      where.push('e.created_at >= ?');
      params.push(from);
    }
    if (to) {
      where.push('e.created_at <= ?');
      params.push(to);
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const [rows]: any = await pool.query(
      `SELECT e.*, a.name AS agent_name FROM essl_sync_event e JOIN essl_sync_agent a ON a.id = e.agent_id
        ${whereSql} ORDER BY e.created_at DESC LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    );
    const [count]: any = await pool.query(
      `SELECT COUNT(*) AS n FROM essl_sync_event e JOIN essl_sync_agent a ON a.id = e.agent_id ${whereSql}`,
      params
    );
    res.json({ events: (rows || []).map(presentEvent), total: Number(count?.[0]?.n || 0), page: p, limit });
  } catch (err) {
    sendError(res, err, 'Failed to load service events');
  }
});

// ─── Employee mapping ──────────────────────────────────────────────────────

router.get('/mappings', async (req: AuthRequest, res: Response) => {
  try {
    const scope = await scopedLocation(req);
    if (scope.denied) return deny(res);
    const { limit, page: p, offset } = page(req, 50);
    const status = String(req.query.status || 'ALL').toUpperCase();
    const q = String(req.query.q || '').trim().toLowerCase();

    const [srcRows]: any = await pool.query(
      `SELECT s.agent_id, s.biometric_id, s.normalized_id, s.source_name, s.source_code, s.source_department,
              s.source_status, s.employee_id, s.match_status, s.match_rule, s.candidate_count, s.last_seen_at,
              a.location_code, a.name AS agent_name,
              e.employeeCode, e.fullName, e.photoUrl, e.designation, l.code AS employeeLocationCode
         FROM essl_source_employee s
         JOIN essl_sync_agent a ON a.id = s.agent_id
         LEFT JOIN employee e ON e.id = s.employee_id
         LEFT JOIN location l ON l.id = e.locationId
        ${scope.code ? 'WHERE a.location_code = ?' : ''}`,
      scope.code ? [scope.code] : []
    );

    // Held punches from ids the eSSL employee table did not list (or not yet read).
    const [heldRows]: any = await pool.query(
      `SELECT enrollmentNumber, mappingStatus, COUNT(*) AS punches, MAX(punchTimeUtc) AS lastPunchUtc, MAX(serialNumber) AS serialNumber
         FROM biometric_raw_punches WHERE mappingStatus IN ('UNMAPPED','AMBIGUOUS')
        GROUP BY enrollmentNumber, mappingStatus`
    ).catch(() => [[]]);
    const held = new Map<string, { punches: number; lastPunchUtc: any; serialNumber: string | null; status: string }>();
    for (const h of heldRows || []) {
      const n = normalizeDeviceUserId(h.enrollmentNumber).normalized;
      const prev = held.get(n);
      held.set(n, {
        punches: (prev?.punches || 0) + Number(h.punches || 0),
        lastPunchUtc: h.lastPunchUtc,
        serialNumber: h.serialNumber || null,
        status: h.mappingStatus,
      });
    }

    const items: any[] = (srcRows || []).map((s: any) => {
      const h = held.get(String(s.normalized_id || ''));
      return {
        key: `${s.agent_id}:${s.biometric_id}`,
        biometricId: s.biometric_id,
        sourceName: s.source_name,
        sourceCode: s.source_code,
        sourceDepartment: s.source_department,
        locationCode: s.location_code,
        agentName: s.agent_name,
        employeeId: s.employee_id,
        employeeCode: s.employeeCode || null,
        employeeName: s.fullName || null,
        employeeLocationCode: s.employeeLocationCode || null,
        photoUrl: s.photoUrl || null,
        designation: s.designation || null,
        status: s.match_status,
        rule: s.match_rule,
        candidateCount: Number(s.candidate_count || 0),
        heldPunches: h?.punches || 0,
        lastSeenAt: s.last_seen_at ? new Date(s.last_seen_at).toISOString() : null,
        inEsslMaster: true,
      };
    });
    const known = new Set((srcRows || []).map((s: any) => String(s.normalized_id || '')));
    if (!scope.code) {
      for (const [n, h] of held) {
        if (known.has(n)) continue;
        items.push({
          key: `held:${n}`,
          biometricId: n,
          sourceName: null,
          sourceCode: null,
          sourceDepartment: null,
          locationCode: null,
          agentName: null,
          employeeId: null,
          employeeCode: null,
          employeeName: null,
          employeeLocationCode: null,
          photoUrl: null,
          designation: null,
          status: h.status,
          rule: 'NONE',
          candidateCount: 0,
          heldPunches: h.punches,
          lastSeenAt: h.lastPunchUtc ? new Date(h.lastPunchUtc).toISOString() : null,
          inEsslMaster: false,
        });
      }
    }

    const filtered = items.filter((it) => {
      if (status === 'MAPPED' && it.status !== 'MAPPED') return false;
      if (status === 'UNMAPPED' && it.status === 'MAPPED') return false;
      if (status === 'AMBIGUOUS' && it.status !== 'AMBIGUOUS') return false;
      if (q) {
        const hay = [it.biometricId, it.sourceName, it.sourceCode, it.employeeCode, it.employeeName].filter(Boolean).join(' ').toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    // Unmapped first (they need attention), then by id.
    filtered.sort((a, b) => {
      const w = (s: string) => (s === 'MAPPED' ? 1 : 0);
      if (w(a.status) !== w(b.status)) return w(a.status) - w(b.status);
      return String(a.biometricId).localeCompare(String(b.biometricId), undefined, { numeric: true });
    });

    const counts = {
      total: items.length,
      mapped: items.filter((i) => i.status === 'MAPPED').length,
      unmapped: items.filter((i) => i.status === 'UNMAPPED').length,
      ambiguous: items.filter((i) => i.status === 'AMBIGUOUS').length,
    };
    res.json({ items: filtered.slice(offset, offset + limit), total: filtered.length, page: p, limit, counts });
  } catch (err) {
    sendError(res, err, 'Failed to load employee mapping');
  }
});

router.get('/mappings/employees', async (req: AuthRequest, res: Response) => {
  if (!ESSL_MAP_ROLES.has(role(req))) return deny(res);
  try {
    const scope = await scopedLocation(req);
    if (scope.denied) return deny(res);
    const q = String(req.query.q || '').trim();
    if (q.length < 2) return res.json({ employees: [] });
    const like = `%${q}%`;
    const [rows]: any = await pool.query(
      `SELECT e.id, e.employeeCode, e.fullName, e.designation, e.photoUrl, e.biometricDeviceEmployeeId, e.status,
              l.code AS locationCode, d.name AS departmentName
         FROM employee e
         LEFT JOIN location l ON l.id = e.locationId
         LEFT JOIN department d ON d.id = e.departmentId
        WHERE (e.fullName LIKE ? OR e.employeeCode LIKE ?)
          ${scope.code ? 'AND l.code = ?' : ''}
        ORDER BY e.fullName LIMIT 20`,
      scope.code ? [like, like, scope.code] : [like, like]
    );
    res.json({ employees: rows || [] });
  } catch (err) {
    sendError(res, err, 'Failed to search employees');
  }
});

router.post('/mappings', async (req: AuthRequest, res: Response) => {
  if (!ESSL_MAP_ROLES.has(role(req))) return deny(res, 'Only HR or Admin may map biometric ids.');
  try {
    const biometricId = String(req.body?.biometricId || '').trim();
    const employeeId = String(req.body?.employeeId || '').trim();
    const normalized = normalizeDeviceUserId(biometricId).normalized;
    if (!normalized || biometricId.length > 64) return res.status(400).json({ error: 'A biometric id is required.' });
    if (!employeeId) return res.status(400).json({ error: 'Choose the employee this biometric id belongs to.' });

    const [empRows]: any = await pool.query(
      `SELECT e.id, e.fullName, e.employeeCode, e.biometricDeviceEmployeeId, l.code AS locationCode
         FROM employee e LEFT JOIN location l ON l.id = e.locationId WHERE e.id = ? LIMIT 1`,
      [employeeId]
    );
    const emp = empRows?.[0];
    if (!emp) return res.status(404).json({ error: 'Employee not found.' });
    const scope = await scopedLocation(req);
    if (scope.denied || (!ALL_LOCATION_ROLES.has(role(req)) && scope.code && emp.locationCode !== scope.code)) {
      return deny(res, 'You can only map employees at your own location.');
    }

    // The employee's own biometric device id outranks every other rule, so it
    // must be unique: refuse if a different employee already carries it.
    const [clash]: any = await pool.query(
      `SELECT id, fullName, employeeCode FROM employee
        WHERE id <> ? AND TRIM(LEADING '0' FROM TRIM(COALESCE(biometricDeviceEmployeeId, ''))) = ? LIMIT 1`,
      [employeeId, normalized]
    );
    if (clash?.[0]) {
      return res.status(409).json({
        error: `Biometric id ${biometricId} is already recorded on ${clash[0].fullName} (${clash[0].employeeCode}). Remove it from that employee's profile first.`,
      });
    }
    const ownDeviceId = String(emp.biometricDeviceEmployeeId || '').trim();
    if (ownDeviceId && ownDeviceId.replace(/^0+/, '') !== normalized) {
      return res.status(409).json({
        error: `${emp.fullName} already has biometric id ${ownDeviceId}. Change it on the employee profile if this is a correction.`,
      });
    }

    const before = await resolveBiometricId(biometricId);
    await saveEmployeeBiometricMapping({
      employeeId,
      enrollmentNumber: biometricId,
      showroomCode: emp.locationCode || 'BEL',
      mappingSource: 'MANUAL', // allowed: MANUAL, ADMS_USERINFO, ZK_USER, DEVICE_ENROLLMENT, IMPORT; notes say where
      notes: `Mapped in eSSL Biometric Integration by ${(req.user as any)?.fullName || req.user!.id}`,
    });
    // Record the verified id on the employee (tier 1), so a matching employee
    // code on someone else cannot override this decision.
    if (!ownDeviceId) {
      await pool.query('UPDATE employee SET biometricDeviceEmployeeId = ? WHERE id = ?', [biometricId, employeeId]);
    }

    const after = await resolveBiometricId(biometricId);
    await refreshSourceEmployeeResolution({ biometricId });
    const replay = await retryHeldPunches(500).catch((e: any) => ({ error: e?.message }));

    await AuditService.log({
      userId: req.user!.id,
      action: before.employeeId ? 'UPDATE' : 'CREATE',
      entityType: 'biometric_employee_mappings',
      entityId: employeeId,
      before: { biometricId, employeeId: before.employeeId, status: before.status },
      after: { biometricId, employeeId: after.employeeId, status: after.status },
      ipAddress: req.ip,
    });

    res.json({
      ok: after.status === 'MAPPED' && after.employeeId === employeeId,
      resolution: after,
      replay,
      note:
        before.employeeId && before.employeeId !== employeeId
          ? 'New and held punches now go to the selected employee. Attendance already recorded for the previous employee is not moved; correct it in Punch Corrections.'
          : undefined,
    });
  } catch (err) {
    sendError(res, err, 'Failed to save the mapping');
  }
});

// ─── Installer ─────────────────────────────────────────────────────────────

const readManifest = readInstallerManifest;

router.get('/installer', (req: AuthRequest, res: Response) => {
  const found = readManifest();
  res.json({
    available: Boolean(found),
    canDownload: ESSL_MANAGE_ROLES.has(role(req)),
    manifest: found
      ? {
          productName: found.manifest.productName,
          version: found.manifest.version,
          fileName: found.manifest.fileName,
          sizeBytes: found.manifest.sizeBytes,
          sha256: found.manifest.sha256,
          builtAt: found.manifest.builtAt,
          nodeRuntime: found.manifest.nodeRuntime,
          serviceWrapper: found.manifest.serviceWrapper,
          signed: Boolean(found.manifest.signed),
        }
      : null,
  });
});

router.get('/installer/download', async (req: AuthRequest, res: Response) => {
  if (!ESSL_MANAGE_ROLES.has(role(req))) return deny(res, 'Only Super Admin or Admin may download the installer.');
  const found = readManifest();
  if (!found) return res.status(404).json({ error: 'The installer has not been published on this server.' });
  const fileName = path.basename(String(found.manifest.fileName));
  await AuditService.log({
    userId: req.user!.id,
    action: 'EXPORT',
    entityType: 'essl_sync_installer',
    entityId: String(found.manifest.version || ''),
    after: { fileName },
    ipAddress: req.ip,
  }).catch(() => undefined);
  res.setHeader('X-Content-SHA256', String(found.manifest.sha256 || ''));
  res.download(path.join(found.dir, fileName), fileName);
});

export default router;
