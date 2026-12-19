/**
 * eSSL Biometric Sync Agent — server side.
 *
 * The Windows sync service ("agent") runs next to the eSSL eTimeTrackLite
 * SQL Server on the showroom LAN. It never touches MySQL: it reads new
 * attendance rows from SQL Server and pushes them here over authenticated
 * HTTPS. This module owns everything the HRMS keeps about those agents:
 *
 *   - enrollment: an admin creates an agent and gets a one-time code; the
 *     installer exchanges it for a long-lived token (only its SHA-256 is
 *     stored, and the code is single-use and expires);
 *   - token rotation without lockout: a rotated token is held as "pending" and
 *     both are accepted until the agent first uses the new one;
 *   - punch ingestion through the canonical `ingestPunches` pipeline, with a
 *     receipt per source transaction id so replays are reported as duplicates
 *     and nothing is attributed twice;
 *   - heartbeats, sync-run logs, error events, diagnostics, and a command queue
 *     the agent drains on each heartbeat (pause, resume, restart, resync …);
 *   - the employee / terminal master read from the eSSL database, with the
 *     HRMS employee every biometric id currently resolves to.
 */
import crypto from 'node:crypto';
import { pool } from '../../nativeDb.js';
import { socketIO } from '../../socket.js';
import { ingestPunches, IngestPunchInput, findExactCandidates, findSuffixCandidates } from '../biometric/ingest.js';
import { normalizeDeviceUserId, resolveEmployeeIdentity } from '../biometric/employeeIdentity.js';
import { getDeviceConfig, registerDeviceConfig } from '../biometric/settings.js';
import { normalizeEsslSqlPunchState } from '../esslSqlServerService.js';
import { ensureEsslAgentSchema } from '../../scripts/setupEsslAgentSchema.js';
import { latestAgentVersion } from './installerManifest.js';

export const ESSL_LOCATIONS = ['BEL', 'DAV', 'SHI'] as const;
export const AGENT_COMMANDS = [
  'PAUSE',
  'RESUME',
  'RESTART',
  'RESYNC',
  'RETRY_FAILED',
  'ROTATE_TOKEN',
  'COLLECT_DIAGNOSTICS',
  'REFRESH_MASTER',
] as const;
export type AgentCommand = (typeof AGENT_COMMANDS)[number];

/** The agent heartbeats every 30 s; three missed beats means offline. */
export const AGENT_OFFLINE_AFTER_MS = 95_000;
const ENROLLMENT_TTL_MS = 48 * 60 * 60 * 1000;
/** Tokens older than this are rotated by the agent on its next heartbeat. */
const TOKEN_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_PUNCHES_PER_BATCH = 1000;

const TOKEN_PREFIX = 'bsa1';
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no I, L, O, 0, 1

// ─── Small helpers ─────────────────────────────────────────────────────────

