# eSSL Biometric Sync — Test Report

Date: 18 Dec 2026 · Agent version 1.0.0 · Test machine: Windows 11 Pro (build 26300), Node 26.13.0, MySQL 8.0.46

## Summary

| Suite | Result |
| --- | --- |
| Agent automated tests (`essl-sync-agent`, `npm test`) | **16 / 16 passed** |
| Live end-to-end (real backend + real MySQL, `tests/e2eLive.ts`) | **17 / 17 passed** (after fixing one defect, below) |
| Existing backend biometric tests on MySQL | `biometricCorrectness` **48 / 48**, `dualModeBiometricSync` **6 / 6** |
| Type checks | backend, frontend, agent: **clean** |
| Executable | `bsc-essl-sync.exe` 1.0.0 builds, runs, `test-api` passes against the live backend, HTTP refused without opt-in |
| Installer | `BSC HRMS Biometric Sync Setup 1.0.0.exe` compiles with no warnings (Inno Setup 6.7.3); published with manifest; download SHA-256 verified through the API |
| **Not yet verified** | Real SQL Server; installing/uninstalling the Setup.exe; Windows service registration and autostart after reboot (see *Open items*) |

## Test environment

- **Database.** A throwaway MySQL 8.0.46 instance on 127.0.0.1:3399, strict `sql_mode`, time zone +05:30. It was built from `database/scripts/schema.ts` plus all 58 migrations, including the new `058_essl_sync_agent.sql`, which applied cleanly.
- **Backend.** The real Express backend running against that database. The frontend was type-checked only; it was not rendered in a browser here.
- **SQL source.** The source was `tests/fakeSource.ts`, an in-memory eTimeTrackLite database: monthly `DeviceLogs_M_YYYY` tables, `Employees`, `Devices`, with switchable outages. The production SQL Server (`DESKTOP-12VHNSQL\SQLEXPRESS`) is not reachable from the test PC (`getaddrinfo ENOTFOUND`), and no SQL Server can be installed there without administrator rights.

## Agent automated tests (16)

| # | Scenario | Result |
| --- | --- | --- |
| 1 | Backoff grows 2 s → 5 min cap with jitter; honours Retry-After | PASS |
| 2 | Version comparison for update notices | PASS |
| 3 | Wall-clock → UTC in Asia/Kolkata, including DST edge in another zone | PASS |
| 4 | Durable queue keeps order across reopen; corrupt segment quarantined, not deleted | PASS |
| 5 | Historical sync over monthly tables (rows before history start skipped), then continuous sync | PASS |
| 6 | Late-committed rows (identity gaps) recovered | PASS |
| 7 | HRMS outage (HTTP 503): records wait in the durable queue and arrive after recovery | PASS |
| 8 | Network failure (connection reset) retried without loss | PASS |
| 9 | SQL Server outage: heartbeat reports DISCONNECTED; resumes from checkpoint, nothing missed | PASS |
| 10 | Service restart with a full queue: nothing lost, nothing sent twice, checkpoint correct | PASS |
| 11 | Permanent rejection kept in the failed store; rest of batch stored | PASS |
| 12 | HTTP 413: batches split until they fit | PASS |
| 13 | Commands via heartbeat: PAUSE stops reading, RESUME, RESYNC re-reads with zero new attendance | PASS |
| 14 | Newer published version raises an UPDATE_AVAILABLE event | PASS |
| 15 | Large volume: 20,000 punches in 10.6 s, exactly once | PASS |
| 16 | Revoked/invalid token: uploads stop, records stay queued | PASS |

## Live end-to-end (17)

| # | Check | Observed |
| --- | --- | --- |
| 1 | Admin signs in | SUPER_ADMIN |
| 2 | Test employees created at DAV | three employees |
| 3 | RBAC: employee role blocked | SALES_EMPLOYEE gets 403 on overview and on register |
| 4 | Register service | agent created, 16-char single-use code |
| 5 | Enrollment | token issued; second use rejected (401); only SHA-256 stored |
| 6 | Agent token cannot open admin API | 401 |
| 7 | Service online | RUNNING, SQL CONNECTED, version 1.0.0 |
| 8 | Ingestion and mapping | tier 1 (device ID) and tier 2 (employee code) mapped; unknown ID held as UNMAPPED; future-dated punch rejected and kept in the failed store |
| 9 | Attendance | first 09:02:11 / last 18:31:05 IST, 569 min, PRESENT; time zone preserved |
| 10 | Live Attendance API | rows with first/last punch and hours |
| 11 | Overview, terminals, run logs | populated; no token secret in any response |
| 12 | Review queue and mapping | unknown ID listed with held punches; mapping it recorded the held attendance; conflicting remap refused (409) |
| 13 | Continuous sync | new SQL row reached the HRMS in 0.5 s |
| 14 | PAUSE / RESUME / RESYNC | acknowledged; raw punches 7 → 7 after re-read (no duplicates) |
| 15 | Live socket | 20 `essl-agent:update` events to the browser room |
| 16 | Installer download | 33.6 MB, SHA-256 matched manifest and header |
| 17 | Revoke | token rejected immediately (401); service reports ERROR, queue kept |

Also observed in the backend log: the existing server-side SQL poller skipped its env-configured connection ("handled by the Windows sync service"), so the two paths do not double-ingest.

## Defects found and fixed during testing

1. **Mapping save failed (HTTP 500).** The code used `mappingSource = 'ESSL_INTEGRATION'`, which is not an allowed value of `biometric_employee_mappings.mappingSource`. Changed to `MANUAL`; the notes field records that the mapping came from the eSSL integration. Re-tested: pass.
2. **Duplicated SQL error hint.** It appeared when a connection error was explained twice. Explanation is now idempotent.
3. **Test-fake typing.** Type errors in the test fakes; fixed.

## Observations outside this feature (not changed)

- **`npm run db:seed` fails** on a fresh database: duplicate location ID, because migration 053 already inserts the locations.
- **`dualModeBiometricSync.test.ts` fails on SQLite.** It uses MySQL `ON DUPLICATE KEY` syntax. It passes on MySQL.
- **Frontend ESLint can't run.** The project has ESLint 9 but no `eslint.config.*` file.

## Open items: required before production acceptance

These need administrator rights and the site machine, so they could not be run here:

1. **Real SQL Server.** On a machine that reaches `DESKTOP-12VHNSQL\SQLEXPRESS` (or at the site), run the installer wizard. Its SQL page runs a real connection and table discovery. Confirm the discovered tables and columns on Device Configuration.
2. **Installer and service lifecycle (admin).** Check, in order:
   - install, and the service appears as *BSC HRMS Biometric Sync*, Automatic (Delayed);
   - it shows Online in HRMS;
   - reboot, and it is Online again without logging in;
   - Stop/Start/Restart work from the Start menu;
   - kill the process, and the recovery policy restarts it;
   - upgrade (keep configuration) and the queue is kept;
   - uninstall, and the service is removed and the data folder deletion prompt appears.
3. **Check the ACL** on `C:\ProgramData\BSC HRMS\Biometric Sync` (Administrators, SYSTEM, LocalService only).
4. **Over HTTPS in production.** Agent requests over plain HTTP get 426; over HTTPS they succeed.
5. **Browser check of the seven pages** with HR, HR_AUDITOR and Admin accounts.
6. **Code signing.** The installer is unsigned, so SmartScreen warns until it is signed.
