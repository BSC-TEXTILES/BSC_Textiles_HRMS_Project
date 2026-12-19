/**
 * Windows DPAPI (CryptProtectData, machine scope) through the in-box Windows
 * PowerShell, so no native module has to be shipped. Plaintext travels over
 * stdin, never on a command line. Machine scope lets the LocalService account
 * decrypt what an administrator encrypted during setup; the file's ACL (see
 * `ensureDataDirs`) is what keeps ordinary users from reading it at all.
 */
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ENTROPY = 'BSC-HRMS-Biometric-Sync/secrets/v1';

function powershell(): string {
  return path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

function run(script: string, input: string): string {
  if (process.platform !== 'win32') throw new Error('DPAPI is only available on Windows.');
  const out = execFileSync(powershell(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
    input,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: 30_000,
  });
  return out.trim();
}

const PREFIX = `$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; ` +
  `$e=[Text.Encoding]::UTF8.GetBytes('${ENTROPY}'); $in=[Console]::In.ReadToEnd().Trim(); `;

export function protect(plain: Buffer): Buffer {
  const b64 = run(
    `${PREFIX}$b=[Convert]::FromBase64String($in); ` +
      `[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect($b,$e,[Security.Cryptography.DataProtectionScope]::LocalMachine))`,
    plain.toString('base64')
  );
  return Buffer.from(b64, 'base64');
}

export function unprotect(cipher: Buffer): Buffer {
  const b64 = run(
    `${PREFIX}$b=[Convert]::FromBase64String($in); ` +
      `[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Unprotect($b,$e,[Security.Cryptography.DataProtectionScope]::LocalMachine))`,
    cipher.toString('base64')
  );
  return Buffer.from(b64, 'base64');
}
