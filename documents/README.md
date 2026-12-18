# BSC Textiles HRMS — Project Documentation Hub

This directory (`documents/`) is the single centralized documentation hub for **BSC Textiles HRMS** (`https://hrms.bsctextiles.in`).

## 1. Repository Structure (4 Main Folders)

- **`frontend/`**: Next.js 15.5.31 App Router UI, Tailwind CSS, React contexts (`SocketContext`, `NotificationContext`, `DashboardShellContext`), modular components, hooks, and type definitions.
- **`backend/`**: Express + TypeScript OOP API (`core/repositories/`, `core/services/`, `core/container/`, `services/`, `routes/`, `middleware/`, `validation/`, `workers/`, `scripts/`, `tests/`).
- **`database/`**: MySQL 8.0 consolidated schema (`schema.sql`), 55 sequential migrations (`migrations/001`–`055`), seeds (`seeds/`), sharding/backup scripts (`scripts/`, `backups/`), and workspace runner (`src/`).
- **`documents/`**: Centralized project documentation:
  - `project-documentation/` — Functional requirements, technical specs, optimization reports, memory logs
  - `api-documentation/` — REST API reference, latency & performance audits, notification event matrix
  - `database-documentation/` — Sharding architecture, backup & restore guide, DB optimization
  - `architecture/` — System architecture, attendance flow, ESSL MB160 & SQL Server integration
  - `security-reports/` — Security architecture, RBAC matrix, audit & remediation reports
  - `user-manuals/` — Device setup, biometric terminal guide, bulk import guide, troubleshooting
  - `deployment-guides/` — Hostinger deployment, installation, session deployment
  - `testing-reports/` — Testing guide, performance testing, security test report
  - `changelogs/` — Release history and change memory

*(Root runtime files `package.json`, `server.js`, `server-routing.js`, `.env.example`, and `.htaccess` remain at root as required by npm workspaces and Hostinger Node.js hosting.)*

## 2. ESSL Biometric & SQL Server Integration

- **Backend Service**: `backend/src/services/esslSqlServerService.ts` (`EsslSqlServerService` class with AES-256-GCM credential encryption, `INFORMATION_SCHEMA` table/column discovery, incremental watermark sync, and background polling).
- **API Routes**: `backend/src/routes/esslBiometric.ts` (`/api/essl-biometric/*` with RBAC + location scoping + Excel/PDF exports).
- **Frontend Hub**: `frontend/src/app/attendance/essl-biometric/page.tsx` and global live device status indicator `frontend/src/components/biometric/EsslDeviceStatusPill.tsx`.
- **Database Migration**: `database/migrations/055_essl_sql_server_integration.sql` (`essl_sql_connections`, `essl_sql_sync_logs`).
