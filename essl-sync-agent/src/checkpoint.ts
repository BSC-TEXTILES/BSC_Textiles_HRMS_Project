/**
 * Read position per source table, persisted atomically. A table's position
 * only advances after the rows read from it are safely in the durable queue,
 * so the checkpoint can never run ahead of what will be delivered.
 */
import { paths, readJson, writeJsonAtomic } from './paths.js';

export interface TableCheckpoint {
  /** Highest identity value read (id mode). */
  lastId?: number;
  /** Keyset position (time mode). */
  afterTime?: string | null;
  afterUser?: string | null;
  /** Newest modified-time seen (tables with a modified column). */
  lastModified?: string | null;
  /** Identity values skipped between two reads, re-checked for a while in case their insert was still committing. */
  gaps?: Array<{ id: number; firstSeen: number }>;
  /** Set once the initial (historical) read of this table has caught up. */
  caughtUpAt?: string | null;
  rowsRead?: number;
}

export interface CheckpointState {
  version: 1;
  /** History start the checkpoints were built for; a RESYNC changes it. */
  historyStartDate: string;
  tables: Record<string, TableCheckpoint>;
  updatedAt: string | null;
}

export function loadCheckpoint(historyStartDate: string): CheckpointState {
  const s = readJson<CheckpointState | null>(paths.checkpoint, null);
  if (!s || s.version !== 1) return { version: 1, historyStartDate, tables: {}, updatedAt: null };
  return s;
}

export function saveCheckpoint(state: CheckpointState): void {
  state.updatedAt = new Date().toISOString();
  writeJsonAtomic(paths.checkpoint, state);
}

/** Summary sent with the heartbeat and shown on the website (no row data). */
export function checkpointSummary(state: CheckpointState) {
  return {
    historyStartDate: state.historyStartDate,
    updatedAt: state.updatedAt,
    tables: Object.fromEntries(
      Object.entries(state.tables)
        .slice(-6)
        .map(([name, t]) => [
          name,
          { lastId: t.lastId ?? null, afterTime: t.afterTime ?? null, lastModified: t.lastModified ?? null, pendingGaps: t.gaps?.length || 0, caughtUpAt: t.caughtUpAt ?? null, rowsRead: t.rowsRead || 0 },
        ])
    ),
  };
}
