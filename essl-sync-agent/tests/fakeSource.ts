/**
 * In-memory stand-in for the eSSL eTimeTrackLite SQL Server database, with
 * the same read semantics as SqlSource (id keyset, history filter, monthly
 * DeviceLogs_M_YYYY tables) and switchable outages.
 */
import { SqlSource, DiscoveredSchema, LogTableRef, SourceRow } from '../src/sqlSource.js';

export interface FakeRow {
  id: number;
  user: string;
  time: string; // 'YYYY-MM-DD HH:mm:ss.000' wall time, as CONVERT(varchar(23), …, 121) returns it
  device: string | null;
  direction?: string | null;
}

export class FakeSqlSource extends SqlSource {
  tables = new Map<string, FakeRow[]>();
  devices: Awaited<ReturnType<SqlSource['readDevices']>> = [{ sourceDeviceId: '1', serialNumber: 'CEXJ000001', name: 'Main gate', ipAddress: '192.168.1.201', location: 'Gate', lastPing: null, lastLog: null, status: '1' }];
  employees: Awaited<ReturnType<SqlSource['readEmployees']>> = [{ biometricId: '101', name: 'Test Employee', code: 'E101', department: 'Weaving', status: 'Working' }];
  failing = false;
  queries = 0;
  private up = false;

  constructor() {
    super(
      { host: 'fake', instance: null, port: null, database: 'etimetracklite1', authMode: 'sql', username: 'reader', domain: null, encrypt: false, trustServerCertificate: true },
      'unused'
    );
  }

  override get connected(): boolean {
    return this.up && !this.failing;
  }

  private guard(): void {
    this.queries++;
    if (this.failing) {
      this.up = false;
      this.lastError = 'Failed to connect to fake:1433 - Connection lost (simulated SQL Server outage)';
      throw new Error(this.lastError);
    }
    this.up = true;
    this.lastError = null;
  }

  override async connect(): Promise<any> {
    this.guard();
    return {};
  }

  override async close(): Promise<void> {
    this.up = false;
  }

  addRows(table: string, rows: FakeRow[]): void {
    const list = this.tables.get(table) || [];
    list.push(...rows);
    list.sort((a, b) => a.id - b.id);
    this.tables.set(table, list);
  }

  private refs(): LogTableRef[] {
    return [...this.tables.keys()]
      .map((name) => {
        const m = /^DeviceLogs_(\d{1,2})_(\d{4})$/.exec(name)!;
        return { schema: 'dbo', name, month: Number(m[1]), year: Number(m[2]) };
      })
      .sort((a, b) => a.year * 12 + a.month - (b.year * 12 + b.month));
  }

  override async discover(): Promise<DiscoveredSchema> {
    this.guard();
    this.schema = {
      product: 'eTimeTrackLite',
      logTableMode: 'monthly',
      monthlyPattern: 'DeviceLogs_{M}_{YYYY}',
      logTables: this.refs(),
      columns: { id: 'DeviceLogId', idNumeric: true, userId: 'UserId', logDate: 'LogDate', device: 'DeviceId', deviceIsSerial: false, direction: 'Direction', verify: null, workCode: null, modified: null },
      employees: { table: 'Employees', deviceIdColumn: 'EmployeeCodeInDevice', nameColumn: 'EmployeeName', codeColumn: 'EmployeeCode', statusColumn: 'Status', department: null },
      devices: { table: 'Devices', keyColumn: 'DeviceId', serialColumn: 'SerialNumber', nameColumn: 'DeviceFName', ipColumn: 'IpAddress', locationColumn: 'DeviceLocation', lastPingColumn: null, lastLogColumn: null, statusColumn: null },
      discoveredAt: new Date().toISOString(),
      serverVersion: 'Fake SQL Server 2019',
    };
    return this.schema;
  }

  override async refreshLogTables(): Promise<LogTableRef[]> {
    this.guard();
    const refs = this.refs();
    if (this.schema) this.schema.logTables = refs;
    return refs;
  }

  private fakeRow(table: string, r: FakeRow): SourceRow {
    return {
      sourceKey: `${table}#${r.id}`,
      table,
      id: r.id,
      userId: r.user,
      logTime: r.time.slice(0, 19),
      deviceKey: r.device,
      direction: r.direction ?? 'in',
      verifyCode: null,
      workCode: null,
      modified: null,
    };
  }

  override async fetchById(table: LogTableRef, lastId: number, limit: number, historyStart: string): Promise<SourceRow[]> {
    this.guard();
    return (this.tables.get(table.name) || [])
      .filter((r) => r.id > lastId && r.time >= `${historyStart} 00:00:00`)
      .slice(0, limit)
      .map((r) => this.fakeRow(table.name, r));
  }

  override async fetchIds(table: LogTableRef, ids: number[]): Promise<SourceRow[]> {
    this.guard();
    const want = new Set(ids);
    return (this.tables.get(table.name) || []).filter((r) => want.has(r.id)).map((r) => this.fakeRow(table.name, r));
  }

  override async fetchByTime(): Promise<SourceRow[]> {
    throw new Error('not used: the fake table has an identity column');
  }

  override async fetchModified(): Promise<SourceRow[]> {
    return [];
  }

  override async maxModified(): Promise<string | null> {
    return null;
  }

  override async countSince(table: LogTableRef, historyStart: string): Promise<number> {
    this.guard();
    return (this.tables.get(table.name) || []).filter((r) => r.time >= `${historyStart} 00:00:00`).length;
  }

  override async readEmployees() {
    this.guard();
    return this.employees;
  }

  override async readDevices() {
    this.guard();
    return this.devices;
  }
}

/** Rows with consecutive ids, one minute apart, starting at `start` (wall time). */
export function makeRows(fromId: number, count: number, start: string, users = ['101', '102', '103']): FakeRow[] {
  const base = Date.parse(`${start.replace(' ', 'T')}Z`);
  return Array.from({ length: count }, (_, i) => {
    const t = new Date(base + i * 60_000).toISOString().replace('T', ' ').replace('Z', '');
    return { id: fromId + i, user: users[i % users.length], time: t, device: '1' };
  });
}
