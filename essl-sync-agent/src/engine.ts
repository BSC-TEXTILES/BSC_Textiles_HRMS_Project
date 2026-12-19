/**
 * The synchronisation engine that runs inside the Windows service.
 *
 *   SQL Server ──read──▶ durable queue ──upload──▶ HRMS API
 *        ▲                     │
 *        └── checkpoint advances only after the queue write is on disk
 *
 * One sequential main loop reads and uploads (so there is never more than one
 * writer of the queue or the checkpoint); a separate timer sends heartbeats,
 * collects admin commands and hands them to the main loop. Every failure is
 * retried with exponential backoff; nothing is dropped. The engine reports
 * what it is doing (runs, events, heartbeats) so the website shows the truth.
 */
import os from 'node:os';
import crypto from 'node:crypto';
import { AgentConfig, AgentSecrets, saveSecrets, sqlServerLabel } from './config.js';
import { HrmsApi, ApiError, HeartbeatResponse } from './api.js';
import { SqlSource, LogTableRef, SourceRow, DiscoveredSchema } from './sqlSource.js';
import { DurableQueue, QueuedRecord, FailedRecord, Segment } from './queue.js';
import { CheckpointState, loadCheckpoint, saveCheckpoint, checkpointSummary, TableCheckpoint } from './checkpoint.js';
import { AGENT_VERSION, paths, readJson, writeJsonAtomic } from './paths.js';
import { log, recentLogLines } from './logger.js';
import { wallToIso } from './time.js';

export type EngineState = 'STARTING' | 'RUNNING' | 'PAUSED' | 'DEGRADED' | 'ERROR' | 'STOPPING';

const HEARTBEAT_MS = 30_000;
const DEVICE_REFRESH_MS = 2 * 60_000;
const EMPLOYEE_REFRESH_MS = 6 * 60 * 60_000;
const COLD_TABLE_MS = 10 * 60_000;
const REDISCOVER_MS = 6 * 60 * 60_000;
const UPLOAD_BUDGET_MS = 20_000;
const MAX_BATCHES_PER_TABLE = 20;
const MAX_QUEUE_RECORDS = 2_000_000;
const GAP_MAX_SPAN = 50;
const GAP_TTL_MS = 60 * 60_000;
export const RESTART_EXIT_CODE = 75;

export function backoffMs(attempt: number, retryAfterMs?: number | null): number {
  if (retryAfterMs && retryAfterMs > 0) return Math.min(retryAfterMs, 10 * 60_000);
  const base = Math.min(5 * 60_000, 2_000 * 2 ** Math.max(0, attempt - 1));
  return Math.round(base * (0.8 + Math.random() * 0.4));
}

function sleep(ms: number, signal?: { stopped: boolean }): Promise<void> {
  return new Promise((resolve) => {
    const step = 250;
    let waited = 0;
    const t = setInterval(() => {
      waited += step;
      if (waited >= ms || signal?.stopped) {
        clearInterval(t);
        resolve();
      }
    }, step);
  });
}

interface RunLog {
  runRef: string;
  trigger: string;
  startedAt: string;
  completedAt: string | null;
  sourceTables: string[];
  fetched: number;
  queued: number;
  uploaded: number;
  inserted: number;
  duplicates: number;
  unmapped: number;
  failed: number;
  retries: number;
  status: 'SUCCESS' | 'PARTIAL' | 'FAILED' | 'RETRYING';
  errorMessage: string | null;
  retryHistory: Array<{ at: string; error: string }>;
}

interface Outbox {
  runs: RunLog[];
  events: Array<{ level: string; code: string; message: string; detail?: any; at: string }>;
}

export class SyncEngine {
  state: EngineState = 'STARTING';
  private readonly api: HrmsApi;
  private readonly sql: SqlSource;
  private readonly queue = new DurableQueue();
  private checkpoint: CheckpointState;
  private schema: DiscoveredSchema | null = null;
  private deviceSerials = new Map<string, string>();
  private paused = false;
  private intervalSeconds: number;
  private readonly signal = { stopped: false };
  private restartRequested = false;
  private pendingCommands: Array<{ id: string; command: string; payload: any }> = [];
  private outbox: Outbox;
  private lastHeartbeatOk: number | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private heartbeatInFlight = false;
  private apiLastError: string | null = null;
  private tokenRejected = false;
  private lastDeviceRefresh = 0;
  private lastEmployeeRefresh = 0;
  private lastDiscovery = 0;
  private coldTableRead = new Map<string, number>();
  private lastCycleAt: string | null = null;
  private lastSuccessAt: string | null = null;
  private lastEventKey = new Map<string, number>();
  private readonly startedAt = new Date().toISOString();
  private totals = { read: 0, uploaded: 0, inserted: 0, duplicates: 0, unmapped: 0, failed: 0 };
  private mainLoopDone: Promise<void> | null = null;

