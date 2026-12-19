/**
 * Read-only access to the eSSL attendance database on Microsoft SQL Server,
 * through the `mssql`/`tedious` driver (pure JavaScript, TDS protocol; no
 * Microsoft binaries are bundled).
 *
 * Nothing here assumes table or column names: `discover()` reads
 * INFORMATION_SCHEMA and recognises the eSSL eTimeTrackLite layout (monthly
 * DeviceLogs_<M>_<YYYY> tables, Employees, Devices), ZKTeco BioTime
 * (iclock_transaction) and a single generic log table, with every choice
 * overridable from the configuration.
 *
 * Every value is read as text: times through CONVERT(..., 121) so the wall
 * clock eSSL stored reaches the HRMS unchanged (no driver timezone shifts),
 * ids as BIGINT, user ids as NVARCHAR. Queries are parameterised; identifiers
 * come from INFORMATION_SCHEMA or validated overrides and are bracket-quoted.
 */
import sql from 'mssql';
import type { MappingOverrides, SqlConfig } from './config.js';

export interface LogTableRef {
  schema: string;
  name: string;
  year?: number;
  month?: number;
}

export interface DiscoveredSchema {
  product: 'eTimeTrackLite' | 'BioTime' | 'Generic';
  logTableMode: 'monthly' | 'single';
  monthlyPattern: string | null;
  logTables: LogTableRef[];
  columns: {
    id: string | null;
    idNumeric: boolean;
    userId: string;
    logDate: string;
    device: string | null;
    /** True when the device column already holds a serial number (BioTime), false when it is a key into the devices table. */
    deviceIsSerial: boolean;
    direction: string | null;
    verify: string | null;
    workCode: string | null;
    modified: string | null;
  };
  employees: null | {
    table: string;
    deviceIdColumn: string;
    nameColumn: string | null;
    codeColumn: string | null;
    statusColumn: string | null;
    department: null | { table: string; fkColumn: string; keyColumn: string; nameColumn: string };
  };
  devices: null | {
    table: string;
    keyColumn: string;
    serialColumn: string | null;
    nameColumn: string | null;
    ipColumn: string | null;
    locationColumn: string | null;
    lastPingColumn: string | null;
    lastLogColumn: string | null;
    statusColumn: string | null;
  };
  discoveredAt: string;
  serverVersion: string | null;
}

export interface SourceRow {
  sourceKey: string;
  table: string;
  id: number | null;
  userId: string;
  logTime: string;
  deviceKey: string | null;
  direction: string | null;
  verifyCode: string | null;
  workCode: string | null;
  modified: string | null;
}

interface ColumnInfo {
  name: string;
  dataType: string;
}

const NUMERIC_TYPES = new Set(['int', 'bigint', 'smallint', 'tinyint', 'numeric', 'decimal']);
const MONTHLY_RE = /^DeviceLogs_(\d{1,2})_(\d{4})$/i;

/** Bracket-quote a possibly schema-qualified identifier. */
export function q(identifier: string): string {
  return identifier
    .split('.')
    .map((part) => `[${part.replace(/^\[|\]$/g, '').replace(/]/g, ']]')}]`)
    .join('.');
}

function pick(cols: ColumnInfo[], candidates: string[], override?: string | null): ColumnInfo | null {
  if (override) {
    const hit = cols.find((c) => c.name.toLowerCase() === override.toLowerCase());
    if (!hit) throw new Error(`Configured column "${override}" was not found.`);
    return hit;
  }
  for (const cand of candidates) {
    const hit = cols.find((c) => c.name.toLowerCase() === cand.toLowerCase());
    if (hit) return hit;
  }
  return null;
}

