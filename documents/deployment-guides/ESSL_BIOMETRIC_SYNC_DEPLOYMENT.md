# eSSL Biometric Sync — Deployment and Configuration

Audience: whoever deploys the HRMS backend/frontend and builds the Windows installer. Site installation is covered in [essl-sync-agent/docs/INSTALLATION_GUIDE.md](../../essl-sync-agent/docs/INSTALLATION_GUIDE.md).

## Architecture

```
eSSL terminals ─▶ eTimeTrackLite ─▶ SQL Server (on site, never exposed to the internet)
                                        │ read-only login, SELECT only
                                        ▼
                     BSC HRMS Biometric Sync (Windows service, LocalService)
                     durable disk queue · checkpoints · DPAPI-encrypted secrets
                                        │ HTTPS, Bearer bsa1.<agentId>.<secret>
                                        ▼
        Express  /api/essl-agent/*  ─▶ ingestPunches() ─▶ MySQL (biometric_raw_punches, attendance)
                 /api/essl-integration/*  (admin UI API, JWT + RBAC)
                                        │ Socket.IO room "essl-integration"
                                        ▼
        Next.js  /essl-integration/*  (Dashboard, Configuration, Live Attendance,
                                        Employee Mapping, Sync Logs, Service, Installer)
```

The service never connects to MySQL. It reuses the existing biometric ingest pipeline (`backend/src/services/biometric/ingest.ts`), so its punches feed the same attendance, reports, profiles and dashboards as every other biometric source.

## Components added

| Area | Files |
| --- | --- |
| Windows service | `essl-sync-agent/` (TypeScript → Node single-executable `bsc-essl-sync.exe`, WinSW wrapper, Inno Setup script) |
| DB schema | `database/migrations/058_essl_sync_agent.sql` (7 new tables, `CREATE TABLE IF NOT EXISTS`). The same DDL also self-applies at boot (`backend/src/scripts/setupEsslAgentSchema.ts`). No existing table is altered. |
| Agent API | `backend/src/routes/esslAgent.ts`: enroll, heartbeat, punches, runs, events, employees, devices, schema, diagnostics, command ack, token rotate |
| Admin API | `backend/src/routes/esslIntegration.ts`: overview, agents, commands, devices, runs, events, mappings, installer |
| Service logic | `backend/src/services/esslAgent/` |
| UI | `frontend/src/app/essl-integration/*`, `frontend/src/components/essl/*`, nav section *eSSL Biometric Integration* |

Changes to existing code:
- **Identity tiers.** `employeeIdentity.ts` / `ingest.ts` rank exact matches by tier: device ID on profile, then employee code, then mapping table. Callers that pass no tiers behave as before.
- **Network poller.** `biometricWorker.ts` skips `HTTP_CONNECTOR` devices.
- **Direct SQL poller.** `esslSqlServerService.ts` skips locations owned by an ACTIVE sync service, which prevents double ingestion under different serials.
- **Connector key.** `routes/devices.ts` no longer falls back to a default connector key in production.

## Server deployment

1. Deploy backend and frontend as usual. Apply the migration with `npm run db:migrate` in `database/`, or let the backend create the tables at boot.
2. Environment variables (see `.env.example`):
   - `ESSL_INSTALLER_DIR`: folder containing `manifest.json` and the setup exe. `storage/` is git-ignored, so copy the folder to the server.
   - `ESSL_AGENT_ALLOW_HTTP`: leave `false`. In production the agent API answers 426 unless the request arrived over HTTPS (`req.secure` or `X-Forwarded-Proto: https`; `trust proxy` must be set correctly behind Nginx).
3. Reverse proxy: allow request bodies of at least 5 MB on `/api/essl-agent/punches`. The service sends at most 1000 records per batch and splits a batch automatically on HTTP 413.
4. Rate limits: 300 requests/min per service and 10 enrollments per 10 min per IP (`securityGuards.ts`).

## Roles

| Capability | Roles |
| --- | --- |
| View section (dashboard, configuration, live attendance, logs, service status, installer guide) | SUPER_ADMIN, ADMIN, HR, HR_MANAGER, HR_EXECUTIVE, HR_AUDITOR |
| Map / correct biometric IDs | as above, without HR_AUDITOR |
| Register services, send commands, download installer, view diagnostics | SUPER_ADMIN, ADMIN |
| Revoke a service | SUPER_ADMIN |
| See all locations | SUPER_ADMIN, ADMIN, HR, HR_MANAGER, HR_AUDITOR. Other roles are pinned to their own location. |

All admin actions (register, edit, command, mapping, revoke, installer download) are written to the audit log.

## Security model

- **Tokens.** Each service has its own token `bsa1.<agentId>.<secret>`. Only its SHA-256 is stored. Comparison is timing-safe. It rotates automatically after 30 days (the new token becomes active on first use) and can be rotated or revoked from the UI.
- **Enrollment codes.** 16 characters, single-use (consumed atomically), valid 48 h, stored hashed.
- **No secrets in the product.** The installer and executable contain no passwords, keys or URLs. SQL credentials and the token exist only on the service computer, DPAPI-encrypted, in a folder restricted to Administrators/SYSTEM/LocalService.
- **No secrets in responses.** API responses show only a token hint (`…abcd`) and a SQL server label. Diagnostics bundles exclude secrets.
- **SQL Server stays private.** The service is the only client, it uses a read-only login, and SQL Server is never exposed to the internet.

## Building the installer

Requirements on the build PC: Node.js ≥ 22 (with `--build-sea`; built with 26.13.0) and Inno Setup 6. The build looks for `ISCC.exe` in `ISCC`, `build/tools/InnoSetup`, Program Files or LocalAppData. A per-user install works:
`innosetup-6.x.exe /VERYSILENT /CURRENTUSER /DIR="essl-sync-agent\build\tools\InnoSetup"`.

```
cd essl-sync-agent
npm run typecheck
npm test                    # 16 automated scenarios, about 5 minutes
npm run build:installer     # dist/installer/… and storage/installers/essl-sync/{exe,manifest.json}
```

The build checks that `package.json` and `src/paths.ts` versions match. It downloads WinSW 2.12.0 once, pins its SHA-256 in `installer/winsw.sha256`, and refuses a mismatching download. To release a new version, bump both versions and rebuild. Services then show *vX.Y.Z available*.

**Code signing.** The installer is currently unsigned (`signed: false` in the manifest), so SmartScreen warns. For production, sign `bsc-essl-sync.exe` and the setup exe with the company's code-signing certificate (Inno Setup `SignTool=` directive) and set `signed` accordingly.

## Licences of bundled components

The installer bundles Node.js runtime (MIT), WinSW (MIT), mssql (MIT) and tedious (MIT). Their licence texts are installed in `licenses/`, and `THIRD-PARTY-NOTICES.txt` lists them. Inno Setup is used only to build, under its own free licence. No Microsoft SQL Server component is redistributed.

## Operating notes

- **Online status.** A service is *Online* while heartbeats arrive (every 30 s) and *Offline* after 95 s without one.
- **Commands.** Commands are delivered with the heartbeat and expire after 24 h.
- **Failed records.** Records the HRMS rejects permanently (future-dated, impossible date, unparseable) stay in the service's `failed` store. *Retry failed* re-queues them.
- **Re-reading history.** *Re-read history* resets checkpoints. Already-stored punches come back as duplicates; no attendance is doubled.
- **Correcting a mapping.** Remapping an ID affects new and held punches. Attendance already recorded for the previous employee is not moved; correct it in Punch Corrections, as the UI states.