  /** `deps.sql` replaces the SQL Server source (used by the automated tests). */
  constructor(private readonly cfg: AgentConfig, private secrets: AgentSecrets, deps: { sql?: SqlSource } = {}) {
    this.api = new HrmsApi(cfg.api.baseUrl, secrets.apiToken, cfg.api.allowInsecureHttp);
    this.sql = deps.sql || new SqlSource(cfg.sql, secrets.sqlPassword);
    this.intervalSeconds = cfg.sync.intervalSeconds;
    this.checkpoint = loadCheckpoint(cfg.sync.historyStartDate);
    this.outbox = readJson<Outbox>(paths.outbox, { runs: [], events: [] });
  }

  // ── lifecycle ────────────────────────────────────────────────────────────

  start(): Promise<void> {
    log.info('Sync engine starting', {
      version: AGENT_VERSION,
      agentId: this.cfg.agentId,
      location: this.cfg.locationCode,
      sqlServer: sqlServerLabel(this.cfg.sql),
      api: this.cfg.api.baseUrl,
      intervalSeconds: this.intervalSeconds,
      queued: this.queue.depth(),
    });
    this.event('INFO', 'SERVICE_STARTED', `Sync service ${AGENT_VERSION} started on ${os.hostname()}`);
    this.heartbeatTimer = setInterval(() => void this.heartbeat(), HEARTBEAT_MS);
    void this.heartbeat();
    this.mainLoopDone = this.mainLoop();
    return this.mainLoopDone;
  }

  /** Graceful stop: finish the current step, persist, say goodbye, close SQL. */
  async stop(reason = 'Service stopping'): Promise<void> {
    if (this.signal.stopped) return;
    log.info('Stopping', { reason });
    this.signal.stopped = true;
    this.state = 'STOPPING';
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    const timeout = new Promise<void>((r) => setTimeout(r, 25_000));
    await Promise.race([this.mainLoopDone || Promise.resolve(), timeout]);
    this.writeStatus();
    try {
      await Promise.race([this.heartbeat(true), new Promise((r) => setTimeout(r, 4_000))]);
    } catch {
      /* best effort */
    }
    this.saveOutbox();
    await this.sql.close();
  }

  get wantsRestart(): boolean {
    return this.restartRequested;
  }

  private async mainLoop(): Promise<void> {
    while (!this.signal.stopped) {
      const cycleStarted = Date.now();
      try {
        await this.runPendingCommands();
        if (this.restartRequested) break;

        const run = this.newRun('POLL');
        if (!this.paused && !this.tokenRejected) {
          await this.readCycle(run);
        }
        await this.uploadCycle(run);
        await this.refreshMasterIfDue();
        this.finishRun(run);
        this.updateState();
      } catch (err: any) {
        // Defensive: a bug in one cycle must not stop the service.
        log.error('Cycle failed', { error: err?.message, stack: err?.stack });
        this.event('ERROR', 'CYCLE_FAILED', err?.message || String(err));
      }
      this.lastCycleAt = new Date().toISOString();
      this.writeStatus();

      // Wait for the next poll, but come back sooner when uploads are due.
      const wait = Math.max(1_000, this.intervalSeconds * 1000 - (Date.now() - cycleStarted));
      const due = this.queue.peek() !== null && !this.tokenRejected;
      await sleep(due ? 1_000 : wait, this.signal);
    }
  }

  private updateState(): void {
    if (this.signal.stopped) return;
    if (this.tokenRejected) this.state = 'ERROR';
    else if (this.paused) this.state = 'PAUSED';
    else if (!this.sql.connected || this.apiLastError) this.state = 'DEGRADED';
    else this.state = 'RUNNING';
  }

  // ── reading SQL Server ───────────────────────────────────────────────────