export function buildConnectionConfig(cfg: SqlConfig, password: string): sql.config {
  const base: sql.config = {
    server: cfg.host,
    database: cfg.database,
    connectionTimeout: 15_000,
    requestTimeout: 60_000,
    pool: { max: 2, min: 0, idleTimeoutMillis: 60_000 },
    options: {
      encrypt: cfg.encrypt,
      trustServerCertificate: cfg.trustServerCertificate,
      enableArithAbort: true,
      readOnlyIntent: true,
      appName: 'BSC HRMS Biometric Sync',
      ...(cfg.port ? {} : cfg.instance ? { instanceName: cfg.instance } : {}),
    },
    ...(cfg.port ? { port: cfg.port } : cfg.instance ? {} : { port: 1433 }),
  };
  if (cfg.authMode === 'windows') {
    // NTLM with explicit Windows credentials (tedious has no SSPI/Kerberos).
    return { ...base, user: cfg.username, password, domain: cfg.domain || '' };
  }
  return { ...base, user: cfg.username, password };
}

/** Human-readable reason for a connection failure, with the usual fixes. */
export function explainSqlError(err: any): string {
  const msg = String(err?.message || err);
  const code = String(err?.code || err?.originalError?.code || '');
  if (msg.includes(' — ')) return msg; // already explained (re-thrown by connect())
  if (/Login failed/i.test(msg)) return `${msg} — check the user name and password, and that the login is mapped to the database.`;
  if (/Failed to lookup instance|getaddrinfo|ENOTFOUND/i.test(msg)) {
    return `${msg} — check the host name, that the SQL Server Browser service is running for named instances, or enter the TCP port instead.`;
  }
  if (code === 'ETIMEOUT' || /timeout/i.test(msg)) {
    return `${msg} — the server did not answer. Check that TCP/IP is enabled in SQL Server Configuration Manager and the firewall allows the port.`;
  }
  if (/ECONNREFUSED/i.test(msg)) return `${msg} — nothing is listening on that port. Enable TCP/IP for the instance or correct the port.`;
  if (/Cannot open database/i.test(msg)) return `${msg} — check the database name and that the login has access to it.`;
  if (/certificate|self.signed|SSL|TLS/i.test(msg)) return `${msg} — for a self-signed certificate enable "Trust server certificate", or install a trusted certificate.`;
  return msg;
}

export class SqlSource {
  private pool: sql.ConnectionPool | null = null;
  private connecting: Promise<sql.ConnectionPool> | null = null;
  public lastError: string | null = null;
  public schema: DiscoveredSchema | null = null;

  constructor(private readonly cfg: SqlConfig, private readonly password: string) {}

  get connected(): boolean {
    return Boolean(this.pool?.connected);
  }

  async connect(): Promise<sql.ConnectionPool> {
    if (this.pool?.connected) return this.pool;
    if (this.connecting) return this.connecting;
    this.connecting = (async () => {
      await this.close();
      const pool = new sql.ConnectionPool(buildConnectionConfig(this.cfg, this.password));
      pool.on('error', (err) => {
        this.lastError = explainSqlError(err);
      });
      try {
        await pool.connect();
      } catch (err) {
        try {
          await pool.close();
        } catch {
          /* already closed */
        }
        throw err;
      }
      this.pool = pool;
      this.lastError = null;
      return pool;
    })();
    try {
      return await this.connecting;
    } catch (err: any) {
      this.lastError = explainSqlError(err);
      throw new Error(this.lastError);
    } finally {
      this.connecting = null;
    }
  }

  async close(): Promise<void> {
    const p = this.pool;
    this.pool = null;
    if (p) {
      try {
        await p.close();
      } catch {
        /* ignore */
      }
    }
  }

  /** Run a query; on a connection-level failure drop the pool so the next call reconnects. */
  private async query<T = any>(text: string, params: Array<[string, any, any]> = []): Promise<T[]> {
    const pool = await this.connect();
    try {
      const req = pool.request();
      for (const [name, type, value] of params) req.input(name, type, value);
      const res = await req.query(text);
      return (res.recordset || []) as T[];
    } catch (err: any) {
      const code = String(err?.code || '');
      if (['ESOCKET', 'ECONNCLOSED', 'ECONNRESET', 'ETIMEOUT', 'ENOTOPEN', 'ELOGIN'].includes(code) || !pool.connected) {
        this.lastError = explainSqlError(err);
        await this.close();
      }
      throw err;
    }
  }

