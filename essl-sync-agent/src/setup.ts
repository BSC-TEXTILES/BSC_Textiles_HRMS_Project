/**
 * One-time configuration, used three ways:
 *   - `test-sql` / `test-api`  : the installer wizard validates each page;
 *   - `setup --input file`     : the installer applies the configuration
 *                                (test SQL, discover schema, enrol with the
 *                                HRMS, store secrets with DPAPI);
 *   - `configure`              : the same, interactively, for later changes.
 *
 * Input files written by the installer live in its private temp directory and
 * are deleted with it; this module never echoes a password or token.
 */
import fs from 'node:fs';
import os from 'node:os';
import readline from 'node:readline';
import {
  AgentConfig,
  AgentSecrets,
  hasConfig,
  loadConfig,
  loadSecrets,
  normalizeBaseUrl,
  saveConfig,
  saveSecrets,
  sqlServerLabel,
  SqlConfig,
  validateConfig,
} from './config.js';
import { HrmsApi, ApiError } from './api.js';
import { SqlSource, explainSqlError } from './sqlSource.js';
import { AGENT_VERSION, ensureDataDirs } from './paths.js';
import { log } from './logger.js';

export interface SetupInput {
  apiBaseUrl: string;
  allowInsecureHttp?: boolean;
  enrollmentCode?: string;
  sqlHost: string;
  sqlInstance?: string;
  sqlPort?: string | number | null;
  sqlDatabase: string;
  sqlAuthMode: 'sql' | 'windows';
  sqlUsername: string;
  sqlPassword?: string;
  sqlDomain?: string;
  sqlEncrypt?: boolean | string;
  sqlTrustCert?: boolean | string;
  intervalSeconds?: number | string;
  locationCode: string;
  historyStartDate?: string;
  historyDays?: number | string;
  /** Keep the existing enrollment (token) and only change other settings. */
  keepEnrollment?: boolean | string;
}

export interface StepResult {
  ok: boolean;
  step: string;
  message: string;
  details?: Record<string, unknown>;
  warnings?: string[];
}

const bool = (v: unknown, def: boolean) => (v === undefined || v === null || v === '' ? def : v === true || /^(1|true|yes|on)$/i.test(String(v)));

function isoDaysAgo(days: number): string {
  const d = new Date(Date.now() + 330 * 60_000 - days * 86_400_000);
  return d.toISOString().slice(0, 10);
}

export function sqlConfigFrom(input: SetupInput): SqlConfig {
  let host = String(input.sqlHost || '').trim();
  let instance = String(input.sqlInstance || '').trim() || null;
  // Accept "HOST\INSTANCE" typed into the host box.
  if (host.includes('\\')) {
    const [h, i] = host.split('\\');
    host = h.trim();
    instance = instance || i.trim() || null;
  }
  const portNum = input.sqlPort === undefined || input.sqlPort === null || String(input.sqlPort).trim() === '' ? null : Number(input.sqlPort);
  return {
    host,
    instance,
    port: portNum,
    database: String(input.sqlDatabase || '').trim(),
    authMode: input.sqlAuthMode === 'windows' ? 'windows' : 'sql',
    username: String(input.sqlUsername || '').trim(),
    domain: input.sqlAuthMode === 'windows' ? String(input.sqlDomain || '').trim() || null : null,
    encrypt: bool(input.sqlEncrypt, false),
    trustServerCertificate: bool(input.sqlTrustCert, true),
  };
}

function draftConfig(input: SetupInput, existing?: AgentConfig | null): AgentConfig {
  const history =
    input.historyStartDate && /^\d{4}-\d{2}-\d{2}$/.test(String(input.historyStartDate))
      ? String(input.historyStartDate)
      : isoDaysAgo(Math.min(730, Math.max(0, Number(input.historyDays ?? 31) || 31)));
  return {
    version: 1,
    agentId: existing?.agentId || '',
    agentName: existing?.agentName || '',
    locationCode: String(input.locationCode || '').toUpperCase().trim(),
    api: { baseUrl: normalizeBaseUrl(input.apiBaseUrl), allowInsecureHttp: bool(input.allowInsecureHttp, false) },
    sql: sqlConfigFrom(input),
    sync: {
      intervalSeconds: Math.min(300, Math.max(5, Number(input.intervalSeconds ?? 10) || 10)),
      batchSize: existing?.sync.batchSize || 500,
      historyStartDate: existing?.sync.historyStartDate || history,
      timezone: existing?.sync.timezone || 'Asia/Kolkata',
    },
    mapping: existing?.mapping || {},
    configuredAt: new Date().toISOString(),
  };
}

