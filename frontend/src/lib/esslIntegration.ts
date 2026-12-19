/**
 * Types and small helpers for the eSSL Biometric Integration pages
 * (`/essl-integration`, API `GET|POST /api/essl-integration/*`).
 * Formatting helpers are shared with Excel Management.
 */
export { errorTextSync as errorText, fmtDate, fmtDateTime, fmtRelative } from '@/lib/excelSync';
import { ESSL_MANAGE_ROLES, ESSL_MAP_ROLES, ESSL_VIEW_ROLES } from '@/lib/roles';

export const ESSL_LOCATIONS = [
  { code: 'BEL', name: 'Belagavi' },
  { code: 'DAV', name: 'Davanagere' },
  { code: 'SHI', name: 'Shivamogga' },
] as const;

export const locationName = (code?: string | null) => ESSL_LOCATIONS.find((l) => l.code === code)?.name || code || '—';

export type Connection = 'NOT_INSTALLED' | 'ONLINE' | 'OFFLINE' | 'REVOKED';

export interface SyncAgent {
  id: string;
  name: string;
  locationCode: string;
  status: 'PENDING' | 'ACTIVE' | 'REVOKED';
  connection: Connection;
  serviceState: string | null;
  paused: boolean;
  hostname: string | null;
  osInfo: string | null;
  agentVersion: string | null;
  sql: { status: string; reportedStatus: string; lastError: string | null; serverLabel: string | null; authMode: string | null };
  apiLastError: string | null;
  syncIntervalSeconds: number;
  lastHeartbeatAt: string | null;
  lastSyncAt: string | null;
  lastSuccessAt: string | null;
  lastPunchAt: string | null;
  startedAt: string | null;
  queueDepth: number;
  deadLetterCount: number;
  totals: { uploaded: number; inserted: number; duplicates: number; unmapped: number; failed: number };
  checkpoint: any;
  schema: null | {
    product: string | null;
    logTableMode: string | null;
    logTables: Array<{ schema: string; name: string; year?: number; month?: number }>;
    columns: Record<string, any> | null;
    discoveredAt: string | null;
  };
  diagnosticsAt: string | null;
  tokenIssuedAt: string | null;
  tokenHint: string | null;
  enrollmentPending: boolean;
  enrollmentExpiresAt: string | null;
  lastIp: string | null;
  createdBy: string | null;
  createdAt: string | null;
}

export interface SourceDevice {
  id: string;
  agentId: string;
  sourceDeviceId: string;
  serialNumber: string | null;
  name: string | null;
  ipAddress: string | null;
  sourceLocation: string | null;
  sourceStatus: string | null;
  lastPingAt: string | null;
  lastLogAt: string | null;
  reachable: boolean | null;
  hrmsDeviceId: string | null;
  locationCode: string | null;
  agentName: string | null;
}

export interface SyncRun {
  id: string;
  agentId: string;
  agentName: string | null;
  locationCode: string | null;
  runRef: string;
  trigger: string;
  startedAt: string | null;
  completedAt: string | null;
  sourceTables: string | null;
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
  retryHistory: Array<{ at: string; error: string }> | null;
}

export interface SyncEvent {
  id: string;
  agentId: string;
  agentName: string | null;
  level: 'INFO' | 'WARN' | 'ERROR';
  code: string;
  message: string;
  detail: any;
  occurredAt: string | null;
  createdAt: string | null;
}

export interface AgentCommand {
  id: string;
  command: string;
  payload: any;
  status: 'PENDING' | 'DELIVERED' | 'DONE' | 'FAILED' | 'EXPIRED';
  requestedBy: string | null;
  requestedAt: string | null;
  deliveredAt: string | null;
  completedAt: string | null;
  resultMessage: string | null;
}

export interface Overview {
  generatedAt: string;
  locationCode: string | null;
  agents: { total: number; installed: number; online: number; offline: number; notInstalled: number; paused: number };
  sql: { connected: number; disconnected: number };
  lastSuccessAt: string | null;
  totals: { synchronized: number; inserted: number; duplicates: number; unmapped: number; failed: number; today: number | null };
  pending: number;
  failedRecords: number;
  failedRuns24h: number;
  devices: { total: number; active: number };
  unmappedEmployees: number;
  heldPunchIds: number;
  locations: Array<{ code: string; agents: number; online: number; sqlConnected: number; devices: number; lastSuccessAt: string | null }>;
  services: SyncAgent[];
  recentRuns: SyncRun[];
}

export type EsslCapability = 'view' | 'map' | 'manage' | 'revoke';

export function esslCapabilities(role?: string | null): Set<EsslCapability> {
  const r = String(role || '');
  const caps = new Set<EsslCapability>();
  if ((ESSL_VIEW_ROLES as readonly string[]).includes(r)) caps.add('view');
  if ((ESSL_MAP_ROLES as readonly string[]).includes(r)) caps.add('map');
  if ((ESSL_MANAGE_ROLES as readonly string[]).includes(r)) caps.add('manage');
  if (r === 'SUPER_ADMIN') caps.add('revoke');
  return caps;
}

export const CONNECTION_LABEL: Record<Connection, { label: string; tone: string }> = {
  ONLINE: { label: 'Online', tone: 'success' },
  OFFLINE: { label: 'Offline', tone: 'danger' },
  NOT_INSTALLED: { label: 'Awaiting installation', tone: 'info' },
  REVOKED: { label: 'Revoked', tone: 'gray' },
};

export const SERVICE_STATE_LABEL: Record<string, string> = {
  STARTING: 'Starting',
  RUNNING: 'Running',
  PAUSED: 'Paused',
  DEGRADED: 'Running with problems',
  ERROR: 'Needs attention',
  STOPPING: 'Stopped',
  UNREACHABLE: 'Not reporting',
};

export const RUN_STATUS_TONE: Record<string, string> = { SUCCESS: 'success', PARTIAL: 'warning', FAILED: 'danger', RETRYING: 'info' };

export const COMMAND_LABEL: Record<string, string> = {
  PAUSE: 'Pause synchronisation',
  RESUME: 'Resume synchronisation',
  RESTART: 'Restart service',
  RESYNC: 'Re-read history',
  RETRY_FAILED: 'Retry failed records',
  ROTATE_TOKEN: 'Rotate API token',
  COLLECT_DIAGNOSTICS: 'Collect diagnostics',
  REFRESH_MASTER: 'Refresh employees & terminals',
};

export function fmtBytes(n?: number | null): string {
  if (!n && n !== 0) return '—';
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1048576).toFixed(1)} MB`;
}

export function fmtNumber(n?: number | null): string {
  return typeof n === 'number' ? n.toLocaleString('en-IN') : '—';
}

/** Dotted numeric version compare: 1 if a > b. */
export function compareVersions(a?: string | null, b?: string | null): number {
  const pa = String(a || '0').split('.').map((x) => parseInt(x, 10) || 0);
  const pb = String(b || '0').split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}
