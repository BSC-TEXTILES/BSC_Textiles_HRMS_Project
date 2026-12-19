/**
 * ESSL Microsoft SQL Server Integration & Synchronization Service
 *
 * Connects securely (read-only) to an existing ESSL eTimeTrackLite / SmartOffice /
 * BioTime Microsoft SQL Server database, inspects its actual schema without assuming
 * table/column names, and incrementally pulls attendance punches into the canonical
 * HRMS `ingestRawPunches` pipeline.
 */

import crypto from 'node:crypto';
import sql from 'mssql';
import { pool } from '../nativeDb.js';
import { ingestPunches, IngestPunchInput } from './biometric/ingest.js';
import { formatWallString, instantToWallParts, toSafePunchInstant } from './biometric/timeCodec.js';
import { socketIO } from '../socket.js';

export interface EsslTableMapping {
  attendanceTable?: string;
  monthlyTablePattern?: string; // e.g. "DeviceLogs_{M}_{YYYY}" or "DeviceLogs_{MM}_{YYYY}"
  idColumn?: string;
  employeeCodeColumn: string;
  punchTimeColumn: string;
  deviceSerialColumn?: string;
  verifyModeColumn?: string;
  punchStateColumn?: string;
  employeesTable?: string;
  empCodeColumn?: string;
  empNameColumn?: string;
  devicesTable?: string;
  deviceSerialMasterColumn?: string;
  deviceNameMasterColumn?: string;
  deviceIpMasterColumn?: string;
  defaultSerialNumber?: string;
}

export interface EsslSqlConnectionRecord {
  id: string;
  name: string;
  host: string;
  port: number;
  databaseName: string;
  username: string;
  encryptConnection: boolean;
  trustServerCertificate: boolean;
  readOnlyMode: boolean;
  locationCode: string | null;
  syncIntervalSeconds: number;
  autoSyncEnabled: boolean;
  tableMapping: EsslTableMapping | null;
  lastWatermarkTime: string | null;
  lastWatermarkId: string | null;
  lastTestStatus: 'UNTESTED' | 'CONNECTED' | 'FAILED';
  lastTestAt: string | null;
  lastTestMessage: string | null;
  lastSyncAt: string | null;
  lastSyncStatus: 'IDLE' | 'SUCCESS' | 'PARTIAL' | 'FAILED';
  lastSyncError: string | null;
  isActive: boolean;
  hasPassword: boolean;
  createdAt: string;
  updatedAt: string;
}

const SAFE_IDENT_RE = /^[a-zA-Z0-9_.\[\]]+$/;

export function sanitizeSqlIdentifier(name: string, label: string): string {
  const trimmed = String(name || '').trim();
  if (!trimmed || !SAFE_IDENT_RE.test(trimmed)) {
    throw new Error(`Invalid SQL identifier for ${label}: "${trimmed}"`);
  }
  return trimmed
    .split('.')
    .map((part) => {
      const clean = part.replace(/^\[|\]$/g, '');
      return `[${clean}]`;
    })
    .join('.');
}

function getEncryptionKey(): Buffer {
  const rawSecret =
    process.env.ESSL_SQL_ENCRYPTION_KEY ||
    process.env.JWT_SECRET ||
    process.env.NEXTAUTH_SECRET ||
    'bsc-textiles-hrms-essl-sql-default-key';
  return crypto.createHash('sha256').update(rawSecret).digest();
}

export function encryptSqlPassword(plainText: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getEncryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(plainText, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function decryptSqlPassword(payload: string): string {
  if (!payload || !payload.includes(':')) return payload || '';
  const parts = payload.split(':');
  if (parts.length !== 3) return '';
  const [ivHex, tagHex, dataHex] = parts;
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    getEncryptionKey(),
    Buffer.from(ivHex, 'hex')
  );
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataHex, 'hex')),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}

function safeParseJson<T = any>(raw: any): T | null {
  if (!raw) return null;
  if (typeof raw === 'object') return raw as T;
  try {
    return JSON.parse(String(raw)) as T;
  } catch {
    return null;
  }
}

function mapConnectionRow(row: any): EsslSqlConnectionRecord {
  return {
    id: row.id,
    name: row.name,
    host: row.host,
    port: Number(row.port || 1433),
    databaseName: row.databaseName,
    username: row.username,
    encryptConnection: Boolean(row.encryptConnection),
    trustServerCertificate: Boolean(row.trustServerCertificate),
    readOnlyMode: Boolean(row.readOnlyMode),
    locationCode: row.locationCode || null,
    syncIntervalSeconds: Number(row.syncIntervalSeconds || 60),
    autoSyncEnabled: Boolean(row.autoSyncEnabled),
    tableMapping: safeParseJson<EsslTableMapping>(row.tableMappingJson),
    lastWatermarkTime: row.lastWatermarkTime ? new Date(row.lastWatermarkTime).toISOString() : null,
    lastWatermarkId: row.lastWatermarkId || null,
    lastTestStatus: row.lastTestStatus || 'UNTESTED',
    lastTestAt: row.lastTestAt ? new Date(row.lastTestAt).toISOString() : null,
    lastTestMessage: row.lastTestMessage || null,
    lastSyncAt: row.lastSyncAt ? new Date(row.lastSyncAt).toISOString() : null,
    lastSyncStatus: row.lastSyncStatus || 'IDLE',
    lastSyncError: row.lastSyncError || null,
    isActive: Boolean(row.isActive),
    hasPassword: Boolean(row.encryptedPassword),
    createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : new Date().toISOString(),
    updatedAt: row.updatedAt ? new Date(row.updatedAt).toISOString() : new Date().toISOString(),
  };
}