  private async ensureSchema(): Promise<DiscoveredSchema> {
    if (this.schema && Date.now() - this.lastDiscovery < REDISCOVER_MS) {
      if (this.schema.logTableMode === 'monthly') await this.sql.refreshLogTables();
      return this.schema;
    }
    const before = JSON.stringify(this.schema?.columns || null);
    this.schema = await this.sql.discover(this.cfg.mapping);
    this.lastDiscovery = Date.now();
    if (JSON.stringify(this.schema.columns) !== before) {
      log.info('SQL Server schema discovered', {
        product: this.schema.product,
        tables: this.schema.logTables.map((t) => t.name).slice(-6),
        columns: this.schema.columns,
      });
      this.api.schema(this.schema).catch((e) => log.warn('Schema report failed', { error: e?.message }));
      if (!this.schema.columns.id || !this.schema.columns.idNumeric) {
        this.event('WARN', 'NO_IDENTITY_COLUMN', 'The attendance table has no numeric id column; reading by time instead.');
      }
    }
    return this.schema;
  }

  private tablesToRead(schema: DiscoveredSchema): LogTableRef[] {
    const start = this.checkpoint.historyStartDate;
    const [sy, sm] = start.split('-').map(Number);
    const tables = schema.logTables.filter((t) => !t.year || t.year * 12 + t.month! >= sy * 12 + sm);
    if (schema.logTableMode !== 'monthly') return tables;
    // The two newest monthly tables every cycle; older ones while catching up,
    // and then every ten minutes for late uploads from offline terminals.
    const hot = new Set(tables.slice(-2).map((t) => t.name));
    const now = Date.now();
    return tables.filter((t) => {
      const cp = this.checkpoint.tables[t.name];
      if (hot.has(t.name) || !cp?.caughtUpAt) return true;
      const last = this.coldTableRead.get(t.name) || 0;
      if (now - last >= COLD_TABLE_MS) {
        this.coldTableRead.set(t.name, now);
        return true;
      }
      return false;
    });
  }

  private toQueued(r: SourceRow): QueuedRecord {
    const deviceSerial = r.deviceKey
      ? this.schema?.columns.deviceIsSerial
        ? r.deviceKey
        : this.deviceSerials.get(r.deviceKey) || null
      : null;
    return {
      sourceKey: r.sourceKey,
      userId: r.userId,
      logTime: r.logTime,
      deviceSerial,
      deviceKey: r.deviceKey,
      direction: r.direction,
      verifyCode: r.verifyCode,
      workCode: r.workCode,
    };
  }

  private async readCycle(run: RunLog): Promise<void> {
    if (this.queue.depth() >= MAX_QUEUE_RECORDS) {
      this.event('WARN', 'QUEUE_FULL', `More than ${MAX_QUEUE_RECORDS} records are waiting to upload; reading from SQL Server is paused until the queue drains.`);
      return;
    }
    let schema: DiscoveredSchema;
    try {
      schema = await this.ensureSchema();
      if (!this.deviceSerials.size && schema.devices) await this.refreshDevices().catch(() => undefined);
    } catch (err: any) {
      this.sqlFailure(run, err);
      return;
    }

    const batch = this.cfg.sync.batchSize;
    const start = this.checkpoint.historyStartDate;
    try {
      for (const table of this.tablesToRead(schema)) {
        if (this.signal.stopped || this.pendingCommands.length) break;
        const cp: TableCheckpoint = (this.checkpoint.tables[table.name] ||= { rowsRead: 0, gaps: [] });
        let readFromTable = 0;

        for (let i = 0; i < MAX_BATCHES_PER_TABLE && !this.signal.stopped; i++) {
          let rows: SourceRow[];
          if (schema.columns.id && schema.columns.idNumeric) {
            rows = await this.sql.fetchById(table, cp.lastId || 0, batch, start);
            if (rows.length) this.trackGaps(cp, rows);
          } else {
            rows = await this.sql.fetchByTime(table, cp.afterTime ? { time: cp.afterTime, user: cp.afterUser || '' } : null, batch, start);
          }
          if (!rows.length) {
            if (!cp.caughtUpAt) {
              cp.caughtUpAt = new Date().toISOString();
              saveCheckpoint(this.checkpoint);
            }
            break;
          }
          // Durable first, then the checkpoint.
          this.queue.enqueue(rows.map((r) => this.toQueued(r)));
          const last = rows[rows.length - 1];
          if (last.id !== null) cp.lastId = Math.max(cp.lastId || 0, ...rows.map((r) => r.id || 0));
          else {
            cp.afterTime = last.logTime.length === 19 ? `${last.logTime}.000` : last.logTime;
            cp.afterUser = last.userId;
          }
          cp.rowsRead = (cp.rowsRead || 0) + rows.length;
          saveCheckpoint(this.checkpoint);
          readFromTable += rows.length;
          if (rows.length < batch) {
            if (!cp.caughtUpAt) {
              cp.caughtUpAt = new Date().toISOString();
              saveCheckpoint(this.checkpoint);
            }
            break;
          }
        }

        readFromTable += await this.recheckGaps(table, cp);
        readFromTable += await this.readModified(table, cp, schema);
        if (readFromTable) {
          run.fetched += readFromTable;
          run.queued += readFromTable;
          run.sourceTables.push(table.name);
          this.totals.read += readFromTable;
        }
      }
    } catch (err: any) {
      this.sqlFailure(run, err);
    }
  }

