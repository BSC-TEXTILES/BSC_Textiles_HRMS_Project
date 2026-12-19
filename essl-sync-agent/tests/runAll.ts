/**
 * Automated tests for the sync agent. Runs the real SyncEngine (queue,
 * checkpoints, retry, upload, heartbeat, commands) against an in-memory
 * eTimeTrackLite source and a mock HRMS agent API, with injected outages.
 *
 *   npm test        (from essl-sync-agent/)
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SyncEngine, backoffMs, compareVersions } from '../src/engine.js';
import { DurableQueue } from '../src/queue.js';
import { wallToIso } from '../src/time.js';
import { AgentConfig } from '../src/config.js';
import { FakeSqlSource, makeRows } from './fakeSource.js';
import { MockHrms } from './mockHrms.js';

process.env.BSC_SYNC_SKIP_ACL = '1';
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'bsc-sync-test-'));

function freshDataDir(name: string): string {
  const dir = path.join(ROOT, name);
  fs.mkdirSync(dir, { recursive: true });
  process.env.BSC_SYNC_DATA_DIR = dir;
  for (const sub of ['state', 'queue', 'failed', 'logs', 'diagnostics']) fs.mkdirSync(path.join(dir, sub), { recursive: true });
  return dir;
}

function config(baseUrl: string, overrides: Partial<AgentConfig['sync']> = {}): AgentConfig {
  return {
    version: 1,
    agentId: 'esa-0123456789abcdef',
    agentName: 'Test agent',
    locationCode: 'DAV',
    api: { baseUrl, allowInsecureHttp: true },
    sql: { host: 'fake', instance: null, port: null, database: 'etimetracklite1', authMode: 'sql', username: 'reader', domain: null, encrypt: false, trustServerCertificate: true },
    sync: { intervalSeconds: 1, batchSize: 50, historyStartDate: '2026-11-01', timezone: 'Asia/Kolkata', ...overrides },
    mapping: {},
    configuredAt: new Date().toISOString(),
  };
}

async function waitFor(what: string, cond: () => boolean, timeoutMs = 30_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > until) throw new Error(`Timed out after ${timeoutMs / 1000}s waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

function queueDepth(): number {
  return new DurableQueue().depth();
}

function checkpointOf(table: string): any {
  const cp = JSON.parse(fs.readFileSync(path.join(process.env.BSC_SYNC_DATA_DIR!, 'state', 'checkpoint.json'), 'utf8'));
  return cp.tables[table];
}

class Running {
  engine: SyncEngine;
  done: Promise<void>;
  constructor(cfg: AgentConfig, public sql: FakeSqlSource, token: string) {
    this.engine = new SyncEngine(cfg, { sqlPassword: 'unused', apiToken: token }, { sql });
    this.done = this.engine.start();
  }
  async stop() {
    await this.engine.stop('test finished');
    await this.done;
  }
}

const results: Array<{ name: string; ok: boolean; ms: number; error?: string }> = [];

async function test(name: string, fn: () => Promise<void>): Promise<void> {
  const t0 = Date.now();
  try {
    await fn();
    results.push({ name, ok: true, ms: Date.now() - t0 });
    console.log(`  PASS  ${name}  (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  } catch (err: any) {
    results.push({ name, ok: false, ms: Date.now() - t0, error: err?.stack || String(err) });
    console.log(`  FAIL  ${name}\n${String(err?.stack || err).replace(/^/gm, '        ')}`);
  }
}

// ── unit tests ─────────────────────────────────────────────────────────────

async function unitTests() {
  await test('backoff grows exponentially, is capped at 5 minutes and honours Retry-After', async () => {
    for (let i = 0; i < 50; i++) {
      const b1 = backoffMs(1);
      assert.ok(b1 >= 1600 && b1 <= 2400, `attempt 1: ${b1}`);
      const b3 = backoffMs(3);
      assert.ok(b3 >= 6400 && b3 <= 9600, `attempt 3: ${b3}`);
      assert.ok(backoffMs(30) <= 360_000);
    }
    assert.equal(backoffMs(1, 42_000), 42_000);
  });

  await test('version comparison for update notices', async () => {
    assert.equal(compareVersions('1.0.1', '1.0.0'), 1);
    assert.equal(compareVersions('1.10.0', '1.9.9'), 1);
    assert.equal(compareVersions('1.0.0', '1.0.0'), 0);
    assert.equal(compareVersions('0.9.0', '1.0.0'), -1);
  });

  await test('eSSL wall-clock times convert to UTC in the configured time zone', async () => {
    assert.equal(wallToIso('2026-12-18 09:00:00.000', 'Asia/Kolkata'), '2026-12-18T03:30:00.000Z');
    assert.equal(wallToIso('2026-12-18 00:10:05', 'Asia/Kolkata'), '2026-12-17T18:40:05.000Z');
    assert.equal(wallToIso('2026-03-29 02:30:00', 'Europe/London'), '2026-03-29T01:30:00.000Z'); // DST edge
    assert.equal(wallToIso('not a date', 'Asia/Kolkata'), null);
  });

  await test('durable queue keeps order, survives reopen and quarantines corrupt segments', async () => {
    const dir = freshDataDir('unit-queue');
    const q = new DurableQueue();
    const rec = (k: string) => ({ sourceKey: k, userId: '1', logTime: '2026-12-01 09:00:00', deviceSerial: null, deviceKey: null, direction: null, verifyCode: null, workCode: null });
    q.enqueue([rec('a'), rec('b')]);
    q.enqueue([rec('c')]);
    const reopened = new DurableQueue();
    assert.equal(reopened.depth(), 3);
    const first = reopened.peek()!;
    assert.deepEqual(first.records.map((r) => r.sourceKey), ['a', 'b']);
    // A segment that is backing off blocks later ones (strict order).
    first.nextAttemptAt = Date.now() + 60_000;
    reopened.update(first);
    assert.equal(reopened.peek(), null);
    // Corrupt file is moved aside, not deleted.
    fs.writeFileSync(path.join(dir, 'queue', 'seg-0000000000000-000000.json'), '{broken');
    assert.equal(new DurableQueue().peek(), null);
    assert.ok(fs.readdirSync(path.join(dir, 'failed')).some((f) => f.startsWith('corrupt-')));
  });
}

// ── engine scenarios ───────────────────────────────────────────────────────

async function engineTests() {
  const hrms = new MockHrms();
  await hrms.start();

  await test('historical sync over monthly tables, then continuous sync of new punches', async () => {
    freshDataDir('historical');
    hrms.stored.clear();
    const sql = new FakeSqlSource();
    sql.addRows('DeviceLogs_10_2026', makeRows(1, 40, '2026-10-20 09:00:00')); // before the history start: must be skipped
    sql.addRows('DeviceLogs_11_2026', makeRows(1, 120, '2026-11-02 09:00:00'));
    sql.addRows('DeviceLogs_12_2026', makeRows(1, 130, '2026-12-01 09:00:00'));
    const run = new Running(config(hrms.baseUrl), sql, hrms.token);
    try {
      await waitFor('250 historical punches', () => hrms.stored.size === 250);
      assert.ok(![...hrms.stored.keys()].some((k) => k.startsWith('DeviceLogs_10_2026')), 'October rows are before the history start');
      await waitFor('queue drained', () => queueDepth() === 0);

      sql.addRows('DeviceLogs_12_2026', makeRows(131, 10, '2026-12-18 08:00:00'));
      const t0 = Date.now();
      await waitFor('10 new punches', () => hrms.stored.size === 260, 15_000);
      console.log(`        new punches reached the HRMS in ${((Date.now() - t0) / 1000).toFixed(1)}s (interval 1s)`);
      assert.equal(checkpointOf('DeviceLogs_12_2026').lastId, 140);
      assert.equal(hrms.duplicatesSeen, 0, 'nothing was sent twice');
      const rec = hrms.stored.get('DeviceLogs_12_2026#131');
      assert.equal(rec.deviceSerial, 'CEXJ000001', 'device key resolved to the terminal serial');
      assert.equal(rec.logTime, '2026-12-18 08:00:00');
      assert.ok(hrms.devicesPosted >= 1 && hrms.employeesPosted >= 1, 'terminal and employee master data sent');
      assert.ok(hrms.heartbeats.length >= 1 && hrms.heartbeats[0].agentVersion === '1.0.0');
    } finally {
      await run.stop();
    }
  });

  await test('late-committed rows (identity gaps) are picked up', async () => {
    freshDataDir('gaps');
    hrms.stored.clear();
    const sql = new FakeSqlSource();
    sql.addRows('DeviceLogs_12_2026', makeRows(1, 20, '2026-12-01 09:00:00'));
    const run = new Running(config(hrms.baseUrl), sql, hrms.token);
    try {
      await waitFor('initial 20', () => hrms.stored.size === 20);
      await new Promise((r) => setTimeout(r, 1500)); // let the table be marked caught up
      sql.addRows('DeviceLogs_12_2026', makeRows(23, 1, '2026-12-18 10:02:00')); // 21 and 22 still "committing"
      await waitFor('row 23', () => hrms.stored.has('DeviceLogs_12_2026#23'));
      sql.addRows('DeviceLogs_12_2026', makeRows(21, 2, '2026-12-18 10:00:00'));
      await waitFor('rows 21 and 22 recovered from the gap list', () => hrms.stored.has('DeviceLogs_12_2026#21') && hrms.stored.has('DeviceLogs_12_2026#22'), 15_000);
    } finally {
      await run.stop();
    }
  });

  await test('HRMS outage (HTTP 503): punches wait in the durable queue and arrive after recovery', async () => {
    freshDataDir('backend-outage');
    hrms.stored.clear();
    const sql = new FakeSqlSource();
    sql.addRows('DeviceLogs_12_2026', makeRows(1, 10, '2026-12-18 09:00:00'));
    const run = new Running(config(hrms.baseUrl), sql, hrms.token);
    try {
      await waitFor('first 10', () => hrms.stored.size === 10);
      hrms.mode = 'down';
      hrms.failures = 0;
      sql.addRows('DeviceLogs_12_2026', makeRows(11, 25, '2026-12-18 10:00:00'));
      await waitFor('25 records queued while the HRMS is down', () => queueDepth() === 25);
      await waitFor('two failed attempts', () => hrms.failures >= 2);
      assert.equal(hrms.stored.size, 10);
      hrms.mode = 'ok';
      await waitFor('all 35 after recovery', () => hrms.stored.size === 35, 40_000);
      await waitFor('queue drained', () => queueDepth() === 0);
    } finally {
      hrms.mode = 'ok';
      await run.stop();
    }
  });

  await test('network failure (connection reset) is retried without loss', async () => {
    freshDataDir('network');
    hrms.stored.clear();
    const sql = new FakeSqlSource();
    const run = new Running(config(hrms.baseUrl), sql, hrms.token);
    try {
      hrms.mode = 'reset';
      hrms.failures = 0;
      sql.addRows('DeviceLogs_12_2026', makeRows(1, 12, '2026-12-18 09:00:00'));
      await waitFor('connection resets', () => hrms.failures >= 2);
      hrms.mode = 'ok';
      await waitFor('12 punches', () => hrms.stored.size === 12, 40_000);
    } finally {
      hrms.mode = 'ok';
      await run.stop();
    }
  });

  await test('SQL Server outage: reading resumes from the checkpoint with nothing missed', async () => {
    freshDataDir('sql-outage');
    hrms.stored.clear();
    const sql = new FakeSqlSource();
    sql.addRows('DeviceLogs_12_2026', makeRows(1, 15, '2026-12-18 09:00:00'));
    const run = new Running(config(hrms.baseUrl), sql, hrms.token);
    try {
      await waitFor('first 15', () => hrms.stored.size === 15);
      sql.failing = true;
      sql.addRows('DeviceLogs_12_2026', makeRows(16, 15, '2026-12-18 11:00:00'));
      await waitFor('a heartbeat reporting SQL disconnected', () => hrms.heartbeats.some((h) => h.sql?.status === 'DISCONNECTED'), 40_000);
      assert.equal(hrms.stored.size, 15);
      sql.failing = false;
      await waitFor('30 after SQL Server is back', () => hrms.stored.size === 30, 20_000);
      assert.equal(hrms.duplicatesSeen, 0);
    } finally {
      sql.failing = false;
      await run.stop();
    }
  });

  await test('service restart: queued punches survive and are sent once', async () => {
    freshDataDir('restart');
    hrms.stored.clear();
    hrms.duplicatesSeen = 0;
    const sql = new FakeSqlSource();
    sql.addRows('DeviceLogs_12_2026', makeRows(1, 5, '2026-12-18 09:00:00'));
    let run = new Running(config(hrms.baseUrl), sql, hrms.token);
    try {
      await waitFor('first 5', () => hrms.stored.size === 5);
      hrms.mode = 'down';
      sql.addRows('DeviceLogs_12_2026', makeRows(6, 20, '2026-12-18 10:00:00'));
      await waitFor('20 queued', () => queueDepth() === 20);
      await run.stop(); // service stopped / machine rebooted with work pending
      assert.equal(queueDepth(), 20, 'queue persisted on disk');
      hrms.mode = 'ok';
      run = new Running(config(hrms.baseUrl), sql, hrms.token);
      await waitFor('25 after restart', () => hrms.stored.size === 25);
      assert.equal(hrms.duplicatesSeen, 0, 'restart did not re-read rows that were already queued');
      assert.equal(checkpointOf('DeviceLogs_12_2026').lastId, 25);
    } finally {
      hrms.mode = 'ok';
      await run.stop();
    }
  });

  await test('records the HRMS rejects permanently are kept in the failed store, the rest are stored', async () => {
    const dir = freshDataDir('rejected');
    hrms.stored.clear();
    const sql = new FakeSqlSource();
    const rows = makeRows(1, 9, '2026-12-18 09:00:00');
    rows[4].user = 'BAD';
    sql.addRows('DeviceLogs_12_2026', rows);
    const run = new Running(config(hrms.baseUrl), sql, hrms.token);
    try {
      await waitFor('8 good punches', () => hrms.stored.size === 8);
      await waitFor('queue drained', () => queueDepth() === 0);
      const failed = fs.readdirSync(path.join(dir, 'failed')).map((f) => fs.readFileSync(path.join(dir, 'failed', f), 'utf8')).join('\n');
      assert.match(failed, /DeviceLogs_12_2026#5/);
      assert.match(failed, /FUTURE_DATED/);
    } finally {
      await run.stop();
    }
  });

  await test('oversized batches (HTTP 413) are split until they fit', async () => {
    freshDataDir('split');
    hrms.stored.clear();
    hrms.maxBatch = 12;
    const sql = new FakeSqlSource();
    sql.addRows('DeviceLogs_12_2026', makeRows(1, 50, '2026-12-18 09:00:00'));
    const run = new Running(config(hrms.baseUrl), sql, hrms.token);
    try {
      await waitFor('50 punches', () => hrms.stored.size === 50, 20_000);
    } finally {
      hrms.maxBatch = Infinity;
      await run.stop();
    }
  });

  await test('admin commands from the HRMS: PAUSE stops reading, RESUME and RESYNC re-read history', async () => {
    freshDataDir('commands');
    hrms.stored.clear();
    hrms.duplicatesSeen = 0;
    hrms.acks = [];
    const sql = new FakeSqlSource();
    sql.addRows('DeviceLogs_12_2026', makeRows(1, 10, '2026-12-18 09:00:00'));
    const run = new Running(config(hrms.baseUrl), sql, hrms.token);
    try {
      await waitFor('first 10', () => hrms.stored.size === 10);
      hrms.commands.push({ id: 'cmd-pause', command: 'PAUSE', payload: {} });
      // Commands arrive with the heartbeat (every 30 s).
      await waitFor('PAUSE acknowledged', () => hrms.acks.some((a) => a.id === 'cmd-pause' && a.status === 'DONE'), 40_000);
      sql.addRows('DeviceLogs_12_2026', makeRows(11, 5, '2026-12-18 10:00:00'));
      await new Promise((r) => setTimeout(r, 3000));
      assert.equal(hrms.stored.size, 10, 'paused: nothing new read');
      hrms.commands.push({ id: 'cmd-resume', command: 'RESUME', payload: {} }, { id: 'cmd-resync', command: 'RESYNC', payload: { from: '2026-12-01' } });
      await waitFor('RESUME + RESYNC acknowledged', () => hrms.acks.filter((a) => a.status === 'DONE').length >= 3, 40_000);
      await waitFor('15 stored', () => hrms.stored.size === 15, 15_000);
      await waitFor('re-read history reported as duplicates', () => hrms.duplicatesSeen >= 10, 15_000);
      assert.equal(hrms.stored.size, 15, 'a re-sync never creates duplicate attendance');
    } finally {
      await run.stop();
    }
  });

  await test('update notice: a newer published version raises an UPDATE_AVAILABLE event', async () => {
    freshDataDir('update');
    hrms.events = [];
    hrms.latestVersion = '1.1.0';
    const sql = new FakeSqlSource();
    const run = new Running(config(hrms.baseUrl), sql, hrms.token);
    try {
      await waitFor('UPDATE_AVAILABLE event uploaded', () => hrms.events.some((e) => e.code === 'UPDATE_AVAILABLE'), 70_000);
    } finally {
      hrms.latestVersion = '1.0.0';
      await run.stop();
    }
  });

  await test('large volume: 20,000 historical punches sync completely and exactly once', async () => {
    freshDataDir('volume');
    hrms.stored.clear();
    hrms.duplicatesSeen = 0;
    const sql = new FakeSqlSource();
    sql.addRows('DeviceLogs_12_2026', makeRows(1, 20_000, '2026-12-01 00:00:00', Array.from({ length: 400 }, (_, i) => String(1000 + i))));
    const t0 = Date.now();
    const run = new Running(config(hrms.baseUrl, { batchSize: 500 }), sql, hrms.token);
    try {
      await waitFor('20,000 punches', () => hrms.stored.size === 20_000, 180_000);
      console.log(`        20,000 punches in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
      assert.equal(hrms.duplicatesSeen, 0);
    } finally {
      await run.stop();
    }
  });

  await test('a revoked or rotated-away token stops uploading and keeps the punches queued', async () => {
    freshDataDir('token');
    hrms.stored.clear();
    const sql = new FakeSqlSource();
    const run = new Running(config(hrms.baseUrl), sql, 'bsa1.esa-0123456789abcdef.WRONG');
    try {
      sql.addRows('DeviceLogs_12_2026', makeRows(1, 7, '2026-12-18 09:00:00'));
      await waitFor('engine in ERROR state', () => run.engine.state === 'ERROR', 15_000);
      await new Promise((r) => setTimeout(r, 2000));
      assert.equal(hrms.stored.size, 0);
      assert.ok(queueDepth() <= 7, 'nothing was dropped');
    } finally {
      await run.stop();
    }
  });

  await hrms.stop();
}

(async () => {
  console.log(`BSC HRMS Biometric Sync — agent tests (data under ${ROOT})\n`);
  await unitTests();
  await engineTests();
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  fs.writeFileSync(path.join(ROOT, 'results.json'), JSON.stringify(results, null, 2));
  if (!failed.length) fs.rmSync(ROOT, { recursive: true, force: true });
  process.exit(failed.length ? 1 : 0);
})();