export async function ensureEsslSqlSchema(): Promise<void> {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS \`essl_sql_connections\` (
        \`id\` VARCHAR(36) NOT NULL PRIMARY KEY,
        \`name\` VARCHAR(120) NOT NULL,
        \`host\` VARCHAR(255) NOT NULL,
        \`port\` INT NOT NULL DEFAULT 1433,
        \`databaseName\` VARCHAR(120) NOT NULL,
        \`username\` VARCHAR(120) NOT NULL,
        \`encryptedPassword\` TEXT NOT NULL,
        \`encryptConnection\` TINYINT(1) NOT NULL DEFAULT 0,
        \`trustServerCertificate\` TINYINT(1) NOT NULL DEFAULT 1,
        \`readOnlyMode\` TINYINT(1) NOT NULL DEFAULT 1,
        \`locationCode\` VARCHAR(10) NULL,
        \`syncIntervalSeconds\` INT NOT NULL DEFAULT 60,
        \`autoSyncEnabled\` TINYINT(1) NOT NULL DEFAULT 1,
        \`tableMappingJson\` JSON NULL,
        \`lastWatermarkTime\` DATETIME(3) NULL,
        \`lastWatermarkId\` VARCHAR(120) NULL,
        \`lastTestStatus\` ENUM('UNTESTED','CONNECTED','FAILED') NOT NULL DEFAULT 'UNTESTED',
        \`lastTestAt\` DATETIME(3) NULL,
        \`lastTestMessage\` TEXT NULL,
        \`lastSyncAt\` DATETIME(3) NULL,
        \`lastSyncStatus\` ENUM('IDLE','SUCCESS','PARTIAL','FAILED') NOT NULL DEFAULT 'IDLE',
        \`lastSyncError\` TEXT NULL,
        \`isActive\` TINYINT(1) NOT NULL DEFAULT 1,
        \`createdBy\` VARCHAR(36) NULL,
        \`createdAt\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        \`updatedAt\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS \`essl_sql_sync_logs\` (
        \`id\` VARCHAR(36) NOT NULL PRIMARY KEY,
        \`connectionId\` VARCHAR(36) NOT NULL,
        \`triggerType\` ENUM('AUTO_POLL','MANUAL','RETRY','INITIAL_BACKFILL') NOT NULL DEFAULT 'AUTO_POLL',
        \`sourceTable\` VARCHAR(191) NULL,
        \`recordsScanned\` INT NOT NULL DEFAULT 0,
        \`recordsImported\` INT NOT NULL DEFAULT 0,
        \`recordsDuplicate\` INT NOT NULL DEFAULT 0,
        \`recordsUnmatched\` INT NOT NULL DEFAULT 0,
        \`recordsFailed\` INT NOT NULL DEFAULT 0,
        \`watermarkBefore\` VARCHAR(120) NULL,
        \`watermarkAfter\` VARCHAR(120) NULL,
        \`status\` ENUM('SUCCESS','PARTIAL','FAILED') NOT NULL DEFAULT 'SUCCESS',
        \`errorMessage\` TEXT NULL,
        \`durationMs\` INT NOT NULL DEFAULT 0,
        \`triggeredBy\` VARCHAR(36) NULL,
        \`startedAt\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        \`completedAt\` DATETIME(3) NULL
      )
    `);
  } catch (err: any) {
    console.warn('[essl-sql] Schema check warning:', err?.message || err);
  }
}

/**
 * Convert an absolute UTC instant into a Date whose UTC fields hold the wall-clock
 * digits of `timeZone` (e.g. Asia/Kolkata), because `tedious` (useUTC: true)
 * serialises Date parameters using their UTC components when querying SQL Server
 * DATETIME columns that store naive local wall time.
 */
export function instantToSqlServerWallDate(instant: Date, timeZone = 'Asia/Kolkata'): Date {
  const w = instantToWallParts(instant, timeZone);
  return new Date(Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second, w.ms));
}

/**
 * Extract naive wall-clock string ('YYYY-MM-DD HH:mm:ss') from a SQL Server DATETIME
 * value returned by `tedious` (whose UTC components represent the stored wall time).
 */
export function sqlServerValueToWallString(val: unknown): string | null {
  if (val === null || val === undefined || val === '') return null;
  if (val instanceof Date) {
    if (Number.isNaN(val.getTime())) return null;
    return formatWallString(val, 'UTC', false);
  }
  return String(val).trim() || null;
}

/**
 * Normalise eSSL SQL Server Direction / C1 values ('in', 'out', '0', '1', etc.)
 * into ZK punchState codes (0 = CHECK_IN, 1 = CHECK_OUT, etc.), or null if unknown.
 */
export function normalizeEsslSqlPunchState(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  const s = String(raw).trim().toLowerCase();
  if (!s) return null;
  if (/^\d+$/.test(s)) return Number(s);
  if (s === 'in' || s === 'i' || s === 'check_in' || s === 'checkin' || s === 'entry') return 0;
  if (s === 'out' || s === 'o' || s === 'check_out' || s === 'checkout' || s === 'exit') return 1;
  if (s === 'break_out' || s === 'breakout') return 2;
  if (s === 'break_in' || s === 'breakin') return 3;
  return null;
}

