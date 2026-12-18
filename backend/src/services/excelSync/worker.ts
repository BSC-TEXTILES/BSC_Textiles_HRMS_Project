/**
 * Background worker for Excel synchronisation (runs inside the API process).
 *
 *  - Queue: jobs live in `excel_sync_job`. A job is claimed with a conditional
 *    UPDATE (`… WHERE status = 'QUEUED'`), so even several API instances can
 *    never process the same job twice.
 *  - Recovery: a RUNNING job whose heartbeat stopped (server restart, crash)
 *    is re-queued and resumes; already-applied rows are skipped. After
 *    `max_attempts` interruptions it is marked FAILED and admins are told.
 *  - Scheduler: every 30 s it checks `next_run_at` (Method A) and, when
 *    enabled, the watched folder for new files (Method B). "Sync Now"
 *    (Method C) is a route that enqueues directly.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { exec, q, q1 } from './db.js';
import { emitStatsChanged, notifyRoles } from './events.js';
import { loadConfig, computeNextRun, markChecked } from './settings.js';
import { enqueueJob, runJob, type JobActor, type Trigger } from './syncEngine.js';
import { isSupportedFileName } from './workbookReader.js';

const WORKER_ID = `${os.hostname()}:${process.pid}:${crypto.randomBytes(3).toString('hex')}`;
const POLL_MS = 3_000;
const SCHEDULER_MS = 30_000;
const STALE_MS = 2 * 60_000;

let pollTimer: NodeJS.Timeout | null = null;
let schedulerTimer: NodeJS.Timeout | null = null;
let busy = false;
let schedulerBusy = false;
/** Folder scan: a file is only picked up once its size/mtime stayed unchanged between two scans. */
const lastSeen = new Map<string, string>();

export function workerId(): string {
  return WORKER_ID;
}

export async function claimNextJob(): Promise<any | null> {
  const config = await loadConfig();
  // Jobs wait while the configuration is unconfirmed (DRAFT); PAUSED only stops automatic triggers.
  if (!['ACTIVE', 'PAUSED'].includes(config.status)) return null;
  const candidates = await q<any>(`SELECT id FROM excel_sync_job WHERE status = 'QUEUED' ORDER BY created_at ASC LIMIT 5`);
  for (const c of candidates) {
    const now = new Date();
    const claimed = await exec(
      `UPDATE excel_sync_job SET status = 'RUNNING', locked_by = ?, locked_at = ?, heartbeat_at = ?, attempts = attempts + 1,
         started_at = COALESCE(started_at, ?), updated_at = ?
       WHERE id = ? AND status = 'QUEUED'`,
      [WORKER_ID, now, now, now, now, c.id]
    );
    if (claimed === 1) return q1('SELECT * FROM excel_sync_job WHERE id = ?', [c.id]);
  }
  return null;
}

/** Re-queue interrupted jobs; fail the ones interrupted too often. */
export async function recoverStaleJobs(onBoot = false): Promise<number> {
  const cutoff = new Date(Date.now() - STALE_MS);
  const stale = onBoot
    ? await q<any>(`SELECT * FROM excel_sync_job WHERE status = 'RUNNING' AND (locked_by IS NULL OR locked_by <> ?)`, [WORKER_ID])
    : await q<any>(`SELECT * FROM excel_sync_job WHERE status = 'RUNNING' AND (heartbeat_at IS NULL OR heartbeat_at < ?)`, [cutoff]);
  for (const job of stale) {
    if (Number(job.attempts || 0) >= Number(job.max_attempts || 3)) {
      await exec(
        `UPDATE excel_sync_job SET status = 'FAILED', locked_by = NULL, finished_at = ?, updated_at = ?,
           error_message = 'Processing was interrupted repeatedly. Rows already applied are kept; retry the failed rows or upload the file again.'
         WHERE id = ? AND status = 'RUNNING'`,
        [new Date(), new Date(), job.id]
      );
      await notifyRoles(['SUPER_ADMIN', 'ADMIN'], { title: 'Excel sync interrupted', message: `${job.job_ref} was interrupted ${job.attempts} times and stopped.`, type: 'DANGER', entityId: job.job_ref });
    } else {
      await exec(`UPDATE excel_sync_job SET status = 'QUEUED', locked_by = NULL, updated_at = ? WHERE id = ? AND status = 'RUNNING'`, [new Date(), job.id]);
      console.warn(`[ExcelSync] re-queued interrupted job ${job.job_ref} (attempt ${job.attempts})`);
    }
  }
  if (stale.length) emitStatsChanged('recovered');
  return stale.length;
}

