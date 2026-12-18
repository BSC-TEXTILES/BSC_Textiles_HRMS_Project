/** Small dialect-neutral helpers shared by the Excel sync services (MySQL in production, SQLite in local dev). */
import crypto from 'node:crypto';
import { pool, dbIsSqlite } from '../../nativeDb.js';

export async function q<T = any>(sql: string, params: any[] = []): Promise<T[]> {
  const [rows]: any = await pool.query(sql, params);
  return (rows || []) as T[];
}

export async function q1<T = any>(sql: string, params: any[] = []): Promise<T | null> {
  const rows = await q<T>(sql, params);
  return rows[0] ?? null;
}

export async function exec(sql: string, params: any[] = []): Promise<number> {
  const [result]: any = await pool.query(sql, params);
  return Number(result?.affectedRows ?? result?.changes ?? 0);
}

export const newId = (): string => crypto.randomUUID();

export function sha256(data: Buffer | string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

/** `INSERT … ON DUPLICATE KEY UPDATE` (MySQL) / `ON CONFLICT … DO UPDATE` (SQLite). */
export async function upsert(table: string, keyColumn: string, row: Record<string, any>): Promise<void> {
  const cols = Object.keys(row);
  const placeholders = cols.map(() => '?').join(', ');
  const updates = cols.filter((c) => c !== keyColumn);
  const values = cols.map((c) => row[c]);
  if (dbIsSqlite) {
    await pool.query(
      `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${placeholders})
       ON CONFLICT(${keyColumn}) DO UPDATE SET ${updates.map((c) => `${c} = excluded.${c}`).join(', ')}`,
      values
    );
    return;
  }
  await pool.query(
    `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${placeholders})
     ON DUPLICATE KEY UPDATE ${updates.map((c) => `${c} = VALUES(${c})`).join(', ')}`,
    values
  );
}

/** Dates come back as Date (MySQL) or ISO text (SQLite); normalise to ISO or null. */
export function iso(value: any): string | null {
  if (value === null || value === undefined || value === '') return null;
  const d = value instanceof Date ? value : new Date(String(value).includes('T') || String(value).endsWith('Z') ? value : String(value).replace(' ', 'T'));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export function placeholders(n: number): string {
  return Array.from({ length: n }, () => '?').join(', ');
}

/** Mask statutory / bank values for display and audit storage. */
export function maskSensitive(value: unknown): string {
  const s = String(value ?? '');
  if (!s) return '';
  return s.length > 4 ? `${'X'.repeat(Math.min(8, s.length - 4))}${s.slice(-4)}` : 'XXXX';
}

export function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = Math.trunc(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}
