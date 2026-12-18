/** Who may receive live Excel-sync progress: decided from the user's stored role, never from the client. */
import { q1 } from './db.js';
import { capabilitiesFor } from './access.js';
import { loadConfig } from './settings.js';

export async function canJoinExcelSyncRoom(userId: string): Promise<boolean> {
  const user = await q1<{ role: string; isActive: any }>('SELECT role, isActive FROM user WHERE id = ? LIMIT 1', [userId]);
  if (!user || !Number(user.isActive ?? 1)) return false;
  const config = await loadConfig();
  return capabilitiesFor(user.role, config.settings).has('dashboard');
}
