/**
 * Live updates and administrator notifications for Excel synchronisation.
 *
 * Progress events go to the `excel-sync` Socket.IO room, which a socket can
 * only join after the server has checked its role (see `index.ts`). Directory
 * screens already refresh on the global `employee:created` / `employee:updated`
 * events; a sync sends ONE bulk event per processed chunk instead of one per
 * employee, so a 5,000-row import does not trigger 5,000 refetches.
 */
import { socketIO } from '../../socket.js';
import { exec, newId, q, placeholders } from './db.js';
import { getTableColumns, pool } from '../../nativeDb.js';

export const EXCEL_SYNC_ROOM = 'excel-sync';

export interface JobEvent {
  jobRef: string;
  status: string;
  trigger: string;
  sourceName: string | null;
  progressChunk: number;
  totalChunks: number;
  totalRows: number;
  created: number;
  updated: number;
  unchanged: number;
  failed: number;
  pending: number;
  conflicts: number;
}

export function emitJob(event: JobEvent): void {
  try {
    socketIO.to(EXCEL_SYNC_ROOM).emit('excel-sync:job', event);
  } catch {
    /* realtime is best effort; the dashboard also loads over REST */
  }
}

export function emitStatsChanged(reason: string): void {
  try {
    socketIO.to(EXCEL_SYNC_ROOM).emit('excel-sync:stats', { reason, at: new Date().toISOString() });
  } catch {
    /* best effort */
  }
}

/** Tell every open directory/profile/dashboard that employee master data changed. */
export function emitEmployeesChanged(info: { jobRef: string; created: number; updated: number; employeeIds?: string[] }): void {
  try {
    const payload = {
      bulk: true,
      source: 'EXCEL_SYNC',
      jobRef: info.jobRef,
      created: info.created,
      updated: info.updated,
      // Internal ids only (no names/codes) — enough for a profile page to know it should refetch.
      ids: (info.employeeIds || []).slice(0, 500),
    };
    if (info.created > 0) socketIO.emit('employee:created', payload);
    if (info.updated > 0 || info.created === 0) socketIO.emit('employee:updated', payload);
  } catch {
    /* best effort */
  }
}

/** In-app notification to every active user holding one of `roles`. */
export async function notifyRoles(
  roles: string[],
  notice: { title: string; message: string; type?: 'INFO' | 'WARNING' | 'DANGER'; entityId?: string }
): Promise<number> {
  if (!roles.length) return 0;
  try {
    const users = await q<{ id: string; locationId: string | null }>(
      `SELECT id, locationId FROM user WHERE role IN (${placeholders(roles.length)}) AND isActive = 1 LIMIT 200`,
      roles
    );
    const now = new Date();
    const title = notice.title.slice(0, 190);
    const message = notice.message.slice(0, 190);
    // The lightweight local SQLite schema has no notification table: still push the live toast.
    const stored = (await getTableColumns('notification', pool)).size > 0;
    for (const u of users) {
      const id = newId();
      if (stored) await exec(
        `INSERT INTO notification (id, userId, locationId, title, message, type, entityType, entityId, isRead, createdAt)
         VALUES (?, ?, ?, ?, ?, ?, 'ExcelSync', ?, 0, ?)`,
        [id, u.id, u.locationId, title, message, notice.type || 'INFO', notice.entityId || null, now]
      );
      socketIO.to(`user:${u.id}`).emit('notification:new', {
        id, title, message, type: notice.type || 'INFO', entityType: 'ExcelSync', entityId: notice.entityId || null, createdAt: now.toISOString(),
      });
    }
    return users.length;
  } catch (err: any) {
    console.warn('[ExcelSync] notification failed:', err?.message);
    return 0;
  }
}