export function parseSqlServerTarget(
  rawHost: string,
  rawPort?: number | null
): { server: string; instanceName?: string; port?: number } {
  const trimmed = String(rawHost || '').trim();
  const slashIdx = trimmed.indexOf('\\');
  if (slashIdx !== -1) {
    const server = trimmed.slice(0, slashIdx).trim();
    const instanceName = trimmed.slice(slashIdx + 1).trim();
    return {
      server,
      instanceName: instanceName || undefined,
      // Omit port when using a named instance so tedious resolves the dynamic port via SQL Browser
      port: instanceName ? undefined : Number(rawPort || 1433),
    };
  }
  return {
    server: trimmed,
    port: Number(rawPort || 1433),
  };
}

async function openMssqlPool(connRow: any): Promise<sql.ConnectionPool> {
  const password = decryptSqlPassword(connRow.encryptedPassword);
  const target = parseSqlServerTarget(connRow.host, connRow.port);
  const config: sql.config = {
    server: target.server,
    ...(target.port ? { port: target.port } : {}),
    database: String(connRow.databaseName).trim(),
    user: String(connRow.username).trim(),
    password,
    connectionTimeout: 10000,
    requestTimeout: 20000,
    options: {
      encrypt: Boolean(connRow.encryptConnection),
      trustServerCertificate: Boolean(connRow.trustServerCertificate),
      ...(target.instanceName ? { instanceName: target.instanceName } : {}),
      enableArithAbort: true,
    },
    pool: {
      max: 4,
      min: 0,
      idleTimeoutMillis: 15000,
    },
  };
  const mssqlPool = new sql.ConnectionPool(config);
  await mssqlPool.connect();
  return mssqlPool;
}

export class EsslSqlServerService {
  private static activeSyncLocks = new Set<string>();
  private static pollTimer: NodeJS.Timeout | null = null;

  public static async listConnections(): Promise<EsslSqlConnectionRecord[]> {
    await ensureEsslSqlSchema();
    const [rows]: any = await pool.query(
      `SELECT * FROM essl_sql_connections ORDER BY isActive DESC, createdAt DESC`
    );
    return (rows || []).map(mapConnectionRow);
  }

  public static async getConnection(id: string): Promise<EsslSqlConnectionRecord | null> {
    const [rows]: any = await pool.query(
      `SELECT * FROM essl_sql_connections WHERE id = ? LIMIT 1`,
      [id]
    );
    if (!rows || rows.length === 0) return null;
    return mapConnectionRow(rows[0]);
  }

  public static async saveConnection(input: {
    id?: string;
    name: string;
    host: string;
    port?: number;
    databaseName: string;
    username: string;
    password?: string;
    encryptConnection?: boolean;
    trustServerCertificate?: boolean;
    readOnlyMode?: boolean;
    locationCode?: string | null;
    syncIntervalSeconds?: number;
    autoSyncEnabled?: boolean;
    tableMapping?: EsslTableMapping | null;
    isActive?: boolean;
    userId?: string;
  }): Promise<EsslSqlConnectionRecord> {
    await ensureEsslSqlSchema();
    const id = input.id || `essl_sql_${crypto.randomBytes(8).toString('hex')}`;
    const [existing]: any = await pool.query(
      `SELECT id, encryptedPassword FROM essl_sql_connections WHERE id = ? LIMIT 1`,
      [id]
    );

    const encryptedPassword =
      input.password && input.password.trim().length > 0
        ? encryptSqlPassword(input.password.trim())
        : existing?.[0]?.encryptedPassword || '';

    if (!encryptedPassword) {
      throw new Error('SQL Server password is required when creating a new connection.');
    }

    const mappingJson = input.tableMapping ? JSON.stringify(input.tableMapping) : null;

    if (existing && existing.length > 0) {
      await pool.query(
        `UPDATE essl_sql_connections SET
          name = ?, host = ?, port = ?, databaseName = ?, username = ?,
          encryptedPassword = ?, encryptConnection = ?, trustServerCertificate = ?,
          readOnlyMode = ?, locationCode = ?, syncIntervalSeconds = ?,
          autoSyncEnabled = ?, tableMappingJson = COALESCE(?, tableMappingJson),
          isActive = ?, updatedAt = NOW(3)
         WHERE id = ?`,
        [
          input.name.trim(),
          input.host.trim(),
          Number(input.port || 1433),
          input.databaseName.trim(),
          input.username.trim(),
          encryptedPassword,
          input.encryptConnection ? 1 : 0,
          input.trustServerCertificate !== false ? 1 : 0,
          input.readOnlyMode !== false ? 1 : 0,
          input.locationCode ? input.locationCode.toUpperCase().trim() : null,
          Math.max(15, Number(input.syncIntervalSeconds || 60)),
          input.autoSyncEnabled !== false ? 1 : 0,
          mappingJson,
          input.isActive !== false ? 1 : 0,
          id,
        ]
      );
    } else {
      await pool.query(
        `INSERT INTO essl_sql_connections
         (id, name, host, port, databaseName, username, encryptedPassword,
          encryptConnection, trustServerCertificate, readOnlyMode, locationCode,
          syncIntervalSeconds, autoSyncEnabled, tableMappingJson, isActive, createdBy, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(3), NOW(3))`,
        [
          id,
          input.name.trim(),
          input.host.trim(),
          Number(input.port || 1433),
          input.databaseName.trim(),
          input.username.trim(),
          encryptedPassword,
          input.encryptConnection ? 1 : 0,
          input.trustServerCertificate !== false ? 1 : 0,
          input.readOnlyMode !== false ? 1 : 0,
          input.locationCode ? input.locationCode.toUpperCase().trim() : null,
          Math.max(15, Number(input.syncIntervalSeconds || 60)),
          input.autoSyncEnabled !== false ? 1 : 0,
          mappingJson,
          input.isActive !== false ? 1 : 0,
          input.userId || null,
        ]
      );
    }

    const saved = await this.getConnection(id);
    if (!saved) throw new Error('Failed to retrieve saved SQL Server connection');
    return saved;
  }

