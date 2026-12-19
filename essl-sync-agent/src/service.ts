/**
 * Windows service control. The service is hosted by WinSW (MIT licensed,
 * shipped next to this executable as BSCHRMSBiometricSync.exe with its XML),
 * which gives SCM integration, automatic start, restart-on-failure and log
 * capture. These helpers only call WinSW and sc.exe; they need an elevated
 * prompt for anything but `status`.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { installDir, paths, SERVICE_ID, AGENT_VERSION, readJson } from './paths.js';
import { recentLogLines } from './logger.js';

export function wrapperPath(): string {
  return path.join(installDir(), `${SERVICE_ID}.exe`);
}

export function serviceCommand(action: 'install' | 'uninstall' | 'start' | 'stop' | 'restart' | 'status'): number {
  const exe = wrapperPath();
  if (!fs.existsSync(exe)) {
    console.error(`Service wrapper not found at ${exe}. Reinstall BSC HRMS Biometric Sync.`);
    return 2;
  }
  const res = spawnSync(exe, [action], { stdio: 'inherit', windowsHide: true });
  return res.status ?? 1;
}

export function queryService(): { installed: boolean; state: string | null; startType: string | null } {
  const sc = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'sc.exe');
  try {
    const out = execFileSync(sc, ['query', SERVICE_ID], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const state = /STATE\s*:\s*\d+\s+(\w+)/.exec(out)?.[1] || null;
    let startType: string | null = null;
    try {
      const qc = execFileSync(sc, ['qc', SERVICE_ID], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      startType = /START_TYPE\s*:\s*\d+\s+(\w+(?:\s+\(DELAYED\))?)/.exec(qc)?.[1] || null;
    } catch {
      /* ignore */
    }
    return { installed: true, state, startType };
  } catch {
    return { installed: false, state: null, startType: null };
  }
}

export function printStatus(): void {
  const svc = queryService();
  const st = readJson<any>(paths.status, null);
  console.log(`BSC HRMS Biometric Sync ${AGENT_VERSION}`);
  console.log(`Windows service : ${svc.installed ? `${svc.state} (${svc.startType || 'unknown start type'})` : 'not installed'}`);
  if (!st) {
    console.log('Engine status   : no status yet (the service has not completed a cycle)');
    return;
  }
  console.log(`Engine state    : ${st.state}${st.paused ? ' (paused from the HRMS)' : ''}`);
  console.log(`Last cycle      : ${st.lastCycleAt || '—'}`);
  console.log(`Last upload OK  : ${st.lastSuccessAt || '—'}`);
  console.log(`Last heartbeat  : ${st.lastHeartbeatOkAt || '—'}`);
  console.log(`SQL Server      : ${st.sql?.connected ? 'connected' : `not connected${st.sql?.lastError ? ` — ${st.sql.lastError}` : ''}`}`);
  console.log(`HRMS API        : ${st.api?.tokenRejected ? 'TOKEN REJECTED — reconfigure' : st.api?.lastError ? `error — ${st.api.lastError}` : 'ok'}`);
  console.log(`Queue           : ${st.queue?.records ?? 0} waiting, ${st.queue?.failed ?? 0} failed`);
  console.log(`Read / uploaded : ${st.totals?.read ?? 0} / ${st.totals?.uploaded ?? 0} since ${st.startedAt}`);
}

/** Zip of logs, status and configuration (secrets excluded) for support. */
export function writeDiagnosticsBundle(outDir = paths.diagnostics): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const work = path.join(outDir, `bundle-${stamp}`);
  fs.mkdirSync(work, { recursive: true });
  const copy = (src: string, name: string) => {
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(work, name));
  };
  copy(paths.config, 'config.json'); // contains no secrets
  copy(paths.status, 'status.json');
  copy(paths.checkpoint, 'checkpoint.json');
  fs.writeFileSync(
    path.join(work, 'system.json'),
    JSON.stringify(
      {
        version: AGENT_VERSION,
        node: process.version,
        hostname: os.hostname(),
        os: `${os.type()} ${os.release()} ${os.arch()}`,
        service: queryService(),
        queueFiles: safeList(paths.queue).length,
        failedFiles: safeList(paths.deadLetter).length,
        collectedAt: new Date().toISOString(),
      },
      null,
      2
    )
  );
  fs.writeFileSync(path.join(work, 'recent-log.jsonl'), recentLogLines(5000).join('\n'));
  const wrapperLogs = installDir();
  for (const f of safeList(wrapperLogs).filter((f) => /\.(out|err|wrapper)\.log$/i.test(f))) copy(path.join(wrapperLogs, f), f);

  const zip = `${work}.zip`;
  const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  execFileSync(ps, ['-NoProfile', '-NonInteractive', '-Command', `Compress-Archive -Path '${work.replace(/'/g, "''")}\\*' -DestinationPath '${zip.replace(/'/g, "''")}' -Force`], {
    windowsHide: true,
    stdio: 'pipe',
  });
  fs.rmSync(work, { recursive: true, force: true });
  return zip;
}

function safeList(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}