  private trackGaps(cp: TableCheckpoint, rows: SourceRow[]): void {
    if (!cp.caughtUpAt) return; // initial scan: gaps are historical deletions, not in-flight inserts
    let prev = cp.lastId || 0;
    const now = Date.now();
    cp.gaps ||= [];
    for (const r of rows) {
      const id = r.id!;
      const span = id - prev - 1;
      if (span > 0 && span <= GAP_MAX_SPAN) {
        for (let g = prev + 1; g < id; g++) cp.gaps.push({ id: g, firstSeen: now });
      }
      prev = Math.max(prev, id);
    }
    if (cp.gaps.length > 500) cp.gaps = cp.gaps.slice(-500);
  }

  private async recheckGaps(table: LogTableRef, cp: TableCheckpoint): Promise<number> {
    if (!cp.gaps?.length) return 0;
    const now = Date.now();
    cp.gaps = cp.gaps.filter((g) => now - g.firstSeen < GAP_TTL_MS);
    if (!cp.gaps.length) {
      saveCheckpoint(this.checkpoint);
      return 0;
    }
    const found = await this.sql.fetchIds(table, cp.gaps.map((g) => g.id));
    if (found.length) {
      this.queue.enqueue(found.map((r) => this.toQueued(r)));
      const ids = new Set(found.map((r) => r.id));
      cp.gaps = cp.gaps.filter((g) => !ids.has(g.id));
      log.info('Late-committed rows recovered', { table: table.name, rows: found.length });
    }
    saveCheckpoint(this.checkpoint);
    return found.length;
  }

  private async readModified(table: LogTableRef, cp: TableCheckpoint, schema: DiscoveredSchema): Promise<number> {
    if (!schema.columns.modified) return 0;
    const isHot = schema.logTableMode !== 'monthly' || schema.logTables.slice(-2).some((t) => t.name === table.name);
    if (!isHot) return 0;
    if (cp.lastModified === undefined) {
      // Start watching edits from now on; everything before was read by id.
      cp.lastModified = await this.sql.maxModified(table);
      saveCheckpoint(this.checkpoint);
      return 0;
    }
    if (!cp.lastModified) {
      cp.lastModified = await this.sql.maxModified(table);
      saveCheckpoint(this.checkpoint);
      return 0;
    }
    const rows = await this.sql.fetchModified(table, cp.lastModified, this.cfg.sync.batchSize);
    if (!rows.length) return 0;
    this.queue.enqueue(rows.map((r) => this.toQueued(r)));
    cp.lastModified = rows.map((r) => r.modified || '').sort().pop() || cp.lastModified;
    saveCheckpoint(this.checkpoint);
    return rows.length;
  }

  private sqlFailure(run: RunLog, err: any): void {
    const message = this.sql.lastError || err?.message || String(err);
    run.status = 'FAILED';
    run.errorMessage = `SQL Server: ${message}`;
    log.warn('SQL Server read failed', { error: message });
    this.event('ERROR', 'SQL_UNAVAILABLE', message);
    // Force a rediscovery after reconnecting (tables may have changed).
    if (/Invalid object name|Invalid column name/i.test(message)) this.lastDiscovery = 0;
  }

  // ── uploading ────────────────────────────────────────────────────────────