  public static async deleteConnection(id: string): Promise<void> {
    await pool.query(`DELETE FROM essl_sql_connections WHERE id = ?`, [id]);
  }

  /**
   * Test SQL Server connectivity without exposing raw credentials.
   */
  public static async testConnection(id: string): Promise<{
    ok: boolean;
    message: string;
    serverVersion?: string;
    latencyMs: number;
  }> {
    const [rows]: any = await pool.query(
      `SELECT * FROM essl_sql_connections WHERE id = ? LIMIT 1`,
      [id]
    );
    if (!rows || rows.length === 0) {
      throw new Error('SQL Server connection profile not found.');
    }
    const connRow = rows[0];
    const start = Date.now();
    let mssqlPool: sql.ConnectionPool | null = null;
    try {
      mssqlPool = await openMssqlPool(connRow);
      const result = await mssqlPool.request().query(`SELECT @@VERSION AS serverVersion, DB_NAME() AS dbName`);
      const latencyMs = Date.now() - start;
      const versionLine = String(result.recordset?.[0]?.serverVersion || 'Microsoft SQL Server').split('\n')[0].trim();
      const message = `Connected to ${result.recordset?.[0]?.dbName || connRow.databaseName} (${versionLine}) in ${latencyMs}ms`;

      await pool.query(
        `UPDATE essl_sql_connections SET lastTestStatus = 'CONNECTED', lastTestAt = NOW(3), lastTestMessage = ? WHERE id = ?`,
        [message, id]
      );
      return { ok: true, message, serverVersion: versionLine, latencyMs };
    } catch (err: any) {
      const latencyMs = Date.now() - start;
      const message = err?.message || 'Unable to connect to SQL Server';
      await pool.query(
        `UPDATE essl_sql_connections SET lastTestStatus = 'FAILED', lastTestAt = NOW(3), lastTestMessage = ? WHERE id = ?`,
        [message, id]
      );
      return { ok: false, message, latencyMs };
    } finally {
      if (mssqlPool) {
        try { await mssqlPool.close(); } catch {}
      }
    }
  }

  /**
   * Inspect actual SQL Server tables and columns (INFORMATION_SCHEMA) and suggest
   * ESSL eTimeTrackLite / SmartOffice / BioTime mappings.
   */
  public static async inspectSchema(id: string): Promise<{
    tables: Array<{ schema: string; name: string; type: string; columns: Array<{ name: string; dataType: string }> }>;
    suggestedMapping: EsslTableMapping | null;
  }> {
    const [rows]: any = await pool.query(
      `SELECT * FROM essl_sql_connections WHERE id = ? LIMIT 1`,
      [id]
    );
    if (!rows || rows.length === 0) {
      throw new Error('SQL Server connection profile not found.');
    }
    let mssqlPool: sql.ConnectionPool | null = null;
    try {
      mssqlPool = await openMssqlPool(rows[0]);
      const tablesRes = await mssqlPool.request().query(`
        SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE
        FROM INFORMATION_SCHEMA.TABLES
        WHERE TABLE_TYPE IN ('BASE TABLE', 'VIEW')
        ORDER BY TABLE_NAME ASC
      `);
      const colsRes = await mssqlPool.request().query(`
        SELECT TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, DATA_TYPE
        FROM INFORMATION_SCHEMA.COLUMNS
        ORDER BY TABLE_NAME ASC, ORDINAL_POSITION ASC
      `);

      const colMap = new Map<string, Array<{ name: string; dataType: string }>>();
      for (const c of colsRes.recordset || []) {
        const key = `${c.TABLE_SCHEMA}.${c.TABLE_NAME}`;
        if (!colMap.has(key)) colMap.set(key, []);
        colMap.get(key)!.push({ name: c.COLUMN_NAME, dataType: c.DATA_TYPE });
      }

      const tables = (tablesRes.recordset || []).map((t: any) => ({
        schema: t.TABLE_SCHEMA,
        name: t.TABLE_NAME,
        type: t.TABLE_TYPE,
        columns: colMap.get(`${t.TABLE_SCHEMA}.${t.TABLE_NAME}`) || [],
      }));

      // Auto-detect common ESSL table & column conventions
      const suggestedMapping = this.detectEsslMapping(tables);
      return { tables, suggestedMapping };
    } finally {
      if (mssqlPool) {
        try { await mssqlPool.close(); } catch {}
      }
    }
  }

