/**
 * Role rules for the Excel Management module.
 *
 *   Super Admin  everything, including the column mapping and the one-time confirmation
 *   Admin        imports, sync status, schedule/notification settings, approvals, exports
 *   HR           uploads (when the configuration authorises the role), master data,
 *                errors, audit history, permitted exports
 *   Payroll      master data and exports (statutory columns visible)
 *   Managers     read-only master data limited to their own location
 *   Employee     no access
 *
 * The frontend hides what a role cannot use; every route re-checks here.
 */
import type { ExcelSyncSettings } from './settings.js';

export type Capability =
  | 'dashboard'
  | 'upload'
  | 'configure'
  | 'settings'
  | 'export'
  | 'exportSensitive'
  | 'master'
  | 'approve'
  | 'audit'
  | 'errors';

export const ELEVATED_ROLES = new Set(['SUPER_ADMIN', 'ADMIN']);
export const HR_ROLES = new Set(['HR', 'HR_MANAGER', 'HR_EXECUTIVE']);
export const MANAGER_ROLES = new Set(['LOCATION_MANAGER', 'FLOOR_MANAGER', 'DEPARTMENT_MANAGER', 'TEAM_LEAD']);

export function capabilitiesFor(role: string, settings: ExcelSyncSettings): Set<Capability> {
  const caps = new Set<Capability>();
  if (role === 'SUPER_ADMIN') {
    (['dashboard', 'upload', 'configure', 'settings', 'export', 'exportSensitive', 'master', 'approve', 'audit', 'errors'] as Capability[]).forEach((c) => caps.add(c));
    return caps;
  }
  if (role === 'ADMIN') {
    (['dashboard', 'upload', 'settings', 'export', 'exportSensitive', 'master', 'approve', 'audit', 'errors'] as Capability[]).forEach((c) => caps.add(c));
    return caps;
  }
  if (HR_ROLES.has(role)) {
    caps.add('dashboard');
    caps.add('master');
    caps.add('errors');
    caps.add('audit');
    if (settings.roles.upload.includes(role)) caps.add('upload');
    if (settings.roles.export.includes(role)) caps.add('export');
    if (settings.roles.approve.includes(role)) caps.add('approve');
    if (role === 'HR_MANAGER') caps.add('exportSensitive');
    return caps;
  }
  if (role === 'PAYROLL_MANAGER') {
    caps.add('master');
    if (settings.roles.export.includes(role)) {
      caps.add('export');
      caps.add('exportSensitive');
    }
    return caps;
  }
  if (MANAGER_ROLES.has(role)) {
    caps.add('master');
    return caps;
  }
  return caps;
}

/** Location restriction: elevated roles see everything; everyone else is limited to their own store when one is assigned. */
export function scopedLocationId(role: string, userLocationId?: string | null): string | null {
  if (ELEVATED_ROLES.has(role)) return null;
  return userLocationId || null;
}

/** Managers without an assigned location would otherwise see every store. */
export function mustHaveLocation(role: string): boolean {
  return MANAGER_ROLES.has(role);
}