  private async uploadCycle(run: RunLog): Promise<void> {
    if (this.tokenRejected) return;
    const deadline = Date.now() + UPLOAD_BUDGET_MS;
    while (Date.now() < deadline && !this.signal.stopped && !this.pendingCommands.length) {
      const seg = this.queue.peek();
      if (!seg) return;
      try {
        const res = await this.api.punches(seg.id, seg.records);
        const keep: QueuedRecord[] = [];
        const failed: FailedRecord[] = [];
        const byKey = new Map(seg.records.map((r) => [r.sourceKey, r]));
        for (const r of res.results || []) {
          const rec = byKey.get(r.sourceKey);
          if (!rec) continue;
          byKey.delete(r.sourceKey);
          if (r.retryable) keep.push(rec);
          else if (r.status === 'REJECTED') failed.push({ ...rec, reason: r.reason || 'Rejected', failedAt: new Date().toISOString() });
        }
        // Anything the server did not mention is retried, never assumed done.
        keep.push(...byKey.values());

        const s = res.summary;
        run.uploaded += seg.records.length - keep.length;
        run.inserted += s.inserted;
        run.duplicates += s.duplicates;
        run.unmapped += s.unmapped + s.ambiguous;
        run.failed += s.rejected;
        this.totals.uploaded += seg.records.length - keep.length;
        this.totals.inserted += s.inserted;
        this.totals.duplicates += s.duplicates;
        this.totals.unmapped += s.unmapped + s.ambiguous;
        this.totals.failed += s.rejected;

        if (failed.length) {
          this.queue.addFailed(failed);
          this.event('WARN', 'RECORDS_REJECTED', `${failed.length} attendance record(s) were rejected by the HRMS`, {
            sample: failed.slice(0, 5).map((f) => ({ sourceKey: f.sourceKey, userId: f.userId, logTime: f.logTime, reason: f.reason })),
          });
        }
        if (keep.length) {
          seg.records = keep;
          seg.attempts++;
          seg.lastError = `${keep.length} record(s) could not be stored yet`;
          seg.nextAttemptAt = Date.now() + backoffMs(seg.attempts);
          seg.retryHistory = [...seg.retryHistory, { at: new Date().toISOString(), error: seg.lastError }].slice(-10);
          this.queue.update(seg);
          run.retries++;
          run.retryHistory.push({ at: new Date().toISOString(), error: seg.lastError });
        } else {
          this.queue.remove(seg.id);
        }
        this.apiLastError = null;
        this.lastSuccessAt = new Date().toISOString();
      } catch (err: any) {
        this.apiFailure(run, seg, err);
        return;
      }
    }
  }

  private apiFailure(run: RunLog, seg: Segment, err: any): void {
    const message = err?.message || String(err);
    this.apiLastError = message;
    if (err instanceof ApiError && err.status === 413) {
      this.queue.split(seg);
      return;
    }
    if (err instanceof ApiError && err.status === 401) {
      this.tokenRejected = true;
      run.status = 'FAILED';
      run.errorMessage = message;
      log.error('HRMS rejected the agent token', { error: message });
      return;
    }
    if (err instanceof ApiError && !err.retryable && err.status >= 400) {
      // The server refused the batch as such (validation). Keep the records,
      // with the reason, where an admin can see and requeue them.
      this.queue.addFailed(seg.records.map((r) => ({ ...r, reason: message, failedAt: new Date().toISOString() })));
      this.queue.remove(seg.id);
      run.failed += seg.records.length;
      run.status = 'FAILED';
      run.errorMessage = message;
      this.event('ERROR', 'BATCH_REJECTED', message);
      return;
    }
    seg.attempts++;
    seg.lastError = message;
    seg.nextAttemptAt = Date.now() + backoffMs(seg.attempts, err?.retryAfterMs);
    seg.retryHistory = [...seg.retryHistory, { at: new Date().toISOString(), error: message }].slice(-10);
    this.queue.update(seg);
    run.retries++;
    run.status = run.status === 'FAILED' ? 'FAILED' : 'RETRYING';
    run.errorMessage = message;
    run.retryHistory.push({ at: new Date().toISOString(), error: message });
    log.warn('Upload failed; will retry', { attempt: seg.attempts, retryInSeconds: Math.round((seg.nextAttemptAt - Date.now()) / 1000), error: message });
    this.event('WARN', 'UPLOAD_RETRY', message);
  }

  // ── master data ──────────────────────────────────────────────────────────

  private async refreshDevices(): Promise<number> {
    const devices = await this.sql.readDevices();
    this.deviceSerials = new Map(devices.filter((d) => d.serialNumber).map((d) => [d.sourceDeviceId, d.serialNumber!]));
    await this.api.devices(
      devices.map((d) => ({
        sourceDeviceId: d.sourceDeviceId,
        serialNumber: d.serialNumber,
        name: d.name,
        ipAddress: d.ipAddress,
        location: d.location,
        status: d.status,
        lastPingAt: d.lastPing ? wallToIso(d.lastPing, this.cfg.sync.timezone) : null,
        lastLogAt: d.lastLog ? wallToIso(d.lastLog, this.cfg.sync.timezone) : null,
      }))
    );
    this.lastDeviceRefresh = Date.now();
    return devices.length;
  }