export function sha256(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function newId(prefix: string): string {
  return `${prefix}-${crypto.randomBytes(8).toString('hex')}`;
}

function toDate(value: unknown): Date | null {
  if (value === null || value === undefined || value === '') return null;
  const d = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(d.getTime()) ? null : d;
}

function iso(value: unknown): string | null {
  const d = toDate(value);
  return d ? d.toISOString() : null;
}

function clip(value: unknown, max: number): string | null {
  if (value === null || value === undefined) return null;
  const s = String(value);
  return s.length > max ? s.slice(0, max) : s;
}

function int(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

function isDuplicateError(err: any): boolean {
  return err?.code === 'ER_DUP_ENTRY' || /UNIQUE constraint failed/i.test(String(err?.message || ''));
}

function parseJson<T = any>(raw: unknown): T | null {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'object') return raw as T;
  try {
    return JSON.parse(String(raw)) as T;
  } catch {
    return null;
  }
}

function placeholders(n: number): string {
  return Array.from({ length: n }, () => '?').join(', ');
}

/** Constant-time comparison of two hex digests. */
function digestEquals(a: string | null | undefined, b: string): boolean {
  if (!a || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

export function generateEnrollmentCode(): string {
  const bytes = crypto.randomBytes(16);
  let out = '';
  for (let i = 0; i < 16; i++) out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return `${out.slice(0, 4)}-${out.slice(4, 8)}-${out.slice(8, 12)}-${out.slice(12, 16)}`;
}

export function normalizeEnrollmentCode(code: unknown): string {
  return String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function newTokenSecret(): string {
  return crypto.randomBytes(32).toString('base64url');
}

export function formatAgentToken(agentId: string, secret: string): string {
  return `${TOKEN_PREFIX}.${agentId}.${secret}`;
}

export function parseAgentToken(token: string): { agentId: string; secret: string } | null {
  const parts = String(token || '').trim().split('.');
  if (parts.length !== 3 || parts[0] !== TOKEN_PREFIX) return null;
  if (!/^esa-[a-f0-9]{16}$/.test(parts[1]) || parts[2].length < 32) return null;
  return { agentId: parts[1], secret: parts[2] };
}

function emitAgentUpdate(agentId: string, kind: string, extra: Record<string, unknown> = {}): void {
  try {
    socketIO.to('essl-integration').emit('essl-agent:update', { agentId, kind, at: new Date().toISOString(), ...extra });
  } catch {
    /* live updates are best effort */
  }
}

// ─── Agent rows ────────────────────────────────────────────────────────────

export interface AgentRow {
  id: string;
  name: string;
  location_code: string | null;
  status: string;
  [key: string]: any;
}

export async function getAgentRow(agentId: string): Promise<AgentRow | null> {
  await ensureEsslAgentSchema();
  const [rows]: any = await pool.query('SELECT * FROM essl_sync_agent WHERE id = ? LIMIT 1', [agentId]);
  return rows?.[0] || null;
}

/**
 * The admin-facing view of an agent. Secrets (hashes) never leave this
 * function; the SQL Server is shown only as the masked label the agent
 * reported (host\instance / database), never with credentials.
 */
export function presentAgent(row: AgentRow, now = Date.now()) {
  const lastBeat = toDate(row.last_heartbeat_at);
  const online = Boolean(lastBeat && now - lastBeat.getTime() < AGENT_OFFLINE_AFTER_MS);
  let connection: 'NOT_INSTALLED' | 'ONLINE' | 'OFFLINE' | 'REVOKED';
  if (row.status === 'REVOKED') connection = 'REVOKED';
  else if (row.status !== 'ACTIVE') connection = 'NOT_INSTALLED';
  else connection = online ? 'ONLINE' : 'OFFLINE';

  const schema = parseJson<any>(row.schema_json);
  return {
    id: row.id,
    name: row.name,
    locationCode: row.location_code,
    status: row.status,
    connection,
    serviceState: online ? row.service_state || 'RUNNING' : connection === 'OFFLINE' ? 'UNREACHABLE' : null,
    paused: Boolean(Number(row.desired_paused || 0)),
    hostname: row.hostname || null,
    osInfo: row.os_info || null,
    agentVersion: row.agent_version || null,
    sql: {
      status: online ? row.sql_status || 'UNKNOWN' : 'UNKNOWN',
      reportedStatus: row.sql_status || 'UNKNOWN',
      lastError: row.sql_last_error || null,
      serverLabel: row.sql_server_label || null,
      authMode: row.sql_auth_mode || null,
    },
    apiLastError: row.api_last_error || null,
    syncIntervalSeconds: int(row.sync_interval_seconds, 10),
    lastHeartbeatAt: iso(row.last_heartbeat_at),
    lastSyncAt: iso(row.last_sync_at),
    lastSuccessAt: iso(row.last_success_at),
    lastPunchAt: iso(row.last_punch_at),
    startedAt: iso(row.started_at),
    queueDepth: int(row.queue_depth),
    deadLetterCount: int(row.dead_letter_count),
    totals: {
      uploaded: int(row.total_uploaded),
      inserted: int(row.total_inserted),
      duplicates: int(row.total_duplicates),
      unmapped: int(row.total_unmapped),
      failed: int(row.total_failed),
    },
    checkpoint: parseJson(row.checkpoint_json),
    schema: schema
      ? {
          product: schema.product || null,
          logTableMode: schema.logTableMode || null,
          logTables: Array.isArray(schema.logTables) ? schema.logTables.slice(-24) : [],
          columns: schema.columns || null,
          employeesTable: schema.employeesTable || null,
          devicesTable: schema.devicesTable || null,
          discoveredAt: schema.discoveredAt || null,
        }
      : null,
    diagnosticsAt: iso(row.diagnostics_at),
    tokenIssuedAt: iso(row.token_issued_at),
    tokenHint: row.token_hint || null,
    enrollmentPending: Boolean(row.enrollment_code_hash),
    enrollmentExpiresAt: iso(row.enrollment_expires_at),
    lastIp: row.last_ip || null,
    createdBy: row.created_by_name || null,
    createdAt: iso(row.created_at),
    revokedAt: iso(row.revoked_at),
  };
}

export async function listAgents() {
  await ensureEsslAgentSchema();
  const [rows]: any = await pool.query('SELECT * FROM essl_sync_agent ORDER BY created_at DESC');
  const now = Date.now();
  return (rows || []).map((r: AgentRow) => presentAgent(r, now));
}

export async function createAgent(input: {
  name: string;
  locationCode: string;
  syncIntervalSeconds?: number;
  userId: string;
  userName?: string | null;
}): Promise<{ agent: ReturnType<typeof presentAgent>; enrollmentCode: string }> {
  await ensureEsslAgentSchema();
  const name = String(input.name || '').trim();
  const locationCode = String(input.locationCode || '').toUpperCase().trim();
  if (!name || name.length > 120) throw new HttpError(400, 'A name of up to 120 characters is required.');
  if (!(ESSL_LOCATIONS as readonly string[]).includes(locationCode)) {
    throw new HttpError(400, `Location must be one of ${ESSL_LOCATIONS.join(', ')}.`);
  }
  const interval = clampInterval(input.syncIntervalSeconds ?? 10);
  const id = `esa-${crypto.randomBytes(8).toString('hex')}`;
  const code = generateEnrollmentCode();
  const now = new Date();
  await pool.query(
    `INSERT INTO essl_sync_agent
       (id, name, location_code, status, enrollment_code_hash, enrollment_expires_at,
        sync_interval_seconds, desired_paused, queue_depth, dead_letter_count,
        total_uploaded, total_inserted, total_duplicates, total_unmapped, total_failed,
        created_by, created_by_name, created_at, updated_at)
     VALUES (?, ?, ?, 'PENDING_ENROLLMENT', ?, ?, ?, 0, 0, 0, 0, 0, 0, 0, 0, ?, ?, ?, ?)`,
    [
      id,
      name,
      locationCode,
      sha256(normalizeEnrollmentCode(code)),
      new Date(now.getTime() + ENROLLMENT_TTL_MS),
      interval,
      input.userId,
      input.userName || null,
      now,
      now,
    ]
  );
  const row = await getAgentRow(id);
  emitAgentUpdate(id, 'created');
  return { agent: presentAgent(row!), enrollmentCode: code };
}

export function clampInterval(value: unknown): number {
  const n = int(value, 10);
  return Math.min(300, Math.max(5, n));
}

/** New one-time code (e.g. reinstalling on another PC). The current token keeps working until it is used. */
export async function reissueEnrollmentCode(agentId: string): Promise<{ enrollmentCode: string; expiresAt: string }> {
  const row = await getAgentRow(agentId);
  if (!row) throw new HttpError(404, 'Sync agent not found.');
  if (row.status === 'REVOKED') throw new HttpError(409, 'This agent was revoked. Create a new agent instead.');
  const code = generateEnrollmentCode();
  const expires = new Date(Date.now() + ENROLLMENT_TTL_MS);
  await pool.query(
    'UPDATE essl_sync_agent SET enrollment_code_hash = ?, enrollment_expires_at = ?, updated_at = ? WHERE id = ?',
    [sha256(normalizeEnrollmentCode(code)), expires, new Date(), agentId]
  );
  return { enrollmentCode: code, expiresAt: expires.toISOString() };
}

export async function updateAgentSettings(agentId: string, patch: { name?: string; locationCode?: string; syncIntervalSeconds?: number }) {
  const row = await getAgentRow(agentId);
  if (!row) throw new HttpError(404, 'Sync agent not found.');
  const sets: string[] = [];
  const params: any[] = [];
  if (patch.name !== undefined) {
    const name = String(patch.name).trim();
    if (!name || name.length > 120) throw new HttpError(400, 'A name of up to 120 characters is required.');
    sets.push('name = ?');
    params.push(name);
  }
  if (patch.locationCode !== undefined) {
    const code = String(patch.locationCode).toUpperCase().trim();
    if (!(ESSL_LOCATIONS as readonly string[]).includes(code)) throw new HttpError(400, `Location must be one of ${ESSL_LOCATIONS.join(', ')}.`);
    sets.push('location_code = ?');
    params.push(code);
  }
  if (patch.syncIntervalSeconds !== undefined) {
    sets.push('sync_interval_seconds = ?');
    params.push(clampInterval(patch.syncIntervalSeconds));
  }
  if (!sets.length) return presentAgent(row);
  sets.push('updated_at = ?');
  params.push(new Date(), agentId);
  await pool.query(`UPDATE essl_sync_agent SET ${sets.join(', ')} WHERE id = ?`, params);
  emitAgentUpdate(agentId, 'settings');
  return presentAgent((await getAgentRow(agentId))!);
}

export async function revokeAgent(agentId: string): Promise<void> {
  const row = await getAgentRow(agentId);
  if (!row) throw new HttpError(404, 'Sync agent not found.');
  const now = new Date();
  await pool.query(
    `UPDATE essl_sync_agent
        SET status = 'REVOKED', token_hash = NULL, pending_token_hash = NULL,
            enrollment_code_hash = NULL, revoked_at = ?, updated_at = ?
      WHERE id = ?`,
    [now, now, agentId]
  );
  emitAgentUpdate(agentId, 'revoked');
}

export class HttpError extends Error {
  constructor(public status: number, message: string, public code?: string) {
    super(message);
  }
}

// ─── Enrollment and authentication ─────────────────────────────────────────

export async function enrollAgent(
  body: any,
  ip: string | undefined
): Promise<{ agentId: string; token: string; name: string; locationCode: string | null; syncIntervalSeconds: number }> {
  await ensureEsslAgentSchema();
  const code = normalizeEnrollmentCode(body?.enrollmentCode);
  if (code.length !== 16) throw new HttpError(400, 'Enrollment code must be 16 characters (XXXX-XXXX-XXXX-XXXX).', 'BAD_CODE');
  const [rows]: any = await pool.query('SELECT * FROM essl_sync_agent WHERE enrollment_code_hash = ? LIMIT 1', [sha256(code)]);
  const row: AgentRow | undefined = rows?.[0];
  if (!row || row.status === 'REVOKED') throw new HttpError(401, 'Enrollment code is not valid.', 'BAD_CODE');
  const expires = toDate(row.enrollment_expires_at);
  if (!expires || expires.getTime() < Date.now()) {
    throw new HttpError(401, 'Enrollment code has expired. Generate a new one in Service Management.', 'CODE_EXPIRED');
  }

  const secret = newTokenSecret();
  const now = new Date();
  // Single-use: the code hash is cleared in the same statement that issues
  // the token, and the WHERE re-checks it so two concurrent installs cannot
  // both succeed.
  const [result]: any = await pool.query(
    `UPDATE essl_sync_agent
        SET status = 'ACTIVE', enrollment_code_hash = NULL, enrollment_expires_at = NULL,
            token_hash = ?, pending_token_hash = NULL, token_hint = ?, token_issued_at = ?,
            hostname = ?, os_info = ?, agent_version = ?, sql_server_label = ?, sql_auth_mode = ?,
            last_ip = ?, updated_at = ?
      WHERE id = ? AND enrollment_code_hash = ?`,
    [
      sha256(secret),
      `…${secret.slice(-4)}`,
      now,
      clip(body?.hostname, 190),
      clip(body?.osInfo, 190),
      clip(body?.agentVersion, 60),
      clip(body?.sqlServerLabel, 190),
      clip(body?.sqlAuthMode, 60),
      clip(ip, 60),
      now,
      row.id,
      sha256(code),
    ]
  );
  if (!Number(result?.affectedRows ?? result?.changes ?? 0)) throw new HttpError(409, 'Enrollment code was already used.', 'CODE_USED');

  await recordEvents(row.id, [
    { level: 'INFO', code: 'ENROLLED', message: `Sync service enrolled from ${clip(body?.hostname, 120) || 'unknown host'}`, detail: { ip } },
  ]);
  emitAgentUpdate(row.id, 'enrolled');
  return {
    agentId: row.id,
    token: formatAgentToken(row.id, secret),
    name: row.name,
    locationCode: row.location_code,
    syncIntervalSeconds: int(row.sync_interval_seconds, 10),
  };
}

/**
 * Resolve a bearer token to its agent. A request made with the pending
 * (rotated) token promotes it and retires the old one.
 */
export async function authenticateAgent(token: string): Promise<AgentRow | null> {
  const parsed = parseAgentToken(token);
  if (!parsed) return null;
  const row = await getAgentRow(parsed.agentId);
  if (!row || row.status !== 'ACTIVE') return null;
  const digest = sha256(parsed.secret);
  if (digestEquals(row.token_hash, digest)) return row;
  if (digestEquals(row.pending_token_hash, digest)) {
    await pool.query(
      'UPDATE essl_sync_agent SET token_hash = ?, pending_token_hash = NULL, token_hint = ?, token_issued_at = ?, updated_at = ? WHERE id = ?',
      [digest, `…${parsed.secret.slice(-4)}`, new Date(), new Date(), row.id]
    );
    await recordEvents(row.id, [{ level: 'INFO', code: 'TOKEN_ROTATED', message: 'API token rotated; the previous token is no longer accepted.' }]);
    return { ...row, token_hash: digest, pending_token_hash: null };
  }
  return null;
}

export async function rotateAgentToken(agent: AgentRow): Promise<{ token: string }> {
  const secret = newTokenSecret();
  await pool.query('UPDATE essl_sync_agent SET pending_token_hash = ?, updated_at = ? WHERE id = ?', [sha256(secret), new Date(), agent.id]);
  return { token: formatAgentToken(agent.id, secret) };
}

// ─── Heartbeat and commands ────────────────────────────────────────────────

export async function recordHeartbeat(agent: AgentRow, body: any, ip: string | undefined) {
  const now = new Date();
  const state = ['RUNNING', 'PAUSED', 'STARTING', 'STOPPING', 'ERROR', 'DEGRADED'].includes(String(body?.state))
    ? String(body.state)
    : 'RUNNING';
  const sqlStatus = ['CONNECTED', 'DISCONNECTED', 'UNKNOWN'].includes(String(body?.sql?.status)) ? String(body.sql.status) : 'UNKNOWN';
  await pool.query(
    `UPDATE essl_sync_agent SET
        last_heartbeat_at = ?, service_state = ?, sql_status = ?, sql_last_error = ?,
        sql_server_label = COALESCE(?, sql_server_label), sql_auth_mode = COALESCE(?, sql_auth_mode),
        api_last_error = ?, agent_version = COALESCE(?, agent_version), hostname = COALESCE(?, hostname),
        os_info = COALESCE(?, os_info), queue_depth = ?, dead_letter_count = ?,
        checkpoint_json = COALESCE(?, checkpoint_json), last_sync_at = COALESCE(?, last_sync_at),
        started_at = COALESCE(?, started_at), last_ip = ?, updated_at = ?
      WHERE id = ?`,
    [
      now,
      state,
      sqlStatus,
      clip(body?.sql?.lastError, 2000),
      clip(body?.sql?.serverLabel, 190),
      clip(body?.sql?.authMode, 60),
      clip(body?.apiLastError, 2000),
      clip(body?.agentVersion, 60),
      clip(body?.hostname, 190),
      clip(body?.osInfo, 190),
      Math.max(0, int(body?.queueDepth)),
      Math.max(0, int(body?.deadLetterCount)),
      body?.checkpoint ? clip(JSON.stringify(body.checkpoint), 200_000) : null,
      toDate(body?.lastCycleAt),
      toDate(body?.startedAt),
      clip(ip, 60),
      now,
      agent.id,
    ]
  );

  // Deliver pending commands (oldest first) and expire stale ones.
  const [cmdRows]: any = await pool.query(
    `SELECT id, command, payload_json, requested_at FROM essl_sync_command
      WHERE agent_id = ? AND status = 'PENDING' ORDER BY requested_at ASC LIMIT 10`,
    [agent.id]
  );
  const commands: Array<{ id: string; command: string; payload: any }> = [];
  for (const c of cmdRows || []) {
    const requested = toDate(c.requested_at);
    if (requested && Date.now() - requested.getTime() > 24 * 60 * 60 * 1000) {
      await pool.query(`UPDATE essl_sync_command SET status = 'EXPIRED', completed_at = ? WHERE id = ?`, [now, c.id]);
      continue;
    }
    await pool.query(`UPDATE essl_sync_command SET status = 'DELIVERED', delivered_at = ? WHERE id = ?`, [now, c.id]);
    commands.push({ id: c.id, command: c.command, payload: parseJson(c.payload_json) || {} });
  }

  const issued = toDate(agent.token_issued_at);
  const rotateToken = !agent.pending_token_hash && (!issued || Date.now() - issued.getTime() > TOKEN_MAX_AGE_MS);

  emitAgentUpdate(agent.id, 'heartbeat', { state, sqlStatus, queueDepth: int(body?.queueDepth) });
  return {
    serverTime: now.toISOString(),
    agentId: agent.id,
    name: agent.name,
    locationCode: agent.location_code,
    desired: {
      paused: Boolean(Number(agent.desired_paused || 0)),
      syncIntervalSeconds: int(agent.sync_interval_seconds, 10),
    },
    commands,
    rotateToken,
    latestVersion: latestAgentVersion(),
  };
}

export async function queueCommand(
  agentId: string,
  command: string,
  payload: any,
  user: { id: string; name?: string | null }
) {
  const row = await getAgentRow(agentId);
  if (!row) throw new HttpError(404, 'Sync agent not found.');
  if (row.status !== 'ACTIVE') throw new HttpError(409, 'The sync service has not been installed for this agent yet.');
  if (!(AGENT_COMMANDS as readonly string[]).includes(command)) throw new HttpError(400, `Unknown command ${command}.`);

  let cleanPayload: Record<string, unknown> = {};
  if (command === 'RESYNC') {
    const from = String(payload?.from || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || Number.isNaN(new Date(`${from}T00:00:00Z`).getTime())) {
      throw new HttpError(400, 'RESYNC needs a start date (YYYY-MM-DD).');
    }
    const ageDays = (Date.now() - new Date(`${from}T00:00:00Z`).getTime()) / 86_400_000;
    if (ageDays < 0 || ageDays > 730) throw new HttpError(400, 'RESYNC start date must be within the last two years.');
    cleanPayload = { from };
  }

  const now = new Date();
  if (command === 'PAUSE' || command === 'RESUME') {
    // Persist the desired state so it survives an agent restart.
    await pool.query('UPDATE essl_sync_agent SET desired_paused = ?, updated_at = ? WHERE id = ?', [command === 'PAUSE' ? 1 : 0, now, agentId]);
    // Supersede any undelivered opposite command.
    await pool.query(
      `UPDATE essl_sync_command SET status = 'SUPERSEDED', completed_at = ? WHERE agent_id = ? AND status = 'PENDING' AND command IN ('PAUSE','RESUME')`,
      [now, agentId]
    );
  }
  const id = newId('esc');
  await pool.query(
    `INSERT INTO essl_sync_command (id, agent_id, command, payload_json, status, requested_by, requested_by_name, requested_at)
     VALUES (?, ?, ?, ?, 'PENDING', ?, ?, ?)`,
    [id, agentId, command, JSON.stringify(cleanPayload), user.id, user.name || null, now]
  );
  emitAgentUpdate(agentId, 'command', { command });
  return { id, command, status: 'PENDING', requestedAt: now.toISOString() };
}

export async function acknowledgeCommand(agent: AgentRow, commandId: string, body: any): Promise<void> {
  const status = body?.status === 'FAILED' ? 'FAILED' : 'DONE';
  const [result]: any = await pool.query(
    `UPDATE essl_sync_command SET status = ?, completed_at = ?, result_message = ? WHERE id = ? AND agent_id = ?`,
    [status, new Date(), clip(body?.message, 2000), commandId, agent.id]
  );
  if (!Number(result?.affectedRows ?? result?.changes ?? 0)) throw new HttpError(404, 'Command not found for this agent.');
  emitAgentUpdate(agent.id, 'command-ack', { commandId, status });
}

export async function listCommands(agentId: string, limit = 50) {
  const [rows]: any = await pool.query(
    `SELECT * FROM essl_sync_command WHERE agent_id = ? ORDER BY requested_at DESC LIMIT ?`,
    [agentId, Math.min(200, Math.max(1, limit))]
  );
  return (rows || []).map((r: any) => ({
    id: r.id,
    command: r.command,
    payload: parseJson(r.payload_json) || {},
    status: r.status,
    requestedBy: r.requested_by_name || null,
    requestedAt: iso(r.requested_at),
    deliveredAt: iso(r.delivered_at),
    completedAt: iso(r.completed_at),
    resultMessage: r.result_message || null,
  }));
}

// ─── Punch ingestion ───────────────────────────────────────────────────────

export interface AgentPunchRecord {
  /** Stable source transaction id, e.g. "DeviceLogs_12_2026#48211". */
  sourceKey: string;
  userId: string;
  /** Device wall time as stored by eSSL: "YYYY-MM-DD HH:mm:ss". */
  logTime: string;
  deviceSerial?: string | null;
  deviceKey?: string | null;
  direction?: string | number | null;
  verifyCode?: string | number | null;
  workCode?: string | number | null;
}

export interface AgentPunchOutcome {
  sourceKey: string;
  status: 'INSERTED' | 'DUPLICATE' | 'UNMAPPED' | 'AMBIGUOUS' | 'REJECTED' | 'FAILED';
  /** True when the agent should keep the record and try again later. */
  retryable: boolean;
  reason?: string;
}

const PERMANENT_REJECTIONS = /^(FUTURE_DATED|IMPOSSIBLE_DATE|UNPARSEABLE|INVALID_RECORD)/;

function validateRecord(r: any): string | null {
  if (!r || typeof r !== 'object') return 'INVALID_RECORD: not an object';
  if (!r.sourceKey || String(r.sourceKey).length > 180) return 'INVALID_RECORD: sourceKey missing or longer than 180 characters';
  if (r.userId === undefined || r.userId === null || String(r.userId).trim() === '' || String(r.userId).length > 64) {
    return 'INVALID_RECORD: userId missing or longer than 64 characters';
  }
  if (!/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?$/.test(String(r.logTime || ''))) {
    return 'INVALID_RECORD: logTime must be "YYYY-MM-DD HH:mm:ss" device wall time';
  }
  return null;
}

/** Make sure every terminal serial in a batch is in the HRMS device registry, under the agent's location. */
async function ensureDevicesForSerials(agent: AgentRow, serials: string[]): Promise<void> {
  const location = agent.location_code || 'BEL';
  for (const serial of serials) {
    if (!serial) continue;
    const existing = await getDeviceConfig(serial);
    if (existing) continue;
    try {
      await registerDeviceConfig({
        serialNumber: serial,
        name: `eSSL ${location} ${serial}`.slice(0, 120),
        ipAddress: '0.0.0.0',
        locationCode: location,
        protocol: 'HTTP_CONNECTOR',
        model: 'eSSL terminal (via eTimeTrackLite SQL)',
        firmwareVersion: 'Reported by eSSL database',
      });
    } catch (err: any) {
      if (!isDuplicateError(err)) throw err;
    }
  }
}

export async function ingestAgentPunches(
  agent: AgentRow,
  records: any[],
  batchId: string | null
): Promise<{ results: AgentPunchOutcome[]; summary: Record<string, number> }> {
  const results: AgentPunchOutcome[] = new Array(records.length);
  const summary = { received: records.length, inserted: 0, duplicates: 0, unmapped: 0, ambiguous: 0, rejected: 0, failed: 0 };

  // 1. Validate and look up receipts for transaction ids already accepted.
  const valid: Array<{ index: number; rec: AgentPunchRecord; receiptId: string }> = [];
  for (let i = 0; i < records.length; i++) {
    const problem = validateRecord(records[i]);
    if (problem) {
      results[i] = { sourceKey: String(records[i]?.sourceKey ?? `#${i}`), status: 'REJECTED', retryable: false, reason: problem };
      summary.rejected++;
      continue;
    }
    const rec = records[i] as AgentPunchRecord;
    valid.push({ index: i, rec, receiptId: sha256(`${agent.id}|${rec.sourceKey}`) });
  }

  const known = new Map<string, string>();
  for (let i = 0; i < valid.length; i += 200) {
    const slice = valid.slice(i, i + 200);
    const [rows]: any = await pool.query(
      `SELECT id, outcome FROM essl_sync_receipt WHERE id IN (${placeholders(slice.length)})`,
      slice.map((v) => v.receiptId)
    );
    for (const r of rows || []) known.set(r.id, r.outcome);
  }

  const fresh = valid.filter((v) => {
    if (!known.has(v.receiptId)) return true;
    results[v.index] = { sourceKey: v.rec.sourceKey, status: 'DUPLICATE', retryable: false, reason: `Already received (${known.get(v.receiptId)})` };
    summary.duplicates++;
    return false;
  });

  // 2. Register unseen terminals so punches carry the right location and timezone.
  const fallbackSerial = `ESSL-${agent.location_code || 'HQ'}-${agent.id.slice(-6).toUpperCase()}`;
  const serialOf = (r: AgentPunchRecord) =>
    String(r.deviceSerial || '').trim() || (r.deviceKey ? `ESSL-${agent.location_code || 'HQ'}-DEV${String(r.deviceKey).trim()}` : fallbackSerial);
  await ensureDevicesForSerials(agent, [...new Set(fresh.map((v) => serialOf(v.rec)))]);

  // 3. Canonical ingestion. One detail per input, in order.
  const inputs: IngestPunchInput[] = fresh.map(({ rec }) => {
    const verify = rec.verifyCode === null || rec.verifyCode === undefined || rec.verifyCode === '' ? null : rec.verifyCode;
    return {
      serialNumber: serialOf(rec),
      enrollmentNumber: String(rec.userId).trim(),
      punchTime: String(rec.logTime).replace('T', ' ').slice(0, 19),
      punchState: normalizeEsslSqlPunchState(rec.direction),
      verifyMode: verify !== null && /^\d+$/.test(String(verify)) ? Number(verify) : null,
      workCode: rec.workCode === null || rec.workCode === undefined || rec.workCode === '' ? null : String(rec.workCode),
      source: 'CONNECTOR',
    };
  });

  let newestPunch: Date | null = null;
  if (inputs.length) {
    const ingest = await ingestPunches(inputs);
    if (ingest.details.length !== inputs.length) {
      // Should not happen; refuse to guess which record failed.
      throw new HttpError(500, 'Ingestion returned an inconsistent result; the batch will be retried.');
    }
    newestPunch = ingest.newestPunchUtc || null;
    const now = new Date();
    for (let k = 0; k < fresh.length; k++) {
      const { index, rec, receiptId } = fresh[k];
      const d = ingest.details[k];
      let outcome: AgentPunchOutcome;
      switch (d.status) {
        case 'PROCESSED':
          outcome = { sourceKey: rec.sourceKey, status: 'INSERTED', retryable: false };
          summary.inserted++;
          break;
        case 'DUPLICATE':
          outcome = { sourceKey: rec.sourceKey, status: 'DUPLICATE', retryable: false, reason: d.reason };
          summary.duplicates++;
          break;
        case 'UNMAPPED':
          outcome = { sourceKey: rec.sourceKey, status: 'UNMAPPED', retryable: false, reason: 'Stored and held in the Unmapped Employees queue' };
          summary.unmapped++;
          break;
        case 'AMBIGUOUS':
          outcome = { sourceKey: rec.sourceKey, status: 'AMBIGUOUS', retryable: false, reason: 'Stored; biometric id matches more than one employee' };
          summary.ambiguous++;
          break;
        default: {
          const reason = d.reason || 'Rejected';
          const permanent = PERMANENT_REJECTIONS.test(reason);
          outcome = { sourceKey: rec.sourceKey, status: permanent ? 'REJECTED' : 'FAILED', retryable: !permanent, reason };
          if (permanent) summary.rejected++;
          else summary.failed++;
        }
      }
      results[index] = outcome;
      // Retryable failures get no receipt, so the retry is processed for real.
      if (!outcome.retryable) {
        try {
          await pool.query(
            'INSERT INTO essl_sync_receipt (id, agent_id, source_key, raw_punch_id, outcome, received_at) VALUES (?, ?, ?, ?, ?, ?)',
            [receiptId, agent.id, clip(rec.sourceKey, 190), d.rawId || null, outcome.status, now]
          );
        } catch (err: any) {
          if (!isDuplicateError(err)) throw err;
        }
      }
    }
  }

  const now = new Date();
  const anyStored = summary.inserted + summary.duplicates + summary.unmapped + summary.ambiguous > 0;
  await pool.query(
    `UPDATE essl_sync_agent SET
        total_uploaded = total_uploaded + ?, total_inserted = total_inserted + ?,
        total_duplicates = total_duplicates + ?, total_unmapped = total_unmapped + ?,
        total_failed = total_failed + ?, last_success_at = ?,
        last_punch_at = CASE WHEN ? IS NOT NULL AND (last_punch_at IS NULL OR last_punch_at < ?) THEN ? ELSE last_punch_at END,
        updated_at = ?
      WHERE id = ?`,
    [
      records.length,
      summary.inserted,
      summary.duplicates,
      summary.unmapped + summary.ambiguous,
      summary.rejected + summary.failed,
      anyStored || summary.failed === 0 ? now : toDate(agent.last_success_at),
      newestPunch,
      newestPunch,
      newestPunch,
      now,
      agent.id,
    ]
  );

  emitAgentUpdate(agent.id, 'punches', { batchId, ...summary });
  try {
    socketIO.emit('essl:sync', { connectionId: agent.id, source: 'agent', ...summary, syncedAt: now.toISOString() });
  } catch {
    /* best effort */
  }
  return { results, summary };
}

// ─── Sync runs, events, diagnostics, schema ────────────────────────────────

export async function recordRuns(agent: AgentRow, runs: any[]): Promise<number> {
  let saved = 0;
  for (const r of runs.slice(0, 100)) {
    const runRef = clip(r?.runRef, 64);
    if (!runRef) continue;
    const status = ['SUCCESS', 'PARTIAL', 'FAILED', 'RETRYING'].includes(String(r?.status)) ? String(r.status) : 'SUCCESS';
    const values = [
      clip(r?.trigger || 'POLL', 60),
      toDate(r?.startedAt),
      toDate(r?.completedAt),
      clip(Array.isArray(r?.sourceTables) ? r.sourceTables.join(', ') : r?.sourceTables, 500),
      Math.max(0, int(r?.fetched)),
      Math.max(0, int(r?.queued)),
      Math.max(0, int(r?.uploaded)),
      Math.max(0, int(r?.inserted)),
      Math.max(0, int(r?.duplicates)),
      Math.max(0, int(r?.unmapped)),
      Math.max(0, int(r?.failed)),
      Math.max(0, int(r?.retries)),
      status,
      clip(r?.errorMessage, 4000),
      r?.retryHistory ? clip(JSON.stringify(r.retryHistory), 8000) : null,
    ];
    const [upd]: any = await pool.query(
      `UPDATE essl_sync_run SET trigger_type = ?, started_at = ?, completed_at = ?, source_tables = ?, fetched = ?,
          queued = ?, uploaded = ?, inserted = ?, duplicates = ?, unmapped = ?, failed = ?, retries = ?, status = ?,
          error_message = ?, retry_history = ?
        WHERE agent_id = ? AND run_ref = ?`,
      [...values, agent.id, runRef]
    );
    if (!Number(upd?.affectedRows ?? upd?.changes ?? 0)) {
      try {
        await pool.query(
          `INSERT INTO essl_sync_run (trigger_type, started_at, completed_at, source_tables, fetched, queued, uploaded,
              inserted, duplicates, unmapped, failed, retries, status, error_message, retry_history, id, agent_id, run_ref, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [...values, newId('esr'), agent.id, runRef, new Date()]
        );
      } catch (err: any) {
        if (!isDuplicateError(err)) throw err;
      }
    }
    saved++;
  }
  if (saved) emitAgentUpdate(agent.id, 'runs', { count: saved });
  return saved;
}

export async function recordEvents(agentId: string, events: any[]): Promise<number> {
  await ensureEsslAgentSchema();
  let saved = 0;
  const now = new Date();
  for (const e of events.slice(0, 100)) {
    const level = ['INFO', 'WARN', 'ERROR'].includes(String(e?.level)) ? String(e.level) : 'ERROR';
    await pool.query(
      `INSERT INTO essl_sync_event (id, agent_id, level, code, message, detail_json, occurred_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        newId('ese'),
        agentId,
        level,
        clip(e?.code, 60),
        clip(e?.message, 4000),
        e?.detail ? clip(JSON.stringify(e.detail), 20_000) : null,
        toDate(e?.at) || now,
        now,
      ]
    );
    saved++;
  }
  if (saved) emitAgentUpdate(agentId, 'events', { count: saved });
  return saved;
}

export async function saveDiagnostics(agent: AgentRow, snapshot: any): Promise<void> {
  const json = JSON.stringify(snapshot ?? {});
  if (json.length > 500_000) throw new HttpError(413, 'Diagnostics snapshot is larger than 500 KB.');
  await pool.query('UPDATE essl_sync_agent SET diagnostics_json = ?, diagnostics_at = ?, updated_at = ? WHERE id = ?', [json, new Date(), new Date(), agent.id]);
  emitAgentUpdate(agent.id, 'diagnostics');
}

export async function getDiagnostics(agentId: string) {
  const row = await getAgentRow(agentId);
  if (!row) throw new HttpError(404, 'Sync agent not found.');
  return { at: iso(row.diagnostics_at), snapshot: parseJson(row.diagnostics_json) };
}

export async function saveSchema(agent: AgentRow, schema: any): Promise<void> {
  const json = JSON.stringify(schema ?? {});
  if (json.length > 200_000) throw new HttpError(413, 'Schema description is larger than 200 KB.');
  await pool.query('UPDATE essl_sync_agent SET schema_json = ?, updated_at = ? WHERE id = ?', [json, new Date(), agent.id]);
  emitAgentUpdate(agent.id, 'schema');
}

// ─── Master data from the eSSL database ────────────────────────────────────

export async function resolveBiometricId(biometricId: string) {
  const identity = normalizeDeviceUserId(biometricId);
  if (!identity.normalized) {
    return { normalized: identity.normalized, status: 'UNMAPPED' as const, employeeId: null, rule: 'NONE', candidates: 0 };
  }
  const exact = await findExactCandidates(identity.normalized);
  let resolution = resolveEmployeeIdentity(identity.normalized, exact, []);
  if (resolution.status === 'UNMAPPED') {
    const suffix = await findSuffixCandidates(identity.lastSix);
    resolution = resolveEmployeeIdentity(identity.normalized, exact, suffix);
  }
  return {
    normalized: identity.normalized,
    status: resolution.status,
    employeeId: resolution.employeeId,
    rule: resolution.rule,
    candidates: new Set(resolution.candidates.map((c) => c.employeeId)).size,
  };
}

async function upsertSourceEmployee(agentId: string, e: any, now: Date) {
  const biometricId = String(e?.biometricId ?? '').trim();
  if (!biometricId || biometricId.length > 64) return false;
  const res = await resolveBiometricId(biometricId);
  const id = sha256(`${agentId}|${biometricId}`);
  const values = [
    res.normalized,
    clip(e?.name, 190),
    clip(e?.code, 64),
    clip(e?.department, 190),
    clip(e?.status, 64),
    res.employeeId,
    res.status,
    res.rule,
    res.candidates,
    now,
    now,
  ];
  const [upd]: any = await pool.query(
    `UPDATE essl_source_employee SET normalized_id = ?, source_name = ?, source_code = ?, source_department = ?,
        source_status = ?, employee_id = ?, match_status = ?, match_rule = ?, candidate_count = ?, last_seen_at = ?, updated_at = ?
      WHERE id = ?`,
    [...values, id]
  );
  if (!Number(upd?.affectedRows ?? upd?.changes ?? 0)) {
    try {
      await pool.query(
        `INSERT INTO essl_source_employee (normalized_id, source_name, source_code, source_department, source_status,
            employee_id, match_status, match_rule, candidate_count, last_seen_at, updated_at, id, agent_id, biometric_id, first_seen_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [...values, id, agentId, biometricId, now]
      );
    } catch (err: any) {
      if (!isDuplicateError(err)) throw err;
    }
  }
  return true;
}

export async function saveSourceEmployees(agent: AgentRow, employees: any[]): Promise<{ saved: number; mapped: number; unmapped: number }> {
  const now = new Date();
  let saved = 0;
  for (const e of employees.slice(0, 5000)) {
    if (await upsertSourceEmployee(agent.id, e, now)) saved++;
  }
  const [rows]: any = await pool.query(
    `SELECT match_status, COUNT(*) AS n FROM essl_source_employee WHERE agent_id = ? GROUP BY match_status`,
    [agent.id]
  );
  const counts: Record<string, number> = {};
  for (const r of rows || []) counts[r.match_status] = Number(r.n);
  emitAgentUpdate(agent.id, 'employees', { saved });
  return { saved, mapped: counts.MAPPED || 0, unmapped: (counts.UNMAPPED || 0) + (counts.AMBIGUOUS || 0) };
}

/** Re-resolve stored source employees, e.g. after HR maps an id or employees are imported. */
export async function refreshSourceEmployeeResolution(filter: { biometricId?: string } = {}): Promise<number> {
  await ensureEsslAgentSchema();
  const [rows]: any = filter.biometricId
    ? await pool.query('SELECT agent_id, biometric_id, source_name, source_code, source_department, source_status FROM essl_source_employee WHERE biometric_id = ?', [filter.biometricId])
    : await pool.query(`SELECT agent_id, biometric_id, source_name, source_code, source_department, source_status FROM essl_source_employee WHERE match_status <> 'MAPPED' LIMIT 5000`);
  const now = new Date();
  for (const r of rows || []) {
    await upsertSourceEmployee(r.agent_id, {
      biometricId: r.biometric_id,
      name: r.source_name,
      code: r.source_code,
      department: r.source_department,
      status: r.source_status,
    }, now);
  }
  return (rows || []).length;
}

export async function saveSourceDevices(agent: AgentRow, devices: any[]): Promise<number> {
  const now = new Date();
  let saved = 0;
  for (const d of devices.slice(0, 500)) {
    const sourceDeviceId = clip(String(d?.sourceDeviceId ?? '').trim(), 64);
    if (!sourceDeviceId) continue;
    const serial = clip(String(d?.serialNumber ?? '').trim(), 64) || `ESSL-${agent.location_code || 'HQ'}-DEV${sourceDeviceId}`;
    const lastPing = toDate(d?.lastPingAt);
    const lastLog = toDate(d?.lastLogAt);

    await ensureDevicesForSerials(agent, [serial]);
    const device = await getDeviceConfig(serial);
    if (device) {
      // Only connector-fed terminals take their name/IP from the eSSL
      // database; a terminal that is also registered for ADMS or LAN polling
      // keeps its own configuration.
      if (device.protocol === 'HTTP_CONNECTOR') {
        await pool.query(
          `UPDATE biometric_devices SET name = ?, ipAddress = ?, heartbeatTimeoutSeconds = ?, updatedAt = ? WHERE id = ?`,
          [clip(d?.name, 120) || device.name, clip(d?.ipAddress, 45) || device.ipAddress, 900, now, device.id]
        );
      }
      // eTimeTrackLite records when it last reached the terminal; that is
      // the honest "last seen" for a terminal the HRMS never talks to.
      if (lastPing) {
        await pool.query(
          `UPDATE biometric_devices SET lastSeenAt = ?, lastHeartbeatAt = ? WHERE id = ? AND (lastSeenAt IS NULL OR lastSeenAt < ?)`,
          [lastPing, lastPing, device.id, lastPing]
        );
      }
    }

    const id = sha256(`${agent.id}|${sourceDeviceId}`);
    const values = [serial, clip(d?.name, 190), clip(d?.ipAddress, 64), clip(d?.location, 190), clip(d?.status, 64), lastPing, lastLog, device?.id || null, now];
    const [upd]: any = await pool.query(
      `UPDATE essl_source_device SET serial_number = ?, name = ?, ip_address = ?, source_location = ?, source_status = ?,
          last_ping_at = ?, last_log_at = ?, hrms_device_id = ?, updated_at = ? WHERE id = ?`,
      [...values, id]
    );
    if (!Number(upd?.affectedRows ?? upd?.changes ?? 0)) {
      try {
        await pool.query(
          `INSERT INTO essl_source_device (serial_number, name, ip_address, source_location, source_status, last_ping_at,
              last_log_at, hrms_device_id, updated_at, id, agent_id, source_device_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [...values, id, agent.id, sourceDeviceId]
        );
      } catch (err: any) {
        if (!isDuplicateError(err)) throw err;
      }
    }
    saved++;
  }
  if (saved) emitAgentUpdate(agent.id, 'devices', { saved });
  return saved;
}