  async serverInfo(): Promise<{ version: string; database: string; login: string; readOnlyCheck: string }> {
    const rows = await this.query<any>(
      `SELECT CAST(SERVERPROPERTY('ProductVersion') AS nvarchar(64)) AS v, CAST(SERVERPROPERTY('Edition') AS nvarchar(128)) AS ed,
              DB_NAME() AS db, SUSER_SNAME() AS login,
              CASE WHEN IS_ROLEMEMBER('db_owner') = 1 OR IS_SRVROLEMEMBER('sysadmin') = 1 THEN 'ELEVATED' ELSE 'LIMITED' END AS priv`
    );
    const r = rows[0] || {};
    return {
      version: `SQL Server ${r.v || '?'} (${r.ed || 'unknown edition'})`,
      database: r.db,
      login: r.login,
      readOnlyCheck:
        r.priv === 'ELEVATED'
          ? 'The SQL login has db_owner or sysadmin rights. A login with only db_datareader on this database is recommended.'
          : 'OK — the login does not have db_owner or sysadmin rights.',
    };
  }

  async discover(overrides: MappingOverrides = {}): Promise<DiscoveredSchema> {
    const tables = await this.query<{ s: string; n: string; t: string }>(
      `SELECT TABLE_SCHEMA AS s, TABLE_NAME AS n, TABLE_TYPE AS t FROM INFORMATION_SCHEMA.TABLES
        WHERE TABLE_TYPE IN ('BASE TABLE','VIEW') ORDER BY TABLE_NAME`
    );
    const colRows = await this.query<{ s: string; n: string; c: string; d: string }>(
      `SELECT TABLE_SCHEMA AS s, TABLE_NAME AS n, COLUMN_NAME AS c, DATA_TYPE AS d FROM INFORMATION_SCHEMA.COLUMNS ORDER BY TABLE_NAME, ORDINAL_POSITION`
    );
    const cols = new Map<string, ColumnInfo[]>();
    for (const r of colRows) {
      const key = `${r.s}.${r.n}`.toLowerCase();
      if (!cols.has(key)) cols.set(key, []);
      cols.get(key)!.push({ name: r.c, dataType: String(r.d).toLowerCase() });
    }
    const colsOf = (t: { s: string; n: string }) => cols.get(`${t.s}.${t.n}`.toLowerCase()) || [];
    const findTable = (names: string[]) => {
      for (const want of names) {
        const parts = want.split('.');
        const hit = tables.find((t) =>
          parts.length === 2
            ? t.s.toLowerCase() === parts[0].toLowerCase() && t.n.toLowerCase() === parts[1].toLowerCase()
            : t.n.toLowerCase() === want.toLowerCase()
        );
        if (hit) return hit;
      }
      return null;
    };

    // ── attendance log table(s) ──
    let product: DiscoveredSchema['product'] = 'Generic';
    let logTableMode: DiscoveredSchema['logTableMode'] = 'single';
    let monthlyPattern: string | null = null;
    let logTables: LogTableRef[] = [];

    if (overrides.logTable) {
      const t = findTable([overrides.logTable]);
      if (!t) throw new Error(`Configured attendance table "${overrides.logTable}" was not found.`);
      logTables = [{ schema: t.s, name: t.n }];
    } else {
      const monthly = tables
        .map((t) => ({ t, m: MONTHLY_RE.exec(t.n) }))
        .filter((x) => x.m && Number(x.m[1]) >= 1 && Number(x.m[1]) <= 12)
        .map((x) => ({ schema: x.t.s, name: x.t.n, month: Number(x.m![1]), year: Number(x.m![2]) }))
        .sort((a, b) => a.year - b.year || a.month - b.month);
      if (monthly.length) {
        product = 'eTimeTrackLite';
        logTableMode = 'monthly';
        monthlyPattern = overrides.monthlyPattern || `${monthly[monthly.length - 1].schema}.DeviceLogs_{M}_{YYYY}`;
        logTables = monthly;
      } else {
        const t = findTable(['iclock_transaction', 'DeviceLogs', 'AttendanceLogs', 'AttLogs', 'Att_Logs', 'PunchLogs']);
        if (!t) {
          throw new Error(
            'No attendance table was recognised (looked for DeviceLogs_<M>_<YYYY>, DeviceLogs, iclock_transaction, AttendanceLogs). ' +
              'Set the attendance table in the advanced mapping settings.'
          );
        }
        if (/iclock_transaction/i.test(t.n)) product = 'BioTime';
        logTables = [{ schema: t.s, name: t.n }];
      }
    }

    const sample = logTables[logTables.length - 1];
    const lc = colsOf({ s: sample.schema, n: sample.name });
    const userId = pick(lc, ['UserId', 'UserID', 'emp_code', 'EmployeeCode', 'EmpCode', 'PIN', 'Badgenumber', 'EnrollNumber'], overrides.userIdColumn);
    const logDate = pick(lc, ['LogDate', 'punch_time', 'PunchTime', 'CheckTime', 'AttTime', 'LogDateTime', 'LogTime'], overrides.logDateColumn);
    if (!userId || !logDate) {
      throw new Error(
        `Table ${sample.schema}.${sample.name} has no recognisable user id / punch time column ` +
          `(columns: ${lc.map((c) => c.name).join(', ')}). Set them in the advanced mapping settings.`
      );
    }
    const id = pick(lc, ['DeviceLogId', 'id', 'Id', 'LogId', 'ID'], overrides.idColumn);
    const device = pick(lc, ['DeviceId', 'terminal_sn', 'SerialNumber', 'DeviceSerial', 'SN', 'MachineNo', 'terminal_id'], overrides.deviceColumn);
    const direction = pick(lc, ['Direction', 'AttDirection', 'punch_state', 'PunchState', 'InOutMode', 'CheckType'], overrides.directionColumn);
    const verify = pick(lc, ['VerifyMode', 'verify_type', 'VerificationMode', 'VerifyType'], overrides.verifyColumn);
    const workCode = pick(lc, ['WorkCode', 'work_code'], overrides.workCodeColumn);
    const modified = pick(lc, ['LastModifiedDate', 'ModifiedDate', 'UpdatedAt', 'upload_time'], overrides.modifiedColumn);

    // ── employees master ──
    let employees: DiscoveredSchema['employees'] = null;
    const empT = findTable(['Employees', 'Employee', 'personnel_employee', 'USERINFO']);
    if (empT) {
      const ec = colsOf(empT);
      const devId = pick(ec, ['EmployeeCodeInDevice', 'emp_code', 'Badgenumber', 'EmployeeCode', 'UserId', 'PIN']);
      if (devId) {
        let department: NonNullable<DiscoveredSchema['employees']>['department'] = null;
        const fk = pick(ec, ['DepartmentId', 'department_id', 'DEFAULTDEPTID']);
        const depT = findTable(['Departments', 'Department', 'personnel_department', 'DEPARTMENTS']);
        if (fk && depT) {
          const dc = colsOf(depT);
          const key = pick(dc, ['DepartmentId', 'id', 'DEPTID']);
          const name = pick(dc, ['DepartmentFName', 'DepartmentName', 'dept_name', 'DEPTNAME', 'Name']);
          if (key && name) department = { table: `${depT.s}.${depT.n}`, fkColumn: fk.name, keyColumn: key.name, nameColumn: name.name };
        }
        employees = {
          table: `${empT.s}.${empT.n}`,
          deviceIdColumn: devId.name,
          nameColumn: pick(ec, ['EmployeeName', 'Name', 'FullName', 'first_name', 'NAME'])?.name || null,
          codeColumn: pick(ec, ['EmployeeCode', 'EmpCode', 'emp_code'])?.name || null,
          statusColumn: pick(ec, ['Status', 'EmployeeStatus', 'RecordStatus', 'status'])?.name || null,
          department,
        };
      }
    }

    // ── devices master ──
    let devices: DiscoveredSchema['devices'] = null;
    const devT = findTable(['Devices', 'Device', 'iclock_terminal', 'Machines']);
    if (devT) {
      const dc = colsOf(devT);
      const key = pick(dc, ['DeviceId', 'id', 'ID', 'MachineNumber']);
      if (key) {
        devices = {
          table: `${devT.s}.${devT.n}`,
          keyColumn: key.name,
          serialColumn: pick(dc, ['SerialNumber', 'sn', 'SN', 'serial_number'])?.name || null,
          nameColumn: pick(dc, ['DeviceFName', 'DeviceName', 'alias', 'MachineAlias', 'DeviceSName'])?.name || null,
          ipColumn: pick(dc, ['IpAddress', 'ip_address', 'IP'])?.name || null,
          locationColumn: pick(dc, ['DeviceLocation', 'Location', 'area_name'])?.name || null,
          lastPingColumn: pick(dc, ['LastPing', 'last_activity', 'LastPingTime', 'LastPingDate'])?.name || null,
          lastLogColumn: pick(dc, ['LastLogDownloadDate', 'LastLogDate', 'last_logtime'])?.name || null,
          statusColumn: pick(dc, ['DeviceStatus', 'state', 'Status'])?.name || null,
        };
      }
    }

    const deviceIsSerial = Boolean(device && /sn|serial/i.test(device.name) && !/^deviceid$/i.test(device.name));
    let serverVersion: string | null = null;
    try {
      serverVersion = (await this.serverInfo()).version;
    } catch {
      /* informational only */
    }

    this.schema = {
      product,
      logTableMode,
      monthlyPattern,
      logTables,
      columns: {
        id: id?.name || null,
        idNumeric: Boolean(id && NUMERIC_TYPES.has(id.dataType)),
        userId: userId.name,
        logDate: logDate.name,
        device: device?.name || null,
        deviceIsSerial,
        direction: direction?.name || null,
        verify: verify?.name || null,
        workCode: workCode?.name || null,
        modified: modified?.name || null,
      },
      employees,
      devices,
      discoveredAt: new Date().toISOString(),
      serverVersion,
    };
    return this.schema;
  }

