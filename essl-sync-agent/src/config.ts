/**
 * Configuration: `config.json` holds everything that is not secret;
 * `secrets.bin` holds the SQL Server password and the HRMS API token,
 * encrypted with DPAPI (machine scope) — never plaintext on disk, never in the
 * executable, never in a log.
 */
import fs from 'node:fs';
import { paths, readJson, writeJsonAtomic, ensureDataDirs } from './paths.js';
import { protect, unprotect } from './dpapi.js';

export type SqlAuthMode = 'sql' | 'windows';

export interface SqlConfig {
  /** Host name or IP of the SQL Server machine (no instance part). */
  host: string;
  /** Named instance, e.g. SQLEXPRESS. Resolved through SQL Server Browser unless a port is given. */
  instance: string | null;
  /** Fixed TCP port; when set it takes precedence over the instance name. */
  port: number | null;
  database: string;
  authMode: SqlAuthMode;
  username: string;
  /** Windows authentication only: the account's domain (or the computer name for a local account). */
  domain: string | null;
  encrypt: boolean;
  trustServerCertificate: boolean;
}

export interface MappingOverrides {
  /** Single attendance table (schema.table) instead of eTimeTrackLite monthly tables. */
  logTable?: string | null;
  /** e.g. "dbo.DeviceLogs_{M}_{YYYY}". */
  monthlyPattern?: string | null;
  idColumn?: string | null;
  userIdColumn?: string | null;
  logDateColumn?: string | null;
  deviceColumn?: string | null;
  directionColumn?: string | null;
  verifyColumn?: string | null;
  workCodeColumn?: string | null;
  modifiedColumn?: string | null;
}

export interface AgentConfig {
  version: 1;
  agentId: string;
  agentName: string;
  locationCode: string;
  api: {
    /** HRMS API base including /api, e.g. https://hrms.bsctextiles.in/api */
    baseUrl: string;
    /** Only for a LAN test server; production must be HTTPS. */
    allowInsecureHttp: boolean;
  };
  sql: SqlConfig;
  sync: {
    intervalSeconds: number;
    batchSize: number;
    /** First attendance date to load on the initial (historical) synchronisation. */
    historyStartDate: string;
    /** IANA zone the eSSL database stores wall-clock times in. */
    timezone: string;
  };
  mapping: MappingOverrides;
  configuredAt: string;
}

export interface AgentSecrets {
  sqlPassword: string;
  apiToken: string;
}

export function hasConfig(): boolean {
  return fs.existsSync(paths.config) && fs.existsSync(paths.secrets);
}

export function loadConfig(): AgentConfig {
  const cfg = readJson<AgentConfig | null>(paths.config, null);
  if (!cfg) throw new Error(`Not configured: ${paths.config} is missing. Run "bsc-essl-sync configure".`);
  const problems = validateConfig(cfg);
  if (problems.length) throw new Error(`Configuration is invalid: ${problems.join('; ')}`);
  return cfg;
}

export function saveConfig(cfg: AgentConfig): void {
  const problems = validateConfig(cfg);
  if (problems.length) throw new Error(`Configuration is invalid: ${problems.join('; ')}`);
  ensureDataDirs();
  writeJsonAtomic(paths.config, cfg);
}

export function loadSecrets(): AgentSecrets {
  if (!fs.existsSync(paths.secrets)) throw new Error('Credentials are missing. Run "bsc-essl-sync configure".');
  const plain = unprotect(fs.readFileSync(paths.secrets));
  const parsed = JSON.parse(plain.toString('utf8'));
  return { sqlPassword: String(parsed.sqlPassword || ''), apiToken: String(parsed.apiToken || '') };
}

export function saveSecrets(secrets: AgentSecrets): void {
  ensureDataDirs();
  const cipher = protect(Buffer.from(JSON.stringify(secrets), 'utf8'));
  const tmp = `${paths.secrets}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, cipher);
  fs.renameSync(tmp, paths.secrets);
}

const IDENT = /^[A-Za-z0-9_.\[\]{} ]+$/;

export function normalizeBaseUrl(url: string): string {
  let u = String(url || '').trim().replace(/\/+$/, '');
  if (u && !/\/api$/i.test(u)) u = `${u}/api`;
  return u;
}

export function validateConfig(cfg: Partial<AgentConfig>): string[] {
  const p: string[] = [];
  if (!cfg || typeof cfg !== 'object') return ['missing'];
  if (!cfg.api?.baseUrl || !/^https?:\/\/[^\s/]+/i.test(cfg.api.baseUrl)) p.push('HRMS API URL must start with https://');
  else if (/^http:\/\//i.test(cfg.api.baseUrl) && !cfg.api.allowInsecureHttp) p.push('HRMS API URL must use HTTPS');
  if (!cfg.sql?.host || /[\\/\s]/.test(cfg.sql.host)) p.push('SQL Server host is required (enter the instance separately)');
  if (cfg.sql?.instance && !/^[A-Za-z0-9_$#-]{1,64}$/.test(cfg.sql.instance)) p.push('SQL Server instance name is not valid');
  if (cfg.sql?.port !== null && cfg.sql?.port !== undefined && !(cfg.sql.port > 0 && cfg.sql.port < 65536)) p.push('SQL Server port must be 1-65535');
  if (!cfg.sql?.database || !/^[A-Za-z0-9_$#@ .-]{1,128}$/.test(cfg.sql.database)) p.push('Database name is required');
  if (!cfg.sql?.username) p.push('SQL Server user name is required');
  if (cfg.sql?.authMode !== 'sql' && cfg.sql?.authMode !== 'windows') p.push('Authentication must be "sql" or "windows"');
  const iv = Number(cfg.sync?.intervalSeconds);
  if (!(iv >= 5 && iv <= 300)) p.push('Synchronisation interval must be 5-300 seconds');
  const bs = Number(cfg.sync?.batchSize);
  if (!(bs >= 50 && bs <= 1000)) p.push('Batch size must be 50-1000');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(cfg.sync?.historyStartDate || ''))) p.push('History start date must be YYYY-MM-DD');
  if (!['BEL', 'DAV', 'SHI'].includes(String(cfg.locationCode || ''))) p.push('Location must be BEL, DAV or SHI');
  for (const [k, v] of Object.entries(cfg.mapping || {})) {
    if (v && !IDENT.test(String(v))) p.push(`Mapping ${k} contains characters that are not allowed`);
  }
  return p;
}

/** A label safe to show anywhere: host\instance,port / database — no user name, no password. */
export function sqlServerLabel(sql: SqlConfig): string {
  const target = `${sql.host}${sql.instance ? `\\${sql.instance}` : ''}${sql.port ? `,${sql.port}` : ''}`;
  return `${target} / ${sql.database}`;
}