/** Validate the fields the SQL page owns, then connect and inspect the database. */
export async function testSql(input: SetupInput): Promise<StepResult> {
  const cfg = draftConfig({ ...input, apiBaseUrl: input.apiBaseUrl || 'https://placeholder.invalid/api', locationCode: input.locationCode || 'BEL' });
  const problems = validateConfig(cfg).filter((p) => /SQL|Database|Authentication|instance|port/i.test(p));
  if (problems.length) return { ok: false, step: 'validate', message: problems.join('\n') };
  if (!input.sqlPassword) return { ok: false, step: 'validate', message: 'Enter the SQL Server password.' };
  if (cfg.sql.authMode === 'windows' && !cfg.sql.domain) {
    return { ok: false, step: 'validate', message: 'Windows authentication needs the account domain (or the SQL Server computer name for a local Windows account).' };
  }

  const source = new SqlSource(cfg.sql, input.sqlPassword);
  try {
    const started = Date.now();
    await source.connect();
    const info = await source.serverInfo();
    const schema = await source.discover({});
    const latest = schema.logTables[schema.logTables.length - 1];
    let recent: number | null = null;
    try {
      recent = await source.countSince(latest, cfg.sync.historyStartDate);
    } catch {
      recent = null;
    }
    const warnings: string[] = [];
    if (/db_owner|sysadmin/.test(info.readOnlyCheck)) warnings.push(info.readOnlyCheck);
    if (!schema.columns.id || !schema.columns.idNumeric) warnings.push('No numeric id column on the attendance table; the service will read by punch time.');
    if (!schema.employees) warnings.push('No employee table was recognised; mapping suggestions will use the ids seen in punches.');
    if (!schema.devices) warnings.push('No device table was recognised; terminals will be named by their device id.');
    return {
      ok: true,
      step: 'sql',
      message:
        `Connected to ${info.database} on ${sqlServerLabel(cfg.sql)} in ${Date.now() - started} ms.\n` +
        `${info.version}\n` +
        `Detected: ${schema.product} — ${schema.logTableMode === 'monthly' ? `${schema.logTables.length} monthly log table(s), newest ${latest.name}` : `table ${latest.schema}.${latest.name}`}\n` +
        `Columns: user=${schema.columns.userId}, time=${schema.columns.logDate}, id=${schema.columns.id || '—'}, device=${schema.columns.device || '—'}, direction=${schema.columns.direction || '—'}` +
        (recent !== null ? `\nPunches in ${latest.name} since ${cfg.sync.historyStartDate}: ${recent}` : ''),
      warnings,
      details: { login: info.login, product: schema.product, logTables: schema.logTables.map((t) => t.name).slice(-6), columns: schema.columns },
    };
  } catch (err: any) {
    return { ok: false, step: 'sql', message: explainSqlError(err) };
  } finally {
    await source.close();
  }
}