  /** Monthly tables are re-listed so a new month's table is picked up without a restart. */
  async refreshLogTables(): Promise<LogTableRef[]> {
    const s = this.requireSchema();
    if (s.logTableMode !== 'monthly') return s.logTables;
    const rows = await this.query<{ s: string; n: string }>(
      `SELECT TABLE_SCHEMA AS s, TABLE_NAME AS n FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_NAME LIKE 'DeviceLogs[_]%[_]%'`
    );
    s.logTables = rows
      .map((r) => ({ r, m: MONTHLY_RE.exec(r.n) }))
      .filter((x) => x.m && Number(x.m[1]) >= 1 && Number(x.m[1]) <= 12)
      .map((x) => ({ schema: x.r.s, name: x.r.n, month: Number(x.m![1]), year: Number(x.m![2]) }))
      .sort((a, b) => a.year! - b.year! || a.month! - b.month!);
    return s.logTables;
  }

  private requireSchema(): DiscoveredSchema {
    if (!this.schema) throw new Error('SQL Server schema has not been discovered yet.');
    return this.schema;
  }

  private selectList(): string {
    const c = this.requireSchema().columns;
    const txt = (col: string | null, len: number, alias: string) => (col ? `CAST(t.${q(col)} AS nvarchar(${len})) AS ${alias}` : `NULL AS ${alias}`);
    return [
      c.id && this.requireSchema().columns.idNumeric ? `CAST(t.${q(c.id)} AS bigint) AS __id` : 'NULL AS __id',
      `LTRIM(RTRIM(CAST(t.${q(c.userId)} AS nvarchar(64)))) AS __user`,
      `CONVERT(varchar(23), t.${q(c.logDate)}, 121) AS __time`,
      txt(c.device, 64, '__device'),
      txt(c.direction, 32, '__dir'),
      txt(c.verify, 32, '__verify'),
      txt(c.workCode, 32, '__work'),
      c.modified ? `CONVERT(varchar(23), t.${q(c.modified)}, 121) AS __mod` : 'NULL AS __mod',
    ].join(', ');
  }