  public static detectEsslMapping(
    tables: Array<{ schema: string; name: string; columns: Array<{ name: string; dataType: string }> }>
  ): EsslTableMapping | null {
    const monthlyLogs = tables.filter((t) => /^DeviceLogs_\d{1,2}_\d{4}$/i.test(t.name));
    const genericLogs = tables.find((t) => /^(DeviceLogs|AttLogs|iclock_transaction|CheckInOut)$/i.test(t.name));
    const targetLog = monthlyLogs[monthlyLogs.length - 1] || genericLogs;
    if (!targetLog) return null;

    const cols = targetLog.columns.map((c) => c.name);
    const pick = (candidates: string[]) =>
      cols.find((c) => candidates.some((cand) => c.toLowerCase() === cand.toLowerCase()));

    const empCodeCol = pick(['UserId', 'EmployeeCode', 'EmpCode', 'PIN', 'Badgenumber', 'emp_code']) || cols[0];
    const punchTimeCol = pick(['LogDate', 'PunchTime', 'CheckTime', 'punch_time', 'AttTime']) || cols[1] || cols[0];
    const idCol = pick(['DeviceLogId', 'Id', 'LogId', 'id']);
    const serialCol = pick(['DeviceId', 'SerialNumber', 'DeviceSerial', 'SN', 'terminal_sn']);
    const verifyCol = pick(['VerifyMode', 'VerificationMode', 'verify_type', 'AttType']);
    const stateCol = pick(['Direction', 'C1', 'PunchState', 'punch_state', 'InOutMode']);

    const empTable = tables.find((t) => /^(Employees|Employee|USERINFO|personnel_employee)$/i.test(t.name));
    const devTable = tables.find((t) => /^(Devices|Device|Machines|iclock_terminal)$/i.test(t.name));

    const mapping: EsslTableMapping = {
      attendanceTable: `${targetLog.schema}.${targetLog.name}`,
      monthlyTablePattern: monthlyLogs.length > 0 ? `${targetLog.schema}.DeviceLogs_{M}_{YYYY}` : undefined,
      idColumn: idCol,
      employeeCodeColumn: empCodeCol,
      punchTimeColumn: punchTimeCol,
      deviceSerialColumn: serialCol,
      verifyModeColumn: verifyCol,
      punchStateColumn: stateCol,
    };

    if (empTable) {
      const eCols = empTable.columns.map((c) => c.name);
      mapping.employeesTable = `${empTable.schema}.${empTable.name}`;
      mapping.empCodeColumn = eCols.find((c) => /^(EmployeeCode|EmpCode|Badgenumber|emp_code|UserId)$/i.test(c));
      mapping.empNameColumn = eCols.find((c) => /^(EmployeeName|Name|FullName|first_name)$/i.test(c));
    }
    if (devTable) {
      const dCols = devTable.columns.map((c) => c.name);
      mapping.devicesTable = `${devTable.schema}.${devTable.name}`;
      mapping.deviceSerialMasterColumn = dCols.find((c) => /^(SerialNumber|DeviceSName|SN|sn|DeviceId)$/i.test(c));
      mapping.deviceNameMasterColumn = dCols.find((c) => /^(DeviceFName|DeviceName|MachineAlias|alias)$/i.test(c));
      mapping.deviceIpMasterColumn = dCols.find((c) => /^(IpAddress|IP|ip_address)$/i.test(c));
    }

    return mapping;
  }

  private static resolveTargetAttendanceTable(mapping: EsslTableMapping): string {
    if (mapping.monthlyTablePattern) {
      const now = new Date();
      // Use Asia/Kolkata calendar month/year
      const ist = new Date(now.getTime() + 330 * 60 * 1000);
      const m = ist.getUTCMonth() + 1;
      const mm = String(m).padStart(2, '0');
      const yyyy = String(ist.getUTCFullYear());
      return mapping.monthlyTablePattern
        .replace(/\{MM\}/g, mm)
        .replace(/\{M\}/g, String(m))
        .replace(/\{YYYY\}/g, yyyy);
    }
    if (!mapping.attendanceTable) {
      throw new Error('No attendance table or monthly table pattern configured in table mapping.');
    }
    return mapping.attendanceTable;
  }