  private async refreshEmployees(): Promise<number> {
    const employees = await this.sql.readEmployees();
    for (let i = 0; i < employees.length; i += 1000) {
      await this.api.employees(employees.slice(i, i + 1000));
    }
    this.lastEmployeeRefresh = Date.now();
    log.info('Employee master sent', { employees: employees.length });
    return employees.length;
  }

  private async refreshMasterIfDue(force = false): Promise<{ devices: number; employees: number } | null> {
    if ((this.paused && !force) || this.tokenRejected || !this.schema) return null;
    const out = { devices: 0, employees: 0 };
    try {
      if (this.schema.devices && (force || Date.now() - this.lastDeviceRefresh > DEVICE_REFRESH_MS)) out.devices = await this.refreshDevices();
      if (this.schema.employees && (force || Date.now() - this.lastEmployeeRefresh > EMPLOYEE_REFRESH_MS)) out.employees = await this.refreshEmployees();
    } catch (err: any) {
      log.warn('Master data refresh failed', { error: err?.message });
      this.event('WARN', 'MASTER_REFRESH_FAILED', err?.message || String(err));
      if (force) throw err;
    }
    return out;
  }

  // ── heartbeat and commands ───────────────────────────────────────────────

  private async heartbeat(final = false): Promise<void> {
    if (this.heartbeatInFlight && !final) return;
    this.heartbeatInFlight = true;
    try {
      const res: HeartbeatResponse = await this.api.heartbeat({
        state: final ? 'STOPPING' : this.state,
        startedAt: this.startedAt,
        agentVersion: AGENT_VERSION,
        hostname: os.hostname(),
        osInfo: `${os.type()} ${os.release()} (${os.arch()})`,
        sql: {
          status: this.sql.connected ? 'CONNECTED' : this.sql.lastError ? 'DISCONNECTED' : 'UNKNOWN',
          lastError: this.sql.lastError,
          serverLabel: sqlServerLabel(this.cfg.sql),
          authMode: this.cfg.sql.authMode === 'windows' ? 'Windows (NTLM)' : 'SQL Server',
        },
        apiLastError: this.apiLastError,
        queueDepth: this.queue.depth(),
        deadLetterCount: this.queue.failedCount(),
        checkpoint: checkpointSummary(this.checkpoint),
        lastCycleAt: this.lastCycleAt,
      });
      this.lastHeartbeatOk = Date.now();
      if (this.tokenRejected) {
        log.info('HRMS accepts the agent token again');
        this.tokenRejected = false;
      }
      if (/heartbeat|unreachable/i.test(this.apiLastError || '')) this.apiLastError = null;
      try {
        await this.flushOutbox();
      } catch (err: any) {
        log.warn('Run log / event upload failed; kept for the next heartbeat', { error: err?.message });
      }

      if (res.desired) {
        if (res.desired.paused !== this.paused) {
          this.paused = res.desired.paused;
          log.info(this.paused ? 'Synchronisation paused from the HRMS' : 'Synchronisation resumed from the HRMS');
        }
        const iv = Number(res.desired.syncIntervalSeconds);
        if (iv >= 5 && iv <= 300 && iv !== this.intervalSeconds) {
          log.info('Polling interval changed from the HRMS', { from: this.intervalSeconds, to: iv });
          this.intervalSeconds = iv;
        }
      }
      if (!final) {
        for (const c of res.commands || []) {
          if (!this.pendingCommands.some((p) => p.id === c.id)) this.pendingCommands.push(c);
        }
        if (res.rotateToken) await this.rotateToken('scheduled');
        this.noteLatestVersion(res.latestVersion);
      }
      this.updateState();
    } catch (err: any) {
      if (err instanceof ApiError && err.status === 401) {
        if (!this.tokenRejected) log.error('HRMS rejected the agent token; re-enrol with "Configure BSC HRMS Biometric Sync".', { error: err.message });
        this.tokenRejected = true;
        this.state = 'ERROR';
      } else {
        this.apiLastError = err?.message || String(err);
        log.warn('Heartbeat failed', { error: this.apiLastError });
      }
    } finally {
      this.heartbeatInFlight = false;
    }
  }

  private async rotateToken(reason: string): Promise<void> {
    const { token } = await this.api.rotateToken();
    // Persist before use: if saving fails we keep the old (still valid) token.
    saveSecrets({ ...this.secrets, apiToken: token });
    this.secrets = { ...this.secrets, apiToken: token };
    this.api.setToken(token);
    await this.api.status(); // first use promotes the new token on the server
    log.info('API token rotated', { reason });
  }