  private toRow(table: LogTableRef, r: any, keySuffix = ''): SourceRow | null {
    const user = r.__user === null || r.__user === undefined ? '' : String(r.__user).trim();
    const time = r.__time ? String(r.__time).trim() : '';
    if (!user || !time) return null;
    const id = r.__id === null || r.__id === undefined ? null : Number(r.__id);
    const base = id !== null ? `${table.name}#${id}` : `${table.name}#${user}|${time}|${r.__device ?? ''}`;
    return {
      sourceKey: `${base}${keySuffix}`,
      table: table.name,
      id,
      userId: user,
      logTime: time.length >= 19 ? time.slice(0, 19).replace('T', ' ') : time,
      deviceKey: r.__device === null || r.__device === undefined ? null : String(r.__device).trim() || null,
      direction: r.__dir ?? null,
      verifyCode: r.__verify ?? null,
      workCode: r.__work ?? null,
      modified: r.__mod ?? null,
    };
  }

  /** Incremental read by identity column. */
  async fetchById(table: LogTableRef, lastId: number, limit: number, historyStart: string): Promise<SourceRow[]> {
    const c = this.requireSchema().columns;
    if (!c.id || !c.idNumeric) throw new Error('fetchById needs a numeric id column');
    const rows = await this.query(
      `SELECT TOP (@limit) ${this.selectList()} FROM ${q(`${table.schema}.${table.name}`)} t
        WHERE t.${q(c.id)} > @lastId AND t.${q(c.logDate)} >= CONVERT(datetime2(3), @historyStart, 121)
        ORDER BY t.${q(c.id)} ASC`,
      [
        ['limit', sql.Int, limit],
        ['lastId', sql.BigInt, lastId],
        ['historyStart', sql.VarChar(23), `${historyStart} 00:00:00`],
      ]
    );
    return rows.map((r) => this.toRow(table, r)).filter(Boolean) as SourceRow[];
  }