  /**
   * Incrementally pull new attendance punches from SQL Server and ingest them
   * through the canonical HRMS biometric pipeline.
   */
  public static async syncConnection(
    id: string,
    triggerType: 'AUTO_POLL' | 'MANUAL' | 'RETRY' | 'INITIAL_BACKFILL' = 'MANUAL',
    triggeredBy?: string | null
  ): Promise<{
    ok: boolean;
    sourceTable: string;
    scanned: number;
    imported: number;
    duplicate: number;
    unmatched: number;
    failed: number;
    durationMs: number;
    error?: string;
  }> {
    if (this.activeSyncLocks.has(id)) {
      return {
        ok: false,
        sourceTable: '',
        scanned: 0,
        imported: 0,
        duplicate: 0,
        unmatched: 0,
        failed: 0,
        durationMs: 0,
        error: 'A synchronization job is already running for this connection.',
      };
    }

    this.activeSyncLocks.add(id);
    const start = Date.now();
    const logId = `essl_sync_${crypto.randomBytes(8).toString('hex')}`;
    let sourceTable = '';
    let mssqlPool: sql.ConnectionPool | null = null;

    try {
      const [rows]: any = await pool.query(
        `SELECT * FROM essl_sql_connections WHERE id = ? LIMIT 1`,
        [id]
      );
      if (!rows || rows.length === 0) {
        throw new Error('SQL Server connection profile not found.');
      }
      const connRow = rows[0];
      const mapping = safeParseJson<EsslTableMapping>(connRow.tableMappingJson);
      if (!mapping || !mapping.employeeCodeColumn || !mapping.punchTimeColumn) {
        throw new Error('Table & column mapping is not configured. Please inspect schema and save mapping first.');
      }

      sourceTable = this.resolveTargetAttendanceTable(mapping);
      const safeTable = sanitizeSqlIdentifier(sourceTable, 'attendanceTable');
      const safeEmpCol = sanitizeSqlIdentifier(mapping.employeeCodeColumn, 'employeeCodeColumn');
      const safeTimeCol = sanitizeSqlIdentifier(mapping.punchTimeColumn, 'punchTimeColumn');
      const safeIdCol = mapping.idColumn ? sanitizeSqlIdentifier(mapping.idColumn, 'idColumn') : null;
      const safeSerialCol = mapping.deviceSerialColumn ? sanitizeSqlIdentifier(mapping.deviceSerialColumn, 'deviceSerialColumn') : null;
      const safeVerifyCol = mapping.verifyModeColumn ? sanitizeSqlIdentifier(mapping.verifyModeColumn, 'verifyModeColumn') : null;
      const safeStateCol = mapping.punchStateColumn ? sanitizeSqlIdentifier(mapping.punchStateColumn, 'punchStateColumn') : null;

      mssqlPool = await openMssqlPool(connRow);

      // Build watermark (default: last 7 days on initial sync; otherwise 5s overlap from lastWatermarkTime)
      const prevWatermark = connRow.lastWatermarkTime ? new Date(connRow.lastWatermarkTime) : null;
      const sinceInstant = prevWatermark
        ? new Date(prevWatermark.getTime() - 5000)
        : new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
      const sinceDate = instantToSqlServerWallDate(sinceInstant, 'Asia/Kolkata');

      // Optional DeviceId -> SerialNumber lookup from eSSL Devices master table
      const deviceIdToSerial = new Map<string, string>();
      if (mapping.devicesTable && mapping.deviceSerialMasterColumn) {
        try {
          const safeDevTable = sanitizeSqlIdentifier(mapping.devicesTable, 'devicesTable');
          const safeDevSnCol = sanitizeSqlIdentifier(mapping.deviceSerialMasterColumn, 'deviceSerialMasterColumn');
          const devRes = await mssqlPool.request().query(
            `SELECT CAST(DeviceId AS VARCHAR(64)) AS devKey, ${safeDevSnCol} AS sn FROM ${safeDevTable}`
          );
          for (const d of devRes.recordset || []) {
            if (d.devKey != null && d.sn) {
              deviceIdToSerial.set(String(d.devKey).trim(), String(d.sn).trim());
            }
          }
        } catch {
          // Devices table may not have DeviceId column in non-eTimeTrackLite schemas
        }
      }

      const selectCols = [
        `${safeEmpCol} AS enrollmentNumber`,
        `${safeTimeCol} AS punchTime`,
        safeIdCol ? `${safeIdCol} AS sourceRowId` : `NULL AS sourceRowId`,
        safeSerialCol ? `${safeSerialCol} AS deviceSerial` : `NULL AS deviceSerial`,
        safeVerifyCol ? `${safeVerifyCol} AS verifyMode` : `NULL AS verifyMode`,
        safeStateCol ? `${safeStateCol} AS punchState` : `NULL AS punchState`,
      ].join(', ');

      const request = mssqlPool.request();
      request.input('sinceDate', sql.DateTime, sinceDate);

      const querySql = `
        SELECT TOP (2000) ${selectCols}
        FROM ${safeTable}
        WHERE ${safeTimeCol} >= @sinceDate
        ORDER BY ${safeTimeCol} ASC
      `;

      const result = await request.query(querySql);
      const records = result.recordset || [];

      if (records.length === 0) {
        const durationMs = Date.now() - start;
        await pool.query(
          `UPDATE essl_sql_connections SET lastSyncAt = NOW(3), lastSyncStatus = 'SUCCESS', lastSyncError = NULL WHERE id = ?`,
          [id]
        );
        await pool.query(
          `INSERT INTO essl_sql_sync_logs
           (id, connectionId, triggerType, sourceTable, recordsScanned, recordsImported, recordsDuplicate, recordsUnmatched, recordsFailed, watermarkBefore, watermarkAfter, status, durationMs, triggeredBy, startedAt, completedAt)
           VALUES (?, ?, ?, ?, 0, 0, 0, 0, 0, ?, ?, 'SUCCESS', ?, ?, NOW(3), NOW(3))`,
          [
            logId,
            id,
            triggerType,
            sourceTable,
            prevWatermark ? prevWatermark.toISOString() : null,
            prevWatermark ? prevWatermark.toISOString() : null,
            durationMs,
            triggeredBy || null,
          ]
        );
        return {
          ok: true,
          sourceTable,
          scanned: 0,
          imported: 0,
          duplicate: 0,
          unmatched: 0,
          failed: 0,
          durationMs,
        };
      }

      const defaultSerial = mapping.defaultSerialNumber || `ESSL-SQL-${connRow.locationCode || 'HQ'}`;
      let maxTime: Date | null = prevWatermark;
      let maxId: string | null = connRow.lastWatermarkId || null;

      const punches: IngestPunchInput[] = records.map((r: any) => {
        const wallStr = sqlServerValueToWallString(r.punchTime);
        const parsed = wallStr ? toSafePunchInstant(wallStr, { timeZone: 'Asia/Kolkata' }) : null;
        const instant = parsed?.ok && parsed.instant ? parsed.instant : null;
        if (instant && (!maxTime || instant > maxTime)) {
          maxTime = instant;
          if (r.sourceRowId != null) maxId = String(r.sourceRowId);
        }
        const rawDev = r.deviceSerial != null ? String(r.deviceSerial).trim() : '';
        const resolvedSerial = (rawDev && deviceIdToSerial.get(rawDev)) || rawDev || defaultSerial;
        return {
          serialNumber: resolvedSerial,
          enrollmentNumber: String(r.enrollmentNumber || '').trim(),
          punchTime: wallStr ?? r.punchTime,
          verifyMode: r.verifyMode ?? null,
          punchState: normalizeEsslSqlPunchState(r.punchState),
          source: 'CONNECTOR',
        };
      });

      const ingestResult = await ingestPunches(punches, {
        operatorId: triggeredBy || undefined,
      });
      const durationMs = Date.now() - start;

      const imported = ingestResult.inserted || 0;
      const duplicate = ingestResult.duplicates || 0;
      const unmatched = ingestResult.unmapped || 0;
      const failed = ingestResult.rejected || 0;
      const syncStatus = failed > 0 && imported === 0 ? 'FAILED' : failed > 0 ? 'PARTIAL' : 'SUCCESS';

      await pool.query(
        `UPDATE essl_sql_connections SET
          lastWatermarkTime = COALESCE(?, lastWatermarkTime),
          lastWatermarkId = COALESCE(?, lastWatermarkId),
          lastSyncAt = NOW(3),
          lastSyncStatus = ?,
          lastSyncError = NULL
         WHERE id = ?`,
        [maxTime || null, maxId, syncStatus, id]
      );

      await pool.query(
        `INSERT INTO essl_sql_sync_logs
         (id, connectionId, triggerType, sourceTable, recordsScanned, recordsImported, recordsDuplicate, recordsUnmatched, recordsFailed, watermarkBefore, watermarkAfter, status, durationMs, triggeredBy, startedAt, completedAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(3), NOW(3))`,
        [
          logId,
          id,
          triggerType,
          sourceTable,
          records.length,
          imported,
          duplicate,
          unmatched,
          failed,
          prevWatermark ? prevWatermark.toISOString() : null,
          maxTime ? maxTime.toISOString() : null,
          syncStatus,
          durationMs,
          triggeredBy || null,
        ]
      );

      try {
        socketIO.emit('essl:sync', {
          connectionId: id,
          sourceTable,
          scanned: records.length,
          imported,
          duplicate,
          unmatched,
          syncedAt: new Date().toISOString(),
        });
      } catch {}

      return {
        ok: true,
        sourceTable,
        scanned: records.length,
        imported,
        duplicate,
        unmatched,
        failed,
        durationMs,
      };
    } catch (err: any) {
      const durationMs = Date.now() - start;
      const errorMessage = err?.message || 'SQL Server sync error';
      await pool.query(
        `UPDATE essl_sql_connections SET lastSyncAt = NOW(3), lastSyncStatus = 'FAILED', lastSyncError = ? WHERE id = ?`,
        [errorMessage, id]
      ).catch(() => {});
      await pool.query(
        `INSERT INTO essl_sql_sync_logs
         (id, connectionId, triggerType, sourceTable, status, errorMessage, durationMs, triggeredBy, startedAt, completedAt)
         VALUES (?, ?, ?, ?, 'FAILED', ?, ?, ?, NOW(3), NOW(3))`,
        [logId, id, triggerType, sourceTable || null, errorMessage, durationMs, triggeredBy || null]
      ).catch(() => {});

      return {
        ok: false,
        sourceTable,
        scanned: 0,
        imported: 0,
        duplicate: 0,
        unmatched: 0,
        failed: 0,
        durationMs,
        error: errorMessage,
      };
    } finally {
      this.activeSyncLocks.delete(id);
      if (mssqlPool) {
        try { await mssqlPool.close(); } catch {}
      }
    }
  }