/** Is the URL an HRMS API? (A request without a token must be refused with NO_TOKEN.) */
export async function testApi(input: Pick<SetupInput, 'apiBaseUrl' | 'allowInsecureHttp'>): Promise<StepResult> {
  const base = normalizeBaseUrl(input.apiBaseUrl);
  if (!/^https?:\/\//i.test(base)) return { ok: false, step: 'api', message: 'Enter the HRMS address, e.g. https://hrms.bsctextiles.in' };
  if (/^http:\/\//i.test(base) && !bool(input.allowInsecureHttp, false)) {
    return { ok: false, step: 'api', message: 'The HRMS address must start with https:// — attendance and credentials must not travel unencrypted.' };
  }
  try {
    const api = new HrmsApi(base, null, bool(input.allowInsecureHttp, false));
    await api.status();
    return { ok: false, step: 'api', message: 'The server answered without asking for a token; this does not look like the BSC HRMS API.' };
  } catch (err: any) {
    if (err instanceof ApiError && err.status === 401 && err.code === 'NO_TOKEN') {
      return { ok: true, step: 'api', message: `HRMS API reachable at ${base}` };
    }
    if (err instanceof ApiError && err.status === 426) return { ok: false, step: 'api', message: 'The HRMS requires HTTPS. Use the https:// address.' };
    if (err instanceof ApiError && err.status === 404) return { ok: false, step: 'api', message: `${base} has no eSSL sync API. Check the address (it should be the HRMS website address).` };
    return { ok: false, step: 'api', message: err?.message || String(err) };
  }
}

/** Apply a configuration: test SQL, enrol (unless keeping the enrollment), save. */
export async function applySetup(input: SetupInput): Promise<StepResult> {
  const existing = hasConfig() ? safeLoad() : null;
  const keep = bool(input.keepEnrollment, false) && existing?.cfg.agentId && existing?.secrets.apiToken;
  const cfg = draftConfig(input, keep ? existing!.cfg : null);
  const sqlPassword = input.sqlPassword || (keep ? existing!.secrets.sqlPassword : '');

  const problems = validateConfig(cfg);
  if (problems.length) return { ok: false, step: 'validate', message: problems.join('\n') };

  const api = await testApi(input);
  if (!api.ok) return api;

  const sqlResult = await testSql({ ...input, sqlPassword });
  if (!sqlResult.ok) return sqlResult;

  let token: string;
  if (keep) {
    token = existing!.secrets.apiToken;
    const client = new HrmsApi(cfg.api.baseUrl, token, cfg.api.allowInsecureHttp);
    try {
      const st = await client.status();
      cfg.agentId = st.agentId;
      cfg.agentName = st.name;
      if (st.locationCode && st.locationCode !== cfg.locationCode) {
        return { ok: false, step: 'enroll', message: `This service is registered for location ${st.locationCode}; you selected ${cfg.locationCode}. Change the location in the HRMS (Service Management) or choose ${st.locationCode}.` };
      }
    } catch (err: any) {
      return { ok: false, step: 'enroll', message: `The saved enrollment is no longer accepted (${err?.message}). Enter a new enrollment code.` };
    }
  } else {
    const code = String(input.enrollmentCode || '').trim();
    if (!code) return { ok: false, step: 'enroll', message: 'Enter the enrollment code from HRMS → eSSL Biometric Integration → Service Management.' };
    try {
      const client = new HrmsApi(cfg.api.baseUrl, null, cfg.api.allowInsecureHttp);
      const enrolled = await client.enroll({
        enrollmentCode: code,
        hostname: os.hostname(),
        osInfo: `${os.type()} ${os.release()} (${os.arch()})`,
        agentVersion: AGENT_VERSION,
        sqlServerLabel: sqlServerLabel(cfg.sql),
        sqlAuthMode: cfg.sql.authMode === 'windows' ? 'Windows (NTLM)' : 'SQL Server',
      });
      if (enrolled.locationCode && enrolled.locationCode !== cfg.locationCode) {
        // The code is now used; keep the token so the admin does not lose it,
        // but adopt the location the HRMS has for this service.
        cfg.locationCode = enrolled.locationCode;
        sqlResult.warnings = [...(sqlResult.warnings || []), `Location set to ${enrolled.locationCode}, as registered in the HRMS for this service.`];
      }
      cfg.agentId = enrolled.agentId;
      cfg.agentName = enrolled.name;
      cfg.sync.intervalSeconds = enrolled.syncIntervalSeconds || cfg.sync.intervalSeconds;
      token = enrolled.token;
    } catch (err: any) {
      return { ok: false, step: 'enroll', message: err?.message || String(err) };
    }
  }

  try {
    ensureDataDirs();
    const secrets: AgentSecrets = { sqlPassword, apiToken: token };
    saveSecrets(secrets);
    saveConfig(cfg);
  } catch (err: any) {
    return { ok: false, step: 'save', message: `Could not save the configuration securely: ${err?.message || err}` };
  }

  // Final round trip with the stored token.
  try {
    const client = new HrmsApi(cfg.api.baseUrl, loadSecrets().apiToken, cfg.api.allowInsecureHttp);
    await client.status();
  } catch (err: any) {
    return { ok: false, step: 'verify', message: `Saved, but the HRMS did not accept the stored token: ${err?.message}` };
  }

  log.info('Configuration saved', { agentId: cfg.agentId, location: cfg.locationCode, sqlServer: sqlServerLabel(cfg.sql), api: cfg.api.baseUrl });
  return {
    ok: true,
    step: 'done',
    message: `Configured "${cfg.agentName}" (${cfg.locationCode}). Attendance from ${cfg.sync.historyStartDate} onward will be synchronised every ${cfg.sync.intervalSeconds} s.`,
    warnings: sqlResult.warnings,
    details: { agentId: cfg.agentId, location: cfg.locationCode },
  };
}

function safeLoad(): { cfg: AgentConfig; secrets: AgentSecrets } | null {
  try {
    return { cfg: loadConfig(), secrets: loadSecrets() };
  } catch {
    return null;
  }
}

export function readInputFile(file: string): SetupInput {
  const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  return JSON.parse(raw) as SetupInput;
}

export function writeResultFile(file: string | undefined, result: StepResult): void {
  if (!file) return;
  fs.writeFileSync(file, JSON.stringify(result, null, 2), 'utf8');
}

// ── interactive console wizard ───────────────────────────────────────────

function ask(rl: readline.Interface, question: string, def?: string): Promise<string> {
  return new Promise((resolve) => rl.question(`${question}${def ? ` [${def}]` : ''}: `, (a) => resolve(a.trim() || def || '')));
}

function askSecret(question: string): Promise<string> {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    process.stdout.write(`${question}: `);
    let value = '';
    const wasRaw = stdin.isRaw;
    if (stdin.isTTY) stdin.setRawMode(true);
    stdin.resume();
    const onData = (buf: Buffer) => {
      for (const ch of buf.toString('utf8')) {
        if (ch === '\r' || ch === '\n') {
          stdin.removeListener('data', onData);
          if (stdin.isTTY) stdin.setRawMode(Boolean(wasRaw));
          stdin.pause();
          process.stdout.write('\n');
          return resolve(value);
        }
        if (ch === '\u0003') process.exit(130);
        if (ch === '\u0008' || ch === '\u007f') {
          if (value.length) {
            value = value.slice(0, -1);
            process.stdout.write('\b \b');
          }
          continue;
        }
        value += ch;
        process.stdout.write('*');
      }
    };
    stdin.on('data', onData);
  });
}