export async function processNextJob(): Promise<boolean> {
  if (busy) return false;
  busy = true;
  try {
    const job = await claimNextJob();
    if (!job) return false;
    // Keep the heartbeat fresh even while one large chunk is being written.
    const beat = setInterval(() => {
      exec('UPDATE excel_sync_job SET heartbeat_at = ? WHERE id = ? AND status = ?', [new Date(), job.id, 'RUNNING']).catch(() => {});
    }, 20_000);
    try {
      await runJob(job);
    } finally {
      clearInterval(beat);
    }
    return true;
  } catch (err: any) {
    if (!/no such table|doesn't exist/i.test(err?.message || '')) console.error('[ExcelSync] worker error:', err?.message);
    return false;
  } finally {
    busy = false;
  }
}

/** Drain the queue now (used right after an upload and by tests). */
export async function drainQueue(maxJobs = 50): Promise<number> {
  let n = 0;
  while (n < maxJobs && (await processNextJob())) n++;
  return n;
}

export function kickWorker(): void {
  setImmediate(() => {
    processNextJob().catch(() => {});
  });
}

function globToRegExp(pattern: string): RegExp {
  const p = (pattern || '*.xlsx').trim();
  const escaped = p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`, 'i');
}

async function hashFile(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('data', (d) => h.update(d)).on('error', reject).on('end', () => resolve(h.digest('hex')));
  });
}

/**
 * Look for new or changed files in the source folder and queue them.
 * A file whose bytes were already queued or synchronised is never queued again.
 */
/** An unchanged file whose last run failed is retried at most this often by automatic scans. */
const FAILED_RETRY_MS = 60 * 60 * 1000;

export async function scanSourceFolder(
  trigger: Extract<Trigger, 'SCHEDULE' | 'WATCH'>,
  opts: { requireStable?: boolean; retryFailed?: boolean } = {}
): Promise<string[]> {
  const config = await loadConfig();
  const s = config.settings;
  if (s.source.type !== 'FOLDER' || !s.source.folderPath.trim()) return [];
  const folder = path.resolve(s.source.folderPath);
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(folder, { withFileTypes: true });
  } catch (err: any) {
    console.warn(`[ExcelSync] source folder unreadable (${folder}): ${err?.message}`);
    return [];
  }
  const re = globToRegExp(s.source.filePattern);
  const files = entries
    .filter((e) => e.isFile() && re.test(e.name) && isSupportedFileName(e.name) && !e.name.startsWith('~$'))
    .map((e) => path.join(folder, e.name));

  const stats = await Promise.all(files.map(async (f) => ({ f, st: await fs.promises.stat(f).catch(() => null) })));
  // Scheduled runs take the newest matching file (the master file); folder watch takes every new file, oldest first.
  const ordered = stats
    .filter((x) => x.st && x.st.size > 0)
    .sort((a, b) => a.st!.mtimeMs - b.st!.mtimeMs);
  const selected = trigger === 'SCHEDULE' ? ordered.slice(-1) : ordered;

  const queued: string[] = [];
  const actor: JobActor = { userId: config.confirmedBy || 'excel-sync', userName: 'Automatic sync', role: 'SUPER_ADMIN', locationId: null };
  for (const { f, st } of selected) {
    const sig = `${st!.size}:${st!.mtimeMs}`;
    const stable = lastSeen.get(f) === sig && Date.now() - st!.mtimeMs > 5_000;
    lastSeen.set(f, sig);
    if ((opts.requireStable ?? true) && !stable) continue; // still being copied/saved
    const fingerprint = await hashFile(f);
    const known = await q1(`SELECT job_ref FROM excel_sync_job WHERE file_fingerprint = ? AND status NOT IN ('FAILED','CANCELLED') LIMIT 1`, [fingerprint]);
    if (known) continue; // unchanged master file — nothing to do
    if (!opts.retryFailed) {
      // The same bytes failed recently: do not re-queue them every tick (Sync Now retries at once).
      const failed = await q1<any>(
        `SELECT created_at FROM excel_sync_job WHERE file_fingerprint = ? AND status = 'FAILED' ORDER BY created_at DESC LIMIT 1`,
        [fingerprint]
      );
      if (failed && Date.now() - new Date(failed.created_at).getTime() < FAILED_RETRY_MS) continue;
    }
    const buffer = await fs.promises.readFile(f);
    const res = await enqueueJob({ buffer, fileName: path.basename(f), trigger, actor });
    if (!res.duplicate) queued.push(res.job.job_ref);
  }
  return queued;
}

export async function schedulerTick(now = new Date()): Promise<void> {
  if (schedulerBusy) return;
  schedulerBusy = true;
  try {
    await recoverStaleJobs(false);
    const config = await loadConfig();
    if (config.status !== 'ACTIVE') return;
    const sched = config.settings.schedule;
    let queued: string[] = [];
    if (sched.mode !== 'MANUAL' && config.nextRunAt && config.nextRunAt.getTime() <= now.getTime()) {
      queued = queued.concat(await scanSourceFolder('SCHEDULE', { requireStable: false }));
      await markChecked({ lastCheckedAt: now, nextRunAt: computeNextRun(sched, now) });
      emitStatsChanged('scheduled-check');
    } else if (sched.mode !== 'MANUAL' && !config.nextRunAt) {
      await markChecked({ nextRunAt: computeNextRun(sched, now) });
    }
    if (sched.watchFolder) {
      queued = queued.concat(await scanSourceFolder('WATCH'));
      await markChecked({ lastCheckedAt: now });
    }
    if (queued.length) kickWorker();
  } catch (err: any) {
    if (!/no such table|doesn't exist/i.test(err?.message || '')) console.warn('[ExcelSync] scheduler error:', err?.message);
  } finally {
    schedulerBusy = false;
  }
}

export async function startExcelSyncWorker(): Promise<void> {
  if (pollTimer) return;
  try {
    await recoverStaleJobs(true);
  } catch (err: any) {
    console.warn('[ExcelSync] recovery skipped:', err?.message);
  }
  pollTimer = setInterval(() => {
    processNextJob().catch(() => {});
  }, POLL_MS);
  schedulerTimer = setInterval(() => {
    schedulerTick().catch(() => {});
  }, SCHEDULER_MS);
  pollTimer.unref?.();
  schedulerTimer.unref?.();
  console.log(`[ExcelSync] worker started (${WORKER_ID})`);
}

export function stopExcelSyncWorker(): void {
  if (pollTimer) clearInterval(pollTimer);
  if (schedulerTimer) clearInterval(schedulerTimer);
  pollTimer = null;
  schedulerTimer = null;
}