  public static async listSyncLogs(connectionId?: string, limit = 50): Promise<any[]> {
    await ensureEsslSqlSchema();
    const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
    if (connectionId) {
      const [rows]: any = await pool.query(
        `SELECT l.*, c.name AS connectionName, c.host AS connectionHost, c.locationCode
         FROM essl_sql_sync_logs l
         LEFT JOIN essl_sql_connections c ON l.connectionId = c.id
         WHERE l.connectionId = ?
         ORDER BY l.startedAt DESC LIMIT ?`,
        [connectionId, safeLimit]
      );
      return rows || [];
    }
    const [rows]: any = await pool.query(
      `SELECT l.*, c.name AS connectionName, c.host AS connectionHost, c.locationCode
       FROM essl_sql_sync_logs l
       LEFT JOIN essl_sql_connections c ON l.connectionId = c.id
       ORDER BY l.startedAt DESC LIMIT ?`,
      [safeLimit]
    );
    return rows || [];
  }

  /**
   * Seed/update the primary SQL Server connection from environment variables
   * when ESSL_SQL_HOST, ESSL_SQL_DATABASE (or ESSL_SQL_DB), ESSL_SQL_USER,
   * and ESSL_SQL_PASSWORD are provided.
   */
  public static async ensureDefaultConnectionFromEnv(): Promise<void> {
    const host = (process.env.ESSL_SQL_HOST || '').trim();
    const databaseName = (process.env.ESSL_SQL_DATABASE || process.env.ESSL_SQL_DB || '').trim();
    const username = (process.env.ESSL_SQL_USER || '').trim();
    const password = (process.env.ESSL_SQL_PASSWORD || '').trim();
    if (!host || !databaseName || !username || !password) return;

    try {
      await ensureEsslSqlSchema();
      await this.saveConnection({
        id: 'essl_sql_env_primary',
        name: process.env.ESSL_SQL_NAME || 'ESSL Primary SQL Server (.env)',
        host,
        port: Number(process.env.ESSL_SQL_PORT || 1433),
        databaseName,
        username,
        password,
        encryptConnection: process.env.ESSL_SQL_ENCRYPT === 'true',
        trustServerCertificate: process.env.ESSL_SQL_TRUST_CERT !== 'false',
        readOnlyMode: true,
        syncIntervalSeconds: Math.max(15, Number(process.env.ESSL_SQL_POLL_INTERVAL_SECONDS || 60)),
        autoSyncEnabled: process.env.ESSL_SQL_AUTO_SYNC !== 'false',
        tableMapping: {
          attendanceTable: (process.env.ESSL_SQL_ATTENDANCE_TABLE || '').trim() || undefined,
          monthlyTablePattern: (process.env.ESSL_SQL_MONTHLY_TABLE_PATTERN || 'DeviceLogs_{M}_{YYYY}').trim(),
          employeeCodeColumn: (process.env.ESSL_SQL_EMP_COL || 'UserId').trim(),
          punchTimeColumn: (process.env.ESSL_SQL_TIME_COL || 'LogDate').trim(),
          deviceSerialColumn: (process.env.ESSL_SQL_DEVICE_COL || 'DeviceId').trim(),
          verifyModeColumn: (process.env.ESSL_SQL_VERIFY_COL || 'C1').trim(),
          punchStateColumn: (process.env.ESSL_SQL_STATE_COL || 'Direction').trim(),
        },
        isActive: true,
      });
      console.log(`[essl-sql] Bootstrapped primary SQL Server connection from .env (${host}/${databaseName})`);
    } catch (err: any) {
      console.warn('[essl-sql] Failed to bootstrap connection from .env:', err?.message || err);
    }
  }