  private async runPendingCommands(): Promise<void> {
    while (this.pendingCommands.length) {
      const c = this.pendingCommands.shift()!;
      let status: 'DONE' | 'FAILED' = 'DONE';
      let message = '';
      try {
        message = await this.execute(c.command, c.payload || {});
      } catch (err: any) {
        status = 'FAILED';
        message = err?.message || String(err);
      }
      log.info('Command executed', { command: c.command, status, message });
      try {
        await this.api.ack(c.id, status, message);
      } catch (err: any) {
        log.warn('Command acknowledgement failed', { command: c.command, error: err?.message });
      }
      if (this.restartRequested) return;
    }
  }

  private async execute(command: string, payload: any): Promise<string> {
    switch (command) {
      case 'PAUSE':
        this.paused = true;
        this.updateState();
        return 'Synchronisation paused. The service keeps running and reporting.';
      case 'RESUME':
        this.paused = false;
        this.updateState();
        return 'Synchronisation resumed.';
      case 'RESTART':
        this.restartRequested = true;
        this.signal.stopped = true;
        return 'Restarting the service process.';
      case 'RESYNC': {
        const from = String(payload?.from || '');
        if (!/^\d{4}-\d{2}-\d{2}$/.test(from)) throw new Error('RESYNC needs a start date.');
        this.checkpoint = { version: 1, historyStartDate: from, tables: {}, updatedAt: null };
        saveCheckpoint(this.checkpoint);
        this.coldTableRead.clear();
        return `Checkpoints reset; attendance from ${from} will be read again. Records already in the HRMS are reported as duplicates.`;
      }
      case 'RETRY_FAILED': {
        const moved = this.queue.requeueFailed();
        return `${moved} failed record(s) moved back to the upload queue.`;
      }
      case 'ROTATE_TOKEN':
        await this.rotateToken('admin request');
        return 'API token rotated.';
      case 'COLLECT_DIAGNOSTICS':
        await this.api.diagnostics(await this.diagnostics());
        return 'Diagnostics uploaded.';
      case 'REFRESH_MASTER': {
        if (!this.schema) await this.ensureSchema();
        const r = await this.refreshMasterIfDue(true);
        return `Read ${r?.employees ?? 0} employee(s) and ${r?.devices ?? 0} terminal(s) from SQL Server.`;
      }
      default:
        throw new Error(`Unknown command ${command}`);
    }
  }

  // ── diagnostics and status ───────────────────────────────────────────────

  async diagnostics() {
    let sqlInfo: any = null;
    let sqlError: string | null = null;
    try {
      sqlInfo = await this.sql.serverInfo();
    } catch (err: any) {
      sqlError = this.sql.lastError || err?.message;
    }
    return {
      collectedAt: new Date().toISOString(),
      agent: { version: AGENT_VERSION, pid: process.pid, uptimeSeconds: Math.round(process.uptime()), node: process.version, state: this.state, paused: this.paused },
      host: { hostname: os.hostname(), os: `${os.type()} ${os.release()} ${os.arch()}`, cpus: os.cpus().length, memoryMb: Math.round(os.totalmem() / 1048576), freeMemoryMb: Math.round(os.freemem() / 1048576) },
      config: {
        location: this.cfg.locationCode,
        api: this.cfg.api.baseUrl,
        sqlServer: sqlServerLabel(this.cfg.sql),
        sqlAuth: this.cfg.sql.authMode,
        encrypt: this.cfg.sql.encrypt,
        intervalSeconds: this.intervalSeconds,
        batchSize: this.cfg.sync.batchSize,
        historyStartDate: this.checkpoint.historyStartDate,
        timezone: this.cfg.sync.timezone,
      },
      sql: { connected: this.sql.connected, lastError: sqlError || this.sql.lastError, server: sqlInfo },
      schema: this.schema,
      queue: { records: this.queue.depth(), segments: this.queue.segmentCount(), oldestSegmentAgeSeconds: Math.round((this.queue.oldestSegmentAge() || 0) / 1000), failedRecords: this.queue.failedCount(), failedSample: this.queue.failedSample(20) },
      checkpoint: checkpointSummary(this.checkpoint),
      totals: this.totals,
      apiLastError: this.apiLastError,
      lastHeartbeatOkAt: this.lastHeartbeatOk ? new Date(this.lastHeartbeatOk).toISOString() : null,
      recentLog: recentLogLines(200),
    };
  }

  private latestVersion: string | null = null;

