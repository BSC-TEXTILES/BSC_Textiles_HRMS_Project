/**
 * bsc-essl-sync.exe — BSC HRMS Biometric Sync
 *
 *   run [--console]            service entry point (WinSW starts this)
 *   status                     service + engine status
 *   test                       test the saved SQL Server and HRMS configuration
 *   configure                  interactive reconfiguration (elevated prompt)
 *   diagnostics                write a support zip (logs, status, config without secrets)
 *   service <install|uninstall|start|stop|restart|status>
 *   test-sql  --input f --result f   (installer)
 *   test-api  --input f --result f   (installer)
 *   setup     --input f --result f   (installer)
 *   version
 */
import fs from 'node:fs';
import { configureLogger, log } from './logger.js';
import { AGENT_VERSION, ensureDataDirs, paths, PRODUCT_NAME } from './paths.js';
import { hasConfig, loadConfig, loadSecrets, sqlServerLabel } from './config.js';
import { SyncEngine, RESTART_EXIT_CODE } from './engine.js';
import { applySetup, interactiveConfigure, readInputFile, testApi, testSql, writeResultFile, StepResult } from './setup.js';
import { printStatus, serviceCommand, writeDiagnosticsBundle } from './service.js';
import { SqlSource, explainSqlError } from './sqlSource.js';
import { HrmsApi } from './api.js';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function runService(): Promise<number> {
  configureLogger({ console: process.argv.includes('--console') });
  try {
    ensureDataDirs({ harden: false });
  } catch (err: any) {
    console.error(err?.message || err);
  }

  // Wait for a configuration instead of crash-looping: the service may be
  // started before setup finished, or after the config was removed.
  let announced = false;
  while (!hasConfig()) {
    if (!announced) log.error(`Not configured (${paths.config} missing). Run "Configure BSC HRMS Biometric Sync". Checking again every 60 s.`);
    announced = true;
    await new Promise((r) => setTimeout(r, 60_000));
  }

  let engine: SyncEngine;
  try {
    engine = new SyncEngine(loadConfig(), loadSecrets());
  } catch (err: any) {
    log.error('Configuration could not be loaded', { error: err?.message });
    // Exit non-zero so the service manager's restart policy applies (with its delay).
    return 1;
  }

  let stopping = false;
  const shutdown = (sig: string) => {
    if (stopping) return;
    stopping = true;
    log.info('Shutdown signal', { signal: sig });
    engine.stop(sig).finally(() => process.exit(0));
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGBREAK', () => shutdown('SIGBREAK'));
  process.on('SIGHUP', () => shutdown('SIGHUP'));

  await engine.start();
  if (engine.wantsRestart) {
    await engine.stop('restart requested from the HRMS');
    log.info('Exiting for restart', { exitCode: RESTART_EXIT_CODE });
    return RESTART_EXIT_CODE;
  }
  return 0;
}

async function testSaved(): Promise<number> {
  configureLogger({ console: false });
  if (!hasConfig()) {
    console.log('Not configured. Run "bsc-essl-sync configure" from an administrator prompt.');
    return 2;
  }
  const cfg = loadConfig();
  const secrets = loadSecrets();
  let ok = true;
  console.log(`${PRODUCT_NAME} ${AGENT_VERSION} — connection test\n`);

  process.stdout.write(`SQL Server ${sqlServerLabel(cfg.sql)} … `);
  const sql = new SqlSource(cfg.sql, secrets.sqlPassword);
  try {
    const t = Date.now();
    await sql.connect();
    const info = await sql.serverInfo();
    const schema = await sql.discover(cfg.mapping);
    console.log(`OK (${Date.now() - t} ms)`);
    console.log(`  ${info.version}; login ${info.login}`);
    console.log(`  ${info.readOnlyCheck}`);
    console.log(`  ${schema.product}: ${schema.logTables.length} log table(s), newest ${schema.logTables[schema.logTables.length - 1]?.name}`);
    console.log(`  columns: ${JSON.stringify(schema.columns)}`);
  } catch (err: any) {
    ok = false;
    console.log('FAILED');
    console.log(`  ${explainSqlError(err)}`);
  } finally {
    await sql.close();
  }

  process.stdout.write(`HRMS API ${cfg.api.baseUrl} … `);
  try {
    const st = await new HrmsApi(cfg.api.baseUrl, secrets.apiToken, cfg.api.allowInsecureHttp).status();
    console.log('OK');
    console.log(`  Registered as "${st.name}" (${st.locationCode}), interval ${st.syncIntervalSeconds} s${st.paused ? ', PAUSED from the HRMS' : ''}`);
    const skew = Math.abs(Date.now() - new Date(st.serverTime).getTime()) / 1000;
    if (skew > 120) console.log(`  WARNING: this PC's clock differs from the HRMS server by ${Math.round(skew)} s.`);
  } catch (err: any) {
    ok = false;
    console.log('FAILED');
    console.log(`  ${err?.message || err}`);
  }
  console.log(ok ? '\nAll checks passed.' : '\nOne or more checks failed.');
  return ok ? 0 : 1;
}

async function installerStep(fn: (input: any) => Promise<StepResult>): Promise<number> {
  configureLogger({ console: false });
  const input = arg('input');
  const result = arg('result');
  let out: StepResult;
  try {
    if (!input) throw new Error('--input is required');
    out = await fn(readInputFile(input));
  } catch (err: any) {
    out = { ok: false, step: 'error', message: err?.message || String(err) };
  }
  writeResultFile(result, out);
  // Plain-text result for the installer (Pascal script has no JSON parser):
  // line 1 OK|FAIL, then the message, then warnings prefixed with "Note: ".
  const text = arg('result-text');
  if (text) {
    const body = [out.ok ? 'OK' : 'FAIL', out.message, ...(out.warnings || []).map((w) => `Note: ${w}`)].join('\r\n');
    fs.writeFileSync(text, body, 'utf8');
  }
  if (!result && !text) console.log(JSON.stringify(out, null, 2));
  return out.ok ? 0 : 1;
}

async function main(): Promise<number> {
  const cmd = (process.argv[2] || 'help').toLowerCase();
  switch (cmd) {
    case 'run':
      return runService();
    case 'status':
      printStatus();
      return 0;
    case 'test':
      return testSaved();
    case 'configure': {
      configureLogger({ console: false });
      const r = await interactiveConfigure();
      console.log(`\n${r.ok ? 'Saved.' : 'Not saved.'} ${r.message}`);
      for (const w of r.warnings || []) console.log(`  Note: ${w}`);
      if (r.ok) {
        console.log('\nRestarting the service to apply the configuration…');
        serviceCommand('restart');
      }
      return r.ok ? 0 : 1;
    }
    case 'diagnostics': {
      const zip = writeDiagnosticsBundle(arg('out'));
      console.log(`Diagnostics written to ${zip}`);
      return 0;
    }
    case 'service': {
      const action = String(process.argv[3] || 'status').toLowerCase();
      if (!['install', 'uninstall', 'start', 'stop', 'restart', 'status'].includes(action)) {
        console.error('Usage: bsc-essl-sync service <install|uninstall|start|stop|restart|status>');
        return 2;
      }
      return serviceCommand(action as any);
    }
    case 'test-sql':
      return installerStep(testSql);
    case 'test-api':
      return installerStep(testApi);
    case 'setup':
      return installerStep(applySetup);
    case 'version':
    case '--version':
      console.log(AGENT_VERSION);
      return 0;
    default:
      console.log(`${PRODUCT_NAME} ${AGENT_VERSION}

Usage: bsc-essl-sync <command>
  status        Show service and synchronisation status
  test          Test the saved SQL Server and HRMS connection
  configure     Change the configuration (run as administrator)
  diagnostics   Write a support zip (no passwords or tokens)
  service <install|uninstall|start|stop|restart|status>
  version`);
      return cmd === 'help' ? 0 : 2;
  }
}

process.on('unhandledRejection', (reason: any) => {
  log.error('Unhandled rejection', { error: reason?.message || String(reason), stack: reason?.stack });
});
process.on('uncaughtException', (err) => {
  log.error('Uncaught exception — exiting so the service manager restarts the process', { error: err.message, stack: err.stack });
  setTimeout(() => process.exit(1), 200);
});

main().then(
  (code) => {
    // Let pending log writes settle.
    setTimeout(() => process.exit(code), 50);
  },
  (err) => {
    console.error(err?.message || err);
    process.exit(1);
  }
);