  public static startAutoSyncWorker(): void {
    if (this.pollTimer) return;
    console.log('[essl-sql] Background SQL Server sync poller started (15s tick)');
    this.ensureDefaultConnectionFromEnv().catch(() => {});
    this.pollTimer = setInterval(async () => {
      try {
        await ensureEsslSqlSchema();
        const [rows]: any = await pool.query(
          `SELECT id, locationCode, syncIntervalSeconds, lastSyncAt FROM essl_sql_connections
           WHERE isActive = 1 AND autoSyncEnabled = 1`
        );
        const agentLocations = await this.activeAgentLocations();
        const now = Date.now();
        for (const r of rows || []) {
          // An enrolled BSC HRMS Biometric Sync service owns this location. It
          // reads the same SQL Server; polling here too would ingest the same
          // punches under a different device serial and defeat de-duplication.
          const loc = r.locationCode ? String(r.locationCode).toUpperCase() : null;
          if (agentLocations.size > 0 && (loc === null || agentLocations.has(loc))) {
            if (!this.supersededLogged.has(r.id)) {
              this.supersededLogged.add(r.id);
              console.log(`[essl-sql] Connection ${r.id} (${loc || 'no location'}) skipped: handled by the Windows sync service`);
            }
            continue;
          }
          this.supersededLogged.delete(r.id);
          const intervalMs = Math.max(15, Number(r.syncIntervalSeconds || 60)) * 1000;
          const lastMs = r.lastSyncAt ? new Date(r.lastSyncAt).getTime() : 0;
          if (now - lastMs >= intervalMs) {
            this.syncConnection(r.id, 'AUTO_POLL', null).catch(() => {});
          }
        }
      } catch {
        // Ignore transient DB errors during polling
      }
    }, 15_000);
  }

  private static supersededLogged = new Set<string>();

  /** Locations owned by an enrolled (ACTIVE) sync agent. Empty if the agent tables do not exist yet. */
  private static async activeAgentLocations(): Promise<Set<string>> {
    try {
      const [rows]: any = await pool.query(
        `SELECT DISTINCT location_code FROM essl_sync_agent WHERE status = 'ACTIVE'`
      );
      return new Set((rows || []).map((r: any) => String(r.location_code).toUpperCase()));
    } catch (err: any) {
      if (/no such table|doesn't exist|ER_NO_SUCH_TABLE/i.test(String(err?.message || err?.code))) return new Set();
      throw err;
    }
  }

  public static stopAutoSyncWorker(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }
}
