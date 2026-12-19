/** Who may join the `essl-integration` Socket.IO room (live sync-service updates). */
import { pool } from '../../nativeDb.js';

const ROOM_ROLES = new Set(['SUPER_ADMIN', 'ADMIN', 'HR', 'HR_MANAGER', 'HR_EXECUTIVE', 'HR_AUDITOR']);

export async function canJoinEsslIntegrationRoom(userId: string): Promise<boolean> {
  const [rows]: any = await pool.query('SELECT role, isActive FROM user WHERE id = ? LIMIT 1', [userId]);
  const user = rows?.[0];
  if (!user || !Number(user.isActive ?? 1)) return false;
  return ROOM_ROLES.has(String(user.role));
}