export async function interactiveConfigure(): Promise<StepResult> {
  const current = safeLoad();
  const c = current?.cfg;
  console.log('\nBSC HRMS Biometric Sync — configuration\n');
  if (c) console.log(`Current: ${c.agentName || c.agentId} (${c.locationCode}), SQL ${sqlServerLabel(c.sql)}, API ${c.api.baseUrl}\n`);
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const input: SetupInput = {
    apiBaseUrl: await ask(rl, 'HRMS address (https://…)', c?.api.baseUrl.replace(/\/api$/, '') || 'https://hrms.bsctextiles.in'),
    locationCode: (await ask(rl, 'Location (BEL / DAV / SHI)', c?.locationCode || 'DAV')).toUpperCase(),
    sqlHost: await ask(rl, 'SQL Server host or IP', c?.sql.host),
    sqlInstance: await ask(rl, 'SQL Server instance (blank for default)', c?.sql.instance || ''),
    sqlPort: await ask(rl, 'SQL Server TCP port (blank to use the instance name)', c?.sql.port ? String(c.sql.port) : ''),
    sqlDatabase: await ask(rl, 'Database name', c?.sql.database || 'etimetracklite1'),
    sqlAuthMode: ((await ask(rl, 'Authentication: sql or windows', c?.sql.authMode || 'sql')).toLowerCase() === 'windows' ? 'windows' : 'sql'),
    sqlUsername: '',
    intervalSeconds: await ask(rl, 'Synchronisation interval in seconds (5-300)', String(c?.sync.intervalSeconds || 10)),
  };
  if (input.sqlAuthMode === 'windows') input.sqlDomain = await ask(rl, 'Windows domain (or computer name)', c?.sql.domain || '');
  input.sqlUsername = await ask(rl, input.sqlAuthMode === 'windows' ? 'Windows user name' : 'SQL login name', c?.sql.username);
  input.sqlEncrypt = (await ask(rl, 'Encrypt the SQL connection? (y/n)', c?.sql.encrypt ? 'y' : 'n')).toLowerCase().startsWith('y');
  input.sqlTrustCert = (await ask(rl, 'Trust the server certificate? (y/n)', c?.sql.trustServerCertificate === false ? 'n' : 'y')).toLowerCase().startsWith('y');
  const keep = c?.agentId ? (await ask(rl, 'Keep the current HRMS enrollment? (y/n)', 'y')).toLowerCase().startsWith('y') : false;
  input.keepEnrollment = keep;
  if (!keep) input.enrollmentCode = await ask(rl, 'Enrollment code (XXXX-XXXX-XXXX-XXXX)');
  if (!c) input.historyDays = await ask(rl, 'Load attendance history for how many days?', '31');
  rl.close();
  const pw = await askSecret(c ? 'SQL password (leave blank to keep the saved one)' : 'SQL password');
  input.sqlPassword = pw || undefined;
  console.log('\nTesting and saving…');
  return applySetup(input);
}
