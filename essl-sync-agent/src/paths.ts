/**
 * Where the service keeps its state. Everything lives under one directory in
 * %ProgramData% whose ACL the agent itself restricts to SYSTEM,
 * Administrators and the LocalService account the service runs as.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export const PRODUCT_NAME = 'BSC HRMS Biometric Sync';
export const SERVICE_ID = 'BSCHRMSBiometricSync';
export const AGENT_VERSION = '1.0.0';

export function dataDir(): string {
  if (process.env.BSC_SYNC_DATA_DIR) return path.resolve(process.env.BSC_SYNC_DATA_DIR);
  const programData = process.env.ProgramData || process.env.PROGRAMDATA || 'C:\\ProgramData';
  return path.join(programData, 'BSC HRMS', 'Biometric Sync');
}

export const paths = {
  get root() {
    return dataDir();
  },
  get config() {
    return path.join(dataDir(), 'config.json');
  },
  get secrets() {
    return path.join(dataDir(), 'secrets.bin');
  },
  get state() {
    return path.join(dataDir(), 'state');
  },
  get checkpoint() {
    return path.join(dataDir(), 'state', 'checkpoint.json');
  },
  get status() {
    return path.join(dataDir(), 'state', 'status.json');
  },
  get outbox() {
    return path.join(dataDir(), 'state', 'outbox.json');
  },
  get queue() {
    return path.join(dataDir(), 'queue');
  },
  get deadLetter() {
    return path.join(dataDir(), 'failed');
  },
  get logs() {
    return path.join(dataDir(), 'logs');
  },
  get diagnostics() {
    return path.join(dataDir(), 'diagnostics');
  },
};

/** Directory holding the executable (and the WinSW wrapper next to it). */
export function installDir(): string {
  const exe = process.execPath;
  const isSea = !/[\\/]node(\.exe)?$/i.test(exe);
  return isSea ? path.dirname(exe) : path.resolve(__dirname, '..');
}

let hardened = false;

/**
 * Create the data directories and restrict the ACL: SYSTEM and
 * Administrators full control, LocalService (the service account) modify,
 * nobody else. Inherited "Users: read" from %ProgramData% is removed so the
 * DPAPI-protected secrets file is not readable by ordinary users.
 */
export function ensureDataDirs(opts: { harden?: boolean } = {}): void {
  for (const dir of [paths.root, paths.state, paths.queue, paths.deadLetter, paths.logs, paths.diagnostics]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  if (opts.harden === false || hardened || process.platform !== 'win32' || process.env.BSC_SYNC_SKIP_ACL === '1') return;
  try {
    execFileSync(
      path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'icacls.exe'),
      [
        paths.root,
        '/inheritance:r',
        '/grant:r',
        '*S-1-5-18:(OI)(CI)F',
        '*S-1-5-32-544:(OI)(CI)F',
        '*S-1-5-19:(OI)(CI)M',
        '/Q',
      ],
      { stdio: 'pipe', windowsHide: true }
    );
    hardened = true;
  } catch (err: any) {
    // Not fatal for a non-admin read (e.g. `status`), but a writer must know.
    throw new Error(`Could not restrict access to ${paths.root}: ${String(err?.stderr || err?.message || err).trim()}`);
  }
}

/** Atomic JSON write: temp file, fsync, rename. */
export function writeJsonAtomic(file: string, value: unknown): void {
  const tmp = `${file}.${process.pid}.tmp`;
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeSync(fd, JSON.stringify(value, null, 2));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

export function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch (err: any) {
    if (err?.code === 'ENOENT') return fallback;
    throw new Error(`${file} is unreadable: ${err?.message || err}`);
  }
}
