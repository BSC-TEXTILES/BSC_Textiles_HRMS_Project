# BSC Textiles HRMS - Development Setup

## Prerequisites

1. **Node.js 20+** - already installed
2. **MySQL 8.0 files** - installed at `C:\Program Files\MySQL\MySQL Server 8.0`
   (no Windows service needed; the scripts below start `mysqld` directly)

## Quick Start (Windows)

```powershell
# 1. Start MySQL + create database + apply native MySQL schema + seed users
.\scripts\setup-database.ps1

# 2. Start development servers (backend :4000, frontend :3000)
npm run dev
```

Then open **http://localhost:3000/login**.

## eSSL MB160 / ZKTeco attendance sync

`npm run dev` now starts three processes: the API (:4000), the web app (:3000)
and the supervised device worker. Full setup, the device-side settings
checklist, the timestamp/mode rules and troubleshooting live in
**[docs/BIOMETRIC_MB160.md](docs/BIOMETRIC_MB160.md)**.

```bash
npm run worker:supervised                        # background device sync only
npm run device:simulator -- --mode=both --photos # simulated MB160, no hardware needed
npm run test:biometric                           # time / id / mode / dedup checks
npm run diagnose                                 # why isn't a device syncing?
```

Two things that used to break the sync and are now required configuration:

* `NEXT_PUBLIC_WS_URL` must point at the API origin (`http://localhost:4000`).
  Without it the browser opens its socket against `:3000`, where no Socket.IO
  server exists, and live punches never arrive.
* `setup-database.ps1` applies `schema.sql` before the migration chain; the
  migrations alone leave `employee` missing columns the rest of the app reads.

> After a reboot, just run `.\scripts\start-mysql.ps1` (or `.\scripts\start-dev.ps1`, which
> calls it) before `npm run dev` - MySQL runs as a background process, not as
> a Windows service.

## How the database layer works

The project is built on **Pure Native MySQL 8.0** (`mysql2/promise` connection pool) with zero Prisma dependencies:

| Layer | Architecture | Used by | How to apply |
|-------|--------------|---------|--------------|
| **Native MySQL 8.0** | Native connection pool (`mysql2/promise`) + indexed SQL | **Backend API & All Services** | `npm run db:setup` (or `npm run db:migrate && npm run db:seed`) |

The backend authenticates against the native MySQL database using pure SQL queries and secure bcrypt hashes of `password123`.

## Test Credentials

All accounts use password: **`password123`**

| Email | Role shown in seed | Location |
|-------|--------------------|----------|
| `admin@bsctextiles.com` | Super Admin | All |
| `rbac.admin@bsctextiles.com` | Super Admin | All |
| `rbac.hr@bsctextiles.com` | HR Manager (Kavita Rao) | Belagavi |
| `vikram.singh@bsctextiles.com` | HR Manager | Shivamogga |
| `amit.patel@bsctextiles.com` | Floor Manager | Belagavi |
| `rbac.floor@bsctextiles.com` | Floor Manager | Belagavi |
| `ramesh.gowda@bsctextiles.com` | Tea Break Manager | Belagavi |
| `rbac.employee@bsctextiles.com` | Sales Employee | Belagavi |

The login page offers these as one-click personas (36 users total after seeding).
Legacy personas `kavita.bhat@` and `rajesh.kumar@` no longer exist in the user
table; use the `rbac.*` accounts above. New accounts are created with status
`PENDING_EMAIL_VERIFICATION` — set `status='ACTIVE'` to allow login.

## URLs

- **Frontend**: http://localhost:3000
- **Login**: http://localhost:3000/login
- **Backend API**: http://localhost:4000/api
- **Health Check**: http://localhost:4000/api/health

## Environment Variables

- **Root `.env`** - read by the backend (and `prisma`/`tsx` run from the repo root):
  `DATABASE_URL`, `JWT_SECRET`, `JWT_ISSUER`, `NEXTAUTH_URL`, `NEXTAUTH_SECRET`
- **`frontend/.env.local`** - read by Next.js only (it does **not** read the root `.env`):
  `NEXTAUTH_SECRET`, `NEXTAUTH_URL`, `NEXT_PUBLIC_API_URL`

## Troubleshooting

### Login returns 500 / "Can't reach database server at localhost:3306"
MySQL is not running → `.\scripts\start-mysql.ps1`

### Login returns 401 "Invalid credentials"
- The `user` table is missing or unseeded → `.\scripts\setup-database.ps1`
- All test users use `password123`
- Check the account exists: `SELECT email, isActive FROM bsc_textiles_hrms.user;`

### Backend warns "[config] JWT_SECRET is not set"
`backend/src/config/env.ts` loads the root `.env` itself before reading
secrets (import-order safe). If the warning still appears, verify the root
`.env` contains a non-placeholder `JWT_SECRET`.

### NextAuth warnings (`NO_SECRET`, `NEXTAUTH_URL`)
Next.js only reads `frontend/.env.local` - make sure that file exists and
restart `npm run dev` after editing it.

### Port already in use
```powershell
netstat -ano | findstr :3000
netstat -ano | findstr :4000
taskkill /PID <PID> /F
```

### Reset the database from scratch
```powershell
.\scripts\setup-database.ps1    # runs native MySQL migrations + seeds baseline users
```

## Project Structure

```
├── backend/            # Express + TypeScript + Native MySQL 8.0 API
├── frontend/           # Next.js 15 + React + Tailwind (env: frontend/.env.local)
├── database/           # Native MySQL 8.0 schema, versioned migrations & seeds
├── docker-compose.yml  # Optional Docker setup (requires Docker Desktop)
├── .env                # Backend + Database environment configuration
├── scripts/start-mysql.ps1     # Start mysqld background process on :3306
├── scripts/setup-database.ps1  # MySQL check + native migration + seed
├── scripts/start-dev.ps1       # MySQL check + start both servers
└── scripts/start-dev.ps1 / npm run dev
```

## Useful Commands

```bash
# Run both servers
npm run dev

# Backend / frontend only
npm run dev:backend
npm run dev:frontend

# Backend tests (starts by logging in as the personas above)
npm run test --workspace=backend

# Type check / lint
npm run typecheck
npm run lint

# Apply Native MySQL schema migrations and seed
npm run db:setup
```