  /** Re-check identity values that were missing between two reads (an insert still committing). */
  async fetchIds(table: LogTableRef, ids: number[]): Promise<SourceRow[]> {
    const c = this.requireSchema().columns;
    if (!ids.length || !c.id) return [];
    const params: Array<[string, any, any]> = ids.slice(0, 500).map((v, i) => [`g${i}`, sql.BigInt, v]);
    const rows = await this.query(
      `SELECT ${this.selectList()} FROM ${q(`${table.schema}.${table.name}`)} t
        WHERE t.${q(c.id)} IN (${params.map(([n]) => `@${n}`).join(', ')})`,
      params
    );
    return rows.map((r) => this.toRow(table, r)).filter(Boolean) as SourceRow[];
  }

  /** Incremental read by time, keyset-paginated on (time, user id), for tables without an identity column. */
  async fetchByTime(
    table: LogTableRef,
    after: { time: string; user: string } | null,
    limit: number,
    historyStart: string
  ): Promise<SourceRow[]> {
    const c = this.requireSchema().columns;
    const t = `t.${q(c.logDate)}`;
    const u = `LTRIM(RTRIM(CAST(t.${q(c.userId)} AS nvarchar(64))))`;
    const where = after
      ? `(${t} > CONVERT(datetime2(3), @afterTime, 121) OR (${t} = CONVERT(datetime2(3), @afterTime, 121) AND ${u} > @afterUser))`
      : `${t} >= CONVERT(datetime2(3), @historyStart, 121)`;
    const rows = await this.query(
      `SELECT TOP (@limit) ${this.selectList()} FROM ${q(`${table.schema}.${table.name}`)} t
        WHERE ${where} AND ${t} >= CONVERT(datetime2(3), @historyStart, 121)
        ORDER BY ${t} ASC, ${u} ASC`,
      [
        ['limit', sql.Int, limit],
        ['historyStart', sql.VarChar(23), `${historyStart} 00:00:00`],
        ['afterTime', sql.VarChar(23), after?.time || null],
        ['afterUser', sql.NVarChar(64), after?.user || null],
      ]
    );
    return rows.map((r) => this.toRow(table, r)).filter(Boolean) as SourceRow[];
  }

  /** Rows edited after they were first read (when the table has a modified-time column). */
  async fetchModified(table: LogTableRef, since: string, limit: number): Promise<SourceRow[]> {
    const c = this.requireSchema().columns;
    if (!c.modified) return [];
    const rows = await this.query(
      `SELECT TOP (@limit) ${this.selectList()} FROM ${q(`${table.schema}.${table.name}`)} t
        WHERE t.${q(c.modified)} > CONVERT(datetime2(3), @since, 121) ORDER BY t.${q(c.modified)} ASC`,
      [
        ['limit', sql.Int, limit],
        ['since', sql.VarChar(23), since],
      ]
    );
    return rows.map((r) => this.toRow(table, r, `@${String(r.__mod || '').trim()}`)).filter(Boolean) as SourceRow[];
  }