  /** Announce (once per version) that the HRMS publishes a newer installer. Updating stays an administrator decision. */
  private noteLatestVersion(v: string | null | undefined): void {
    if (!v || v === this.latestVersion) return;
    this.latestVersion = v;
    if (compareVersions(v, AGENT_VERSION) > 0) {
      log.info('A newer version of the sync service is available', { installed: AGENT_VERSION, latest: v });
      this.event('INFO', 'UPDATE_AVAILABLE', `Version ${v} is available (installed ${AGENT_VERSION}). Download it from HRMS > eSSL Biometric Integration > Device Installer.`);
    }
  }

  private writeStatus(): void {
    try {
      writeJsonAtomic(paths.status, {
        state: this.state,
        paused: this.paused,
        version: AGENT_VERSION,
        latestVersion: this.latestVersion,
        pid: process.pid,
        startedAt: this.startedAt,
        lastCycleAt: this.lastCycleAt,
        lastSuccessAt: this.lastSuccessAt,
        lastHeartbeatOkAt: this.lastHeartbeatOk ? new Date(this.lastHeartbeatOk).toISOString() : null,
        intervalSeconds: this.intervalSeconds,
        sql: { connected: this.sql.connected, lastError: this.sql.lastError, product: this.schema?.product || null },
        api: { lastError: this.apiLastError, tokenRejected: this.tokenRejected },
        queue: { records: this.queue.depth(), failed: this.queue.failedCount() },
        checkpoint: checkpointSummary(this.checkpoint),
        totals: this.totals,
      });
    } catch (err: any) {
      log.warn('Could not write status file', { error: err?.message });
    }
  }

  // ── run log / events outbox ──────────────────────────────────────────────

  private newRun(trigger: string): RunLog {
    return {
      runRef: `${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`,
      trigger,
      startedAt: new Date().toISOString(),
      completedAt: null,
      sourceTables: [],
      fetched: 0,
      queued: 0,
      uploaded: 0,
      inserted: 0,
      duplicates: 0,
      unmapped: 0,
      failed: 0,
      retries: 0,
      status: 'SUCCESS',
      errorMessage: null,
      retryHistory: [],
    };
  }

  private finishRun(run: RunLog): void {
    run.completedAt = new Date().toISOString();
    if (run.status === 'SUCCESS' && run.failed > 0) run.status = 'PARTIAL';
    // Empty polls are not logged; anything that moved data or failed is.
    const interesting = run.fetched || run.uploaded || run.failed || run.retries || run.status !== 'SUCCESS';
    if (!interesting) return;
    this.outbox.runs.push(run);
    if (this.outbox.runs.length > 500) this.outbox.runs = this.outbox.runs.slice(-500);
    this.saveOutbox();
    if (run.fetched || run.uploaded) {
      log.info('Sync cycle', { fetched: run.fetched, uploaded: run.uploaded, inserted: run.inserted, duplicates: run.duplicates, unmapped: run.unmapped, failed: run.failed, status: run.status });
    }
  }

  private event(level: 'INFO' | 'WARN' | 'ERROR', code: string, message: string, detail?: any): void {
    // Throttle repeats: the same code + message at most once per 5 minutes.
    const key = `${code}|${message}`;
    const last = this.lastEventKey.get(key) || 0;
    if (Date.now() - last < 5 * 60_000) return;
    this.lastEventKey.set(key, Date.now());
    this.outbox.events.push({ level, code, message: message.slice(0, 2000), detail, at: new Date().toISOString() });
    if (this.outbox.events.length > 500) this.outbox.events = this.outbox.events.slice(-500);
    this.saveOutbox();
  }

  private saveOutbox(): void {
    try {
      writeJsonAtomic(paths.outbox, this.outbox);
    } catch {
      /* logs only */
    }
  }

  private async flushOutbox(): Promise<void> {
    if (this.outbox.runs.length) {
      const runs = this.outbox.runs.slice(0, 100);
      await this.api.runs(runs);
      this.outbox.runs = this.outbox.runs.slice(runs.length);
      this.saveOutbox();
    }
    if (this.outbox.events.length) {
      const events = this.outbox.events.slice(0, 100);
      await this.api.events(events);
      this.outbox.events = this.outbox.events.slice(events.length);
      this.saveOutbox();
    }
  }
}

/** Compares dotted numeric versions ("1.10.0" > "1.9.2"). */
export function compareVersions(a: string, b: string): number {
  const pa = String(a).split(/[.+-]/).map((x) => parseInt(x, 10) || 0);
  const pb = String(b).split(/[.+-]/).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d > 0 ? 1 : -1;
  }
  return 0;
}
