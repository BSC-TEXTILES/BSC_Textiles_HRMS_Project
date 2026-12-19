/**
 * Durable outbound queue. Records read from SQL Server are written here
 * (temp file + fsync + rename) *before* the read checkpoint advances, and a
 * segment is deleted only after the HRMS has acknowledged every record in it.
 * A crash, a reboot or a week without internet therefore loses nothing; the
 * worst case is a record sent twice, which the HRMS reports as a duplicate.
 *
 * Records the HRMS rejects permanently (an impossible date, for example) move
 * to the `failed` directory with the reason, are reported to the website, and
 * can be put back with the RETRY_FAILED command. Nothing is ever trimmed to
 * make room: when the queue is very large the reader simply stops reading.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { paths } from './paths.js';

export interface QueuedRecord {
  sourceKey: string;
  userId: string;
  logTime: string;
  deviceSerial: string | null;
  deviceKey: string | null;
  direction: string | null;
  verifyCode: string | null;
  workCode: string | null;
}

export interface Segment {
  id: string;
  createdAt: string;
  attempts: number;
  lastError: string | null;
  nextAttemptAt: number;
  retryHistory: Array<{ at: string; error: string }>;
  records: QueuedRecord[];
}

export interface FailedRecord extends QueuedRecord {
  reason: string;
  failedAt: string;
}

let seq = 0;

function writeAtomic(file: string, data: unknown) {
  const tmp = `${file}.tmp`;
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeSync(fd, JSON.stringify(data));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

function segmentFiles(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir)
      .filter((f) => /^seg-\d+-\d+\.json$/.test(f))
      .sort();
  } catch {
    return [];
  }
}

export class DurableQueue {
  private countCache: number | null = null;

  constructor(private readonly dir = paths.queue, private readonly failedDir = paths.deadLetter) {
    fs.mkdirSync(this.dir, { recursive: true });
    fs.mkdirSync(this.failedDir, { recursive: true });
    // Leftover temp files are writes that never completed; their records were
    // not checkpointed, so they will be read from SQL Server again.
    for (const f of fs.readdirSync(this.dir)) if (f.endsWith('.tmp')) fs.rmSync(path.join(this.dir, f), { force: true });
  }

  /** Append records as one new segment. Returns once they are on disk. */
  enqueue(records: QueuedRecord[]): string | null {
    if (!records.length) return null;
    const id = `seg-${Date.now().toString().padStart(14, '0')}-${String(seq++ % 1_000_000).padStart(6, '0')}`;
    const segment: Segment = {
      id,
      createdAt: new Date().toISOString(),
      attempts: 0,
      lastError: null,
      nextAttemptAt: 0,
      retryHistory: [],
      records,
    };
    writeAtomic(path.join(this.dir, `${id}.json`), segment);
    if (this.countCache !== null) this.countCache += records.length;
    return id;
  }

  /** Oldest segment that is due for (re)sending. */
  peek(now = Date.now()): Segment | null {
    for (const f of segmentFiles(this.dir)) {
      const seg = this.read(f);
      if (!seg) continue;
      if (seg.nextAttemptAt <= now) return seg;
      return null; // keep strict order: do not overtake a segment that is backing off
    }
    return null;
  }

  private read(file: string): Segment | null {
    const full = path.join(this.dir, file);
    try {
      return JSON.parse(fs.readFileSync(full, 'utf8')) as Segment;
    } catch {
      // A corrupt segment cannot be sent; keep it for inspection instead of deleting data.
      const quarantine = path.join(this.failedDir, `corrupt-${file}`);
      try {
        fs.renameSync(full, quarantine);
      } catch {
        /* ignore */
      }
      this.countCache = null;
      return null;
    }
  }

  /** Replace a segment's contents (records still pending after a partial upload). */
  update(segment: Segment): void {
    if (!segment.records.length) return this.remove(segment.id);
    writeAtomic(path.join(this.dir, `${segment.id}.json`), segment);
    this.countCache = null;
  }

  remove(id: string): void {
    fs.rmSync(path.join(this.dir, `${id}.json`), { force: true });
    this.countCache = null;
  }

  /** Split an oversized segment into two (e.g. after HTTP 413). */
  split(segment: Segment): void {
    if (segment.records.length < 2) return;
    const half = Math.ceil(segment.records.length / 2);
    const second: Segment = { ...segment, id: `${segment.id.replace(/-\d+$/, '')}-${String(seq++ % 1_000_000).padStart(6, '0')}`, records: segment.records.slice(half) };
    writeAtomic(path.join(this.dir, `${second.id}.json`), second);
    writeAtomic(path.join(this.dir, `${segment.id}.json`), { ...segment, records: segment.records.slice(0, half) });
    this.countCache = null;
  }

  depth(): number {
    if (this.countCache !== null) return this.countCache;
    let n = 0;
    for (const f of segmentFiles(this.dir)) {
      try {
        n += (JSON.parse(fs.readFileSync(path.join(this.dir, f), 'utf8')) as Segment).records.length;
      } catch {
        /* counted when read */
      }
    }
    this.countCache = n;
    return n;
  }

  segmentCount(): number {
    return segmentFiles(this.dir).length;
  }

  oldestSegmentAge(now = Date.now()): number | null {
    const first = segmentFiles(this.dir)[0];
    if (!first) return null;
    return now - Number(first.split('-')[1]);
  }

  // ── permanently failed records ──

  addFailed(records: FailedRecord[]): void {
    if (!records.length) return;
    const file = path.join(this.failedDir, `failed-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.json`);
    writeAtomic(file, records);
  }

  failedFiles(): string[] {
    try {
      return fs.readdirSync(this.failedDir).filter((f) => /^failed-.*\.json$/.test(f)).sort();
    } catch {
      return [];
    }
  }

  failedCount(): number {
    let n = 0;
    for (const f of this.failedFiles()) {
      try {
        n += (JSON.parse(fs.readFileSync(path.join(this.failedDir, f), 'utf8')) as FailedRecord[]).length;
      } catch {
        /* ignore */
      }
    }
    return n;
  }

  failedSample(limit = 50): FailedRecord[] {
    const out: FailedRecord[] = [];
    for (const f of this.failedFiles().reverse()) {
      try {
        out.push(...(JSON.parse(fs.readFileSync(path.join(this.failedDir, f), 'utf8')) as FailedRecord[]));
      } catch {
        /* ignore */
      }
      if (out.length >= limit) break;
    }
    return out.slice(0, limit);
  }

  /** Move every failed record back into the send queue. */
  requeueFailed(): number {
    let moved = 0;
    for (const f of this.failedFiles()) {
      const full = path.join(this.failedDir, f);
      try {
        const recs = JSON.parse(fs.readFileSync(full, 'utf8')) as FailedRecord[];
        this.enqueue(recs.map(({ reason: _r, failedAt: _f, ...rec }) => rec));
        fs.rmSync(full, { force: true });
        moved += recs.length;
      } catch {
        /* leave it */
      }
    }
    return moved;
  }
}