  async maxModified(table: LogTableRef): Promise<string | null> {
    const c = this.requireSchema().columns;
    if (!c.modified) return null;
    const rows = await this.query(`SELECT CONVERT(varchar(23), MAX(t.${q(c.modified)}), 121) AS m FROM ${q(`${table.schema}.${table.name}`)} t`);
    return rows[0]?.m || null;
  }

  async countSince(table: LogTableRef, historyStart: string): Promise<number> {
    const c = this.requireSchema().columns;
    const rows = await this.query(
      `SELECT COUNT_BIG(*) AS n FROM ${q(`${table.schema}.${table.name}`)} t WHERE t.${q(c.logDate)} >= CONVERT(datetime2(3), @h, 121)`,
      [['h', sql.VarChar(23), `${historyStart} 00:00:00`]]
    );
    return Number(rows[0]?.n || 0);
  }

  async readEmployees(): Promise<Array<{ biometricId: string; name: string | null; code: string | null; department: string | null; status: string | null }>> {
    const e = this.requireSchema().employees;
    if (!e) return [];
    const dep = e.department;
    const rows = await this.query(
      `SELECT LTRIM(RTRIM(CAST(e.${q(e.deviceIdColumn)} AS nvarchar(64)))) AS bid,
              ${e.nameColumn ? `CAST(e.${q(e.nameColumn)} AS nvarchar(190))` : 'NULL'} AS nm,
              ${e.codeColumn ? `CAST(e.${q(e.codeColumn)} AS nvarchar(64))` : 'NULL'} AS cd,
              ${e.statusColumn ? `CAST(e.${q(e.statusColumn)} AS nvarchar(64))` : 'NULL'} AS st,
              ${dep ? `CAST(d.${q(dep.nameColumn)} AS nvarchar(190))` : 'NULL'} AS dp
         FROM ${q(e.table)} e
         ${dep ? `LEFT JOIN ${q(dep.table)} d ON d.${q(dep.keyColumn)} = e.${q(dep.fkColumn)}` : ''}`
    );
    return rows
      .filter((r: any) => r.bid)
      .map((r: any) => ({ biometricId: String(r.bid), name: r.nm ?? null, code: r.cd ?? null, department: r.dp ?? null, status: r.st ?? null }));
  }

  async readDevices(): Promise<
    Array<{ sourceDeviceId: string; serialNumber: string | null; name: string | null; ipAddress: string | null; location: string | null; lastPing: string | null; lastLog: string | null; status: string | null }>
  > {
    const d = this.requireSchema().devices;
    if (!d) return [];
    const txt = (col: string | null, len: number) => (col ? `CAST(t.${q(col)} AS nvarchar(${len}))` : 'NULL');
    const time = (col: string | null) => (col ? `CONVERT(varchar(23), t.${q(col)}, 121)` : 'NULL');
    const rows = await this.query(
      `SELECT CAST(t.${q(d.keyColumn)} AS nvarchar(64)) AS k, ${txt(d.serialColumn, 64)} AS sn, ${txt(d.nameColumn, 190)} AS nm,
              ${txt(d.ipColumn, 64)} AS ip, ${txt(d.locationColumn, 190)} AS loc, ${time(d.lastPingColumn)} AS ping,
              ${time(d.lastLogColumn)} AS lastlog, ${txt(d.statusColumn, 64)} AS st
         FROM ${q(d.table)} t`
    );
    return rows
      .filter((r: any) => r.k)
      .map((r: any) => ({
        sourceDeviceId: String(r.k).trim(),
        serialNumber: r.sn ? String(r.sn).trim() || null : null,
        name: r.nm ?? null,
        ipAddress: r.ip ?? null,
        location: r.loc ?? null,
        lastPing: r.ping ?? null,
        lastLog: r.lastlog ?? null,
        status: r.st ?? null,
      }));
  }
}
